import { writeFileSync } from 'node:fs';
import {
  CloudFormationClient,
  CreateChangeSetCommand,
  DescribeStacksCommand,
  ExecuteChangeSetCommand,
  GetTemplateCommand,
  UpdateTerminationProtectionCommand,
} from '@aws-sdk/client-cloudformation';
import { CodePipelineClient } from '@aws-sdk/client-codepipeline';
import {
  DescribeOrganizationCommand,
  EnableAWSServiceAccessCommand,
  ListRootsCommand,
  RegisterDelegatedAdministratorCommand,
  OrganizationsClient,
} from '@aws-sdk/client-organizations';
import { ListInstancesCommand, SSOAdminClient } from '@aws-sdk/client-sso-admin';
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { createCredentialProvider, normalizeCredentialChain, type CredentialChain, type AwsCredentialIdentityProvider } from '../lib/bootstrap/credentials.js';
import { platformToolkitSpec } from '../lib/bootstrap/platform-toolkit.js';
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
import { createHandoffClient, verifyPipelineHandoff } from '../lib/bootstrap/pipeline-handoff.js';
import { createManagementPreparationClients, prepareManagement } from '../lib/bootstrap/prepare-management.js';
import { parseInstallationArgs } from '../lib/bootstrap/installation-args.js';
import type { BootstrapOutcome } from '../lib/bootstrap/outcome.js';
import { identityWorkFromInventory, runPreflight } from '../lib/bootstrap/preflight.js';
import { listSsoDelegatedAccounts } from '../lib/bootstrap/sso-delegation.js';
import { runCommand } from '../lib/bootstrap/run-command.js';
import { loadLiveInventory } from '../lib/inventory/live-reader.js';
import { assertImmutableIdentities } from '../lib/inventory/reconcile.js';
import { installationIdentity, ROOT_INVENTORY_STACK } from '../lib/inventory/types.js';
import { generatedFromInventory } from '../lib/config/live-context.js';
import { formatGeneratedConfig, writeDiscoveredGenerated, type GeneratedConfig } from '../lib/config/generate.js';
import { validateOrganizationConfig } from '../lib/config/schema.js';

const USAGE = `usage: pnpm org-forge:bootstrap -- [--profile <name>] [--create-organization]

One-time management-account installation. Organization creation with ALL features
is a separate explicit mutation requiring --create-organization. No workload
account adoption. Stack changes require preflight and native ownership checks.
Pending prerequisites/approval emit a resumable JSON outcome and exit 3.`;

let options: ReturnType<typeof parseInstallationArgs>;
try { options = parseInstallationArgs(process.argv.slice(2), 'bootstrap'); }
catch (error) { console.error(error instanceof Error ? error.message : 'invalid arguments'); console.error(USAGE); process.exit(2); }
if (options.help) {
  console.log(USAGE);
  process.exit(0);
}
const profile = options.profile;

function credentialError(error: unknown, action: string): Error {
  return toCredentialError(error, profile, action);
}

async function main(): Promise<BootstrapOutcome> {
  const expectedSourceFingerprint = await assertBootstrapGitPrerequisites({ run: runCommand }, { workdir: process.cwd() });
  const { default: input } = await import('../config/organization.config.js');
  const { default: generated } = await import('../config/organization.generated.js');
  const config = validateOrganizationConfig(input);
  const region = config.homeRegion;
  const operatorChain = normalizeCredentialChain({ base: { kind: 'profile', profile }, roles: [] });
  const credentials = createCredentialProvider(operatorChain);
  const sts = new STSClient({ credentials, region });
  const orgs = new OrganizationsClient({ credentials, region });
  const sso = new SSOAdminClient({ credentials, region });
  const cfnClient = new CloudFormationClient({ credentials, region });
  const preparation = await prepareManagement(createManagementPreparationClients({ orgs, sts }), { allowCreateOrganization: options.createOrganization });
  if (preparation.created) console.log(`organization ${preparation.organizationId} explicitly created with ALL features; stack installation is a separate phase`);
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
  if (!preflight.failures.length && preflight.pending?.length) return { status: 'awaiting-prerequisites', pending: preflight.pending };
  if (!preflight.ok) {
    for (const f of preflight.failures) console.error(`failure: ${f}`);
    throw new Error(`preflight failed before stack mutation: fix the items above, then rerun${preparation.created ? `; organization ${preparation.organizationId} was already explicitly created` : ' (no changes were made)'}`);
  }
  const callerAccountId = preflight.callerAccountId!;
  const rootId = preflight.rootId!;

  // Persist pre-deploy discovery FIRST: the management-stack synth renders
  // OUs under this root, so a placeholder root here would CREATE under it.
  const orgPre = await orgs.send(new DescribeOrganizationCommand({})).catch((error) => {
    throw credentialError(error, 'describe organization');
  });
  if (orgPre.Organization?.Id !== preparation.organizationId || orgPre.Organization.MasterAccountId !== preparation.managementAccountId) throw new Error('organization management identity changed during bootstrap preparation');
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
  const memberChain = (accountId: string, targetRegion: string): CredentialChain => ({ ...operatorChain,
    roles: [...operatorChain.roles, { roleArn: memberRole(accountId), region: targetRegion, sessionName: 'org-forge-bootstrap' }] });
  const memberProviders = new Map<string, AwsCredentialIdentityProvider>();
  const memberProvider = (accountId: string, targetRegion: string) => {
    const key = `${accountId}/${targetRegion}`;
    if (!memberProviders.has(key)) memberProviders.set(key, createCredentialProvider(memberChain(accountId, targetRegion)));
    return memberProviders.get(key)!;
  };

  const deployment = createDeploymentAdapter({ managementClient: cfnClient, managementAccountId: callerAccountId, homeRegion: region,
    installationId: nativeInventory.manifest.installation.installationId,
    toolkitSpec: (target) => platformToolkitSpec({ target, installationId: nativeInventory.manifest.installation.installationId, orgInfraAccountId: ids.accountIds.orgInfra }),
    async assumeAccount(accountId, targetRegion) {
      if (!Object.values(ids.accountIds).includes(accountId)) throw new Error('bootstrap target is outside native control-plane accounts');
      const credentials = memberProvider(accountId, targetRegion);
      return { cfn: new CloudFormationClient({ region: targetRegion, credentials }), codepipeline: new CodePipelineClient({ region: targetRegion, credentials }) };
    },
  });
  let lastInventory = nativeInventory;
  const repoUrl = `https://git-codecommit.${region}.amazonaws.com/v1/repos/organization`;
  let seededRevision = '';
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
      }, async deploy(template) { await deployTemplate(cfn, { stackName: ROOT_INVENTORY_STACK, templateBody: JSON.stringify(template),
        ownership: { installationId: nativeInventory.manifest.installation.installationId, accountId: callerAccountId,
          region, expectedStackId: lastInventory.stacks[ROOT_INVENTORY_STACK].stackId } }); } }, expected, next);
    },
    async seedSource(repository) { const seeded = await ensureInitialGitRevision({ run: runCommand }, { workdir: process.cwd(),
      remoteUrl: `https://git-codecommit.${repository.region}.amazonaws.com/v1/repos/${repository.repositoryName}`,
      trackingBranch: repository.branch, sourceChain: memberChain(repository.accountId, repository.region), expectedSourceFingerprint });
      seededRevision = seeded.revisionId;
    },
  }, { config, identityCenter: discovered.identityCenter });

  const deployRoleArn = `arn:aws:iam::${ids.accountIds.orgInfra}:role/OrgForgeDeployBuildRole`;
  const trustState = await ensureDeploymentTrust(cfn, 'OrgForgeBootstrapStack', deployRoleArn);
  console.log(`deployment trust handoff: ${trustState}`);

  const codepipelineClient = new CodePipelineClient({ region, credentials: memberProvider(ids.accountIds.orgInfra, region) });

  const outcome = await verifyPipelineHandoff({ codepipeline: createHandoffClient(codepipelineClient) }, { pipelineName: 'OrgForgeOrganizationPipeline', revisionId: seededRevision });

  console.log(`bootstrap ${outcome.status}:
  org-infra: ${ids.accountIds.orgInfra}
  source: ${ids.accountIds.source}
  repository: ${repoUrl}
  pipeline: OrgForgeOrganizationPipeline
live acceptance remains unverified.`);
  return { ...outcome, pending: [...outcome.pending,
    ...(config.identity.enabled ? [`Enroll users/group memberships in Identity Center (${region}) after the pipeline provisions OrgAdmins, Developers and ReleaseApprovers; MFA is a human prerequisite.`] : []),
    ...(config.dns.createHostedZone ? ['Apply actual parent-zone nameservers at the registrar and verify DNS manually.'] : []),
  ] };
}

main().then((outcome) => { console.log(JSON.stringify(outcome)); if (outcome.status !== 'control-plane-installed') process.exitCode = 3; }).catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
