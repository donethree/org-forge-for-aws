import { writeFileSync } from 'node:fs';
import { fromIni } from '@aws-sdk/credential-providers';
import {
  CloudFormationClient,
  CreateChangeSetCommand,
  DescribeStacksCommand,
  ExecuteChangeSetCommand,
  GetTemplateCommand,
  UpdateTerminationProtectionCommand,
} from '@aws-sdk/client-cloudformation';
import {
  CodePipelineClient,
  GetPipelineExecutionCommand,
  StartPipelineExecutionCommand,
} from '@aws-sdk/client-codepipeline';
import {
  DescribeOrganizationCommand,
  EnableAWSServiceAccessCommand,
  ListRootsCommand,
  RegisterDelegatedAdministratorCommand,
  OrganizationsClient,
} from '@aws-sdk/client-organizations';
import { ListInstancesCommand, SSOAdminClient } from '@aws-sdk/client-sso-admin';
import { AssumeRoleCommand, GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { assumeMemberCredentials } from '../lib/bootstrap/member-account-credentials.js';
import { toCredentialError } from '../lib/bootstrap/credentials-error.js';
import { ensureDelegatedAdmin } from '../lib/bootstrap/delegated-admin.js';
import { ensureDeploymentTrust, ensureManagementStack } from '../lib/bootstrap/ensure-management-stack.js';
import { waitForCloudFormation } from '../lib/bootstrap/change-sets.js';
import { applyBootstrapTargets } from '../lib/bootstrap/apply-targets.js';
import { createDeploymentAdapter } from '../lib/pipeline/deployment-adapter.js';
import { deployTemplate } from '../lib/pipeline/deploy-topology.js';
import { createInventoryReader } from '../lib/inventory/cfn-adapter.js';
import { persistManifest, templateFingerprint } from '../lib/inventory/manifest.js';
import { assertBootstrapGitPrerequisites, assertCommittedBootstrapSource, commitGeneratedFile, ensureInitialGitRevision } from '../lib/bootstrap/ensure-git-source.js';
import { verifyPipelineHandoff } from '../lib/bootstrap/pipeline-handoff.js';
import { identityWorkFromInventory, runPreflight } from '../lib/bootstrap/preflight.js';
import { listSsoDelegatedAccounts } from '../lib/bootstrap/sso-delegation.js';
import { runCommand } from '../lib/bootstrap/run-command.js';
import { loadLiveInventory } from '../lib/inventory/live-reader.js';
import { assertImmutableIdentities } from '../lib/inventory/reconcile.js';
import { installationIdentity, ROOT_INVENTORY_STACK } from '../lib/inventory/types.js';
import { generatedFromInventory } from '../lib/config/live-context.js';
import { formatGeneratedConfig, writeDiscoveredGenerated, type GeneratedConfig } from '../lib/config/generate.js';
import { validateOrganizationConfig } from '../lib/config/schema.js';

const USAGE = `usage: pnpm org-forge:bootstrap -- [--profile <name>]

One-time control-plane bootstrap. Runs preflight + rename gate first and
aborts before any change on failure.`;

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  console.log(USAGE);
  process.exit(0);
}
const profileIndex = args.indexOf('--profile');
const profile = profileIndex >= 0 ? args[profileIndex + 1] : 'management';
if (profileIndex >= 0 && !profile) {
  console.error(USAGE);
  process.exit(2);
}

function credentialError(error: unknown, action: string): Error {
  return toCredentialError(error, profile, action);
}

async function main() {
  const expectedSourceFingerprint = await assertBootstrapGitPrerequisites({ run: runCommand }, { workdir: process.cwd() });
  const { default: input } = await import('../config/organization.config.js');
  const { default: generated } = await import('../config/organization.generated.js');
  const config = validateOrganizationConfig(input);
  const region = config.homeRegion;
  const credentials = fromIni({ profile });
  const sts = new STSClient({ credentials, region });
  const orgs = new OrganizationsClient({ credentials, region });
  const sso = new SSOAdminClient({ credentials, region });
  const cfnClient = new CloudFormationClient({ credentials, region });
  // A native bootstrap owns its synth context; do not inherit an unrelated
  // prior pipeline workspace's temporary context path.
  delete process.env.ORG_FORGE_LIVE_CONTEXT;
  const existingInventory = await loadLiveInventory({ cfn: cfnClient, orgs, sts,
    organizationName: config.organizationName, homeRegion: region, mode: 'bootstrap' });
  if (existingInventory) assertImmutableIdentities(config, existingInventory);
  const identityWork = identityWorkFromInventory(config, existingInventory);
  const existingProjection = existingInventory ? generatedFromInventory({ config, inventory: existingInventory,
    identityCenter: generated.identityCenter }) : undefined;

  const preflight = await runPreflight(input, {
    sts: {
      async getCallerIdentity() {
        try {
          const out = await sts.send(new GetCallerIdentityCommand({}));
          return { Account: out.Account ?? '' };
        } catch (error) {
          throw credentialError(error, 'preflight');
        }
      },
    },
    orgs: {
      async describeOrganization() {
        try {
          const out = await orgs.send(new DescribeOrganizationCommand({}));
          return { FeatureSet: out.Organization?.FeatureSet ?? '', ManagementAccountId: out.Organization?.MasterAccountId ?? '' };
        } catch (error) {
          throw credentialError(error, 'preflight');
        }
      },
      async listRoots() {
        const out = await orgs.send(new ListRootsCommand({}));
        return { RootId: out.Roots?.[0]?.Id ?? '' };
      },
      async listDelegatedAdministrators() {
        try {
          return await listSsoDelegatedAccounts(orgs);
        } catch (error) {
          throw credentialError(error, 'preflight');
        }
      },
    },
    sso: {
      async listInstances() {
        const out = await sso.send(new ListInstancesCommand({}));
        return (out.Instances ?? []).map((i) => ({ InstanceArn: i.InstanceArn }));
      },
    },
  }, { generated: existingProjection, mode: 'bootstrap', identityWork }).catch((error) => {
    throw credentialError(error, 'preflight');
  });
  for (const w of preflight.warnings) console.warn(`warning: ${w}`);
  if (!preflight.ok) {
    for (const f of preflight.failures) console.error(`failure: ${f}`);
    throw new Error('preflight failed: fix the items above, then re-run (no changes were made)');
  }
  const callerAccountId = preflight.callerAccountId!;
  const rootId = preflight.rootId!;

  // Persist pre-deploy discovery FIRST: the management-stack synth renders
  // OUs under this root, so a placeholder root here would CREATE under it.
  const orgPre = await orgs.send(new DescribeOrganizationCommand({})).catch((error) => {
    throw credentialError(error, 'describe organization');
  });
  if (existingProjection) writeFileSync('config/organization.generated.ts', formatGeneratedConfig(existingProjection));
  else writeDiscoveredGenerated('config/organization.generated.ts', {
    managementAccountId: callerAccountId,
    organizationId: orgPre.Organization?.Id ?? '',
    rootId,
    homeRegion: region,
  });

  const cfn = {
    async getTemplate(params: { StackName: string }) {
      const out = await cfnClient.send(new GetTemplateCommand({ ...params, TemplateStage: 'Original' }));
      return { TemplateBody: out.TemplateBody };
    },
    async describeStacks(params: { StackName: string }) {
      try {
        const out = await cfnClient.send(new DescribeStacksCommand(params));
        return { Stacks: (out.Stacks ?? []).map((s) => ({ StackName: s.StackName, StackStatus: s.StackStatus, Outputs: s.Outputs,
          EnableTerminationProtection: s.EnableTerminationProtection })) };
      } catch (error) {
        throw credentialError(error, 'describe management stack');
      }
    },
    async createChangeSet(params: Record<string, unknown>) {
      try {
        return cfnClient.send(new CreateChangeSetCommand(params as never));
      } catch (error) {
        throw credentialError(error, 'create management change set');
      }
    },
    async updateTerminationProtection(params: { StackName: string; EnableTerminationProtection: boolean }) {
      try { return await cfnClient.send(new UpdateTerminationProtectionCommand(params)); }
      catch (error) { throw credentialError(error, 'enable native root termination protection'); }
    },
    async executeChangeSet(params: Record<string, unknown>) {
      try {
        return cfnClient.send(new ExecuteChangeSetCommand(params as never));
      } catch (error) {
        throw credentialError(error, 'execute management change set');
      }
    },
    async waitFor(state: string, params: Record<string, unknown>) {
      return waitForCloudFormation(cfnClient, state, params);
    },
  };

  await assertCommittedBootstrapSource({ run: runCommand }, { workdir: process.cwd(), expectedSourceFingerprint });
  const ids = await ensureManagementStack({ cfn, run: runCommand }, { config, rootId,
    installation: installationIdentity({ managementAccountId: callerAccountId, organizationId: orgPre.Organization?.Id ?? '',
      organizationName: config.organizationName, homeRegion: region }),
  });

  if (identityWork !== 'none') {
    const delegation = await ensureDelegatedAdmin(
      {
        async listDelegatedAdministrators() {
          try {
            return await listSsoDelegatedAccounts(orgs);
          } catch (error) {
            throw credentialError(error, 'list delegated administrators for sso.amazonaws.com');
          }
        },
        async enableAWSServiceAccess() {
          try {
            await orgs.send(new EnableAWSServiceAccessCommand({ ServicePrincipal: 'sso.amazonaws.com' }));
          } catch (error) {
            throw credentialError(error, 'enable service access for sso.amazonaws.com');
          }
        },
        async registerDelegatedAdministrator(accountId: string) {
          try {
            await orgs.send(new RegisterDelegatedAdministratorCommand({ AccountId: accountId, ServicePrincipal: 'sso.amazonaws.com' }));
          } catch (error) {
            throw credentialError(error, 'register delegated administrator for sso.amazonaws.com');
          }
        },
      },
      { orgInfraAccountId: ids.accountIds.orgInfra },
    );
    console.log(`identity center delegated administration: ${delegation}`);
  }

  const instances = identityWork === 'none' ? { Instances: [] } : await sso.send(new ListInstancesCommand({})).catch((error) => {
    throw credentialError(error, 'list Identity Center instances');
  });
  const nativeInventory = await loadLiveInventory({ cfn: cfnClient, orgs, sts,
    organizationName: config.organizationName, homeRegion: region, mode: 'steady' });
  if (!nativeInventory) throw new Error('bootstrap native inventory unavailable after creation');
  const discovered: GeneratedConfig = generatedFromInventory({ config, inventory: nativeInventory,
    identityCenter: {
      instanceArn: instances.Instances?.[0]?.InstanceArn ?? '',
      identityStoreId: instances.Instances?.[0]?.IdentityStoreId ?? '',
    },
  });
  writeFileSync('config/organization.generated.ts', formatGeneratedConfig(discovered));
  await commitGeneratedFile({ run: runCommand }, { workdir: process.cwd(), expectedSourceFingerprint });
  console.log('discovered foundation accounts; regenerated config/organization.generated.ts');

  const memberRole = (accountId: string) => `arn:aws:iam::${accountId}:role/OrganizationAccountAccessRole`;
  const memberEnvs: Record<string, NodeJS.ProcessEnv> = {};
  for (const [name, accountId] of Object.entries(ids.accountIds)) {
    const creds = await assumeMemberCredentials(
      {
        assumeRole: async (p) => {
          const out = await sts.send(new AssumeRoleCommand(p)).catch((error) => {
            throw credentialError(error, `assume ${name} admin role`);
          });
          return {
            AccessKeyId: out.Credentials?.AccessKeyId,
            SecretAccessKey: out.Credentials?.SecretAccessKey,
            SessionToken: out.Credentials?.SessionToken,
          };
        },
      },
      memberRole(accountId),
    ).catch((error) => {
      throw credentialError(error, `assume ${name} admin role`);
    });
    memberEnvs[name] = { ...process.env, ...creds, AWS_REGION: region, AWS_DEFAULT_REGION: region,
      AWS_PROFILE: undefined, AWS_DEFAULT_PROFILE: undefined, AWS_ROLE_ARN: undefined, AWS_WEB_IDENTITY_TOKEN_FILE: undefined };
  }

  const deployment = createDeploymentAdapter({ managementClient: cfnClient, managementAccountId: callerAccountId, homeRegion: region,
    installationId: nativeInventory.manifest.installation.installationId, run: runCommand,
    async assumeAccount(accountId, targetRegion) {
      const entry = Object.entries(ids.accountIds).find(([, id]) => id === accountId);
      if (!entry) throw new Error('bootstrap target is outside native control-plane accounts');
      const env: NodeJS.ProcessEnv = { ...memberEnvs[entry[0]]!, AWS_REGION: targetRegion, AWS_DEFAULT_REGION: targetRegion };
      const credentials = { accessKeyId: env.AWS_ACCESS_KEY_ID!, secretAccessKey: env.AWS_SECRET_ACCESS_KEY!, sessionToken: env.AWS_SESSION_TOKEN };
      return { cfn: new CloudFormationClient({ region: targetRegion, credentials }), codepipeline: new CodePipelineClient({ region: targetRegion, credentials }), env };
    },
  });
  let lastInventory = nativeInventory;
  const repoUrl = `https://git-codecommit.${region}.amazonaws.com/v1/repos/organization`;
  await applyBootstrapTargets({ ...deployment,
    async loadInventory() {
      const live = await loadLiveInventory({ cfn: cfnClient, orgs, sts, organizationName: config.organizationName, homeRegion: region, mode: 'steady' });
      if (!live) throw new Error('bootstrap native inventory vanished: recovery required');
      lastInventory = live; return live;
    },
    async persistInventory(next) {
      const expected = templateFingerprint(lastInventory.stacks[ROOT_INVENTORY_STACK].template);
      await persistManifest({ async read() {
        const root = await createInventoryReader(cfnClient).readStack(ROOT_INVENTORY_STACK);
        if (!root) throw new Error('bootstrap root inventory vanished: recovery required'); return root;
      }, async deploy(template) { await deployTemplate(cfn, { stackName: ROOT_INVENTORY_STACK, templateBody: JSON.stringify(template) }); } }, expected, next);
    },
    async seedSource() { await ensureInitialGitRevision({ run: runCommand }, { workdir: process.cwd(), remoteUrl: repoUrl,
      sourceEnv: memberEnvs['source']!, expectedSourceFingerprint }); },
  }, { config, identityCenter: discovered.identityCenter });

  const deployRoleArn = `arn:aws:iam::${ids.accountIds.orgInfra}:role/OrgForgeDeployBuildRole`;
  const trustState = await ensureDeploymentTrust(cfn, 'OrgForgeBootstrapStack', deployRoleArn);
  console.log(`deployment trust handoff: ${trustState}`);

  const orgInfraEnv = memberEnvs['orgInfra']!;
  const codepipelineClient = new CodePipelineClient({ region, credentials: {
    accessKeyId: orgInfraEnv.AWS_ACCESS_KEY_ID!, secretAccessKey: orgInfraEnv.AWS_SECRET_ACCESS_KEY!, sessionToken: orgInfraEnv.AWS_SESSION_TOKEN,
  } });

  await verifyPipelineHandoff(
    {
      codepipeline: {
        async startExecution(pipelineName: string) {
          try {
            const out = await codepipelineClient.send(new StartPipelineExecutionCommand({ name: pipelineName }));
            return { executionId: out.pipelineExecutionId ?? '' };
          } catch (error) {
            throw credentialError(error, 'start pipeline execution');
          }
        },
        async getExecution(pipelineName: string, executionId: string) {
          try {
            const out = await codepipelineClient.send(new GetPipelineExecutionCommand({ pipelineName, pipelineExecutionId: executionId }));
            return { status: out.pipelineExecution?.status ?? '' };
          } catch (error) {
            throw credentialError(error, 'poll pipeline execution');
          }
        },
      },
    },
    { pipelineName: 'OrgForgeOrganizationPipeline' },
  );

  console.log(`bootstrap complete:
  org-infra: ${ids.accountIds.orgInfra}
  source: ${ids.accountIds.source}
  repository: ${repoUrl}
  pipeline: OrgForgeOrganizationPipeline
pending (manual): Identity Center instance enablement (if warned above), registrar steps for any domains.`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
