import { writeFileSync } from 'node:fs';
import { fromIni } from '@aws-sdk/credential-providers';
import {
  CloudFormationClient,
  CreateChangeSetCommand,
  DescribeStacksCommand,
  ExecuteChangeSetCommand,
  waitUntilStackCreateComplete,
  waitUntilStackUpdateComplete,
} from '@aws-sdk/client-cloudformation';
import {
  CodePipelineClient,
  GetPipelineExecutionCommand,
  StartPipelineExecutionCommand,
} from '@aws-sdk/client-codepipeline';
import {
  DescribeOrganizationCommand,
  ListRootsCommand,
  OrganizationsClient,
} from '@aws-sdk/client-organizations';
import { ListInstancesCommand, SSOAdminClient } from '@aws-sdk/client-sso-admin';
import { AssumeRoleCommand, GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { assumeMemberCredentials } from '../lib/bootstrap/member-account-credentials.js';
import { ensureDeploymentTrust, ensureManagementStack } from '../lib/bootstrap/ensure-management-stack.js';
import { ensureMemberCdkBootstrap } from '../lib/bootstrap/ensure-cdk-bootstrap.js';
import { ensureInitialGitRevision } from '../lib/bootstrap/ensure-git-source.js';
import { verifyPipelineHandoff } from '../lib/bootstrap/pipeline-handoff.js';
import { runPreflight } from '../lib/bootstrap/preflight.js';
import { runCommand } from '../lib/bootstrap/run-command.js';
import { checkStableAgainstRevision } from '../lib/bootstrap/stable-gate.js';
import { formatGeneratedConfig, type GeneratedConfig } from '../lib/config/generate.js';
import { validateOrganizationConfig } from '../lib/config/schema.js';

const USAGE = `usage: pnpm bootstrap -- [--profile <name>]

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
  const name = (error as { name?: string })?.name ?? '';
  if (['ExpiredTokenException', 'UnrecognizedClientException', 'InvalidClientTokenId'].includes(name)) {
    return new Error(`${action} failed: credentials for --profile ${profile} are expired or invalid — refresh them (aws sso login --profile ${profile}) and retry`);
  }
  return error as Error;
}

async function main() {
  const { default: input } = await import('../config/organization.config.js');
  const { default: generated } = await import('../config/organization.generated.js');
  const config = validateOrganizationConfig(input);
  const region = config.homeRegion;
  const credentials = fromIni({ profile });
  const sts = new STSClient({ credentials, region });
  const orgs = new OrganizationsClient({ credentials, region });
  const sso = new SSOAdminClient({ credentials, region });
  const cfnClient = new CloudFormationClient({ credentials, region });
  const codepipelineClient = new CodePipelineClient({ credentials, region });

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
          return { FeatureSet: out.Organization?.FeatureSet ?? '' };
        } catch (error) {
          throw credentialError(error, 'preflight');
        }
      },
      async listRoots() {
        const out = await orgs.send(new ListRootsCommand({}));
        return { RootId: out.Roots?.[0]?.Id ?? '' };
      },
    },
    sso: {
      async listInstances() {
        const out = await sso.send(new ListInstancesCommand({}));
        return (out.Instances ?? []).map((i) => ({ InstanceArn: i.InstanceArn }));
      },
    },
  }, { generated }).catch((error) => {
    throw credentialError(error, 'preflight');
  });
  for (const w of preflight.warnings) console.warn(`warning: ${w}`);
  if (!preflight.ok) {
    for (const f of preflight.failures) console.error(`failure: ${f}`);
    throw new Error('preflight failed: fix the items above, then re-run (no changes were made)');
  }
  const callerAccountId = preflight.callerAccountId!;
  const rootId = preflight.rootId!;

  await checkStableAgainstRevision({ run: runCommand }, { workdir: process.cwd(), current: config });

  const cfn = {
    async describeStacks(params: { StackName: string }) {
      const out = await cfnClient.send(new DescribeStacksCommand(params));
      return { Stacks: (out.Stacks ?? []).map((s) => ({ StackName: s.StackName, StackStatus: s.StackStatus, Outputs: s.Outputs })) };
    },
    async createChangeSet(params: Record<string, unknown>) {
      return cfnClient.send(new CreateChangeSetCommand(params as never));
    },
    async executeChangeSet(params: Record<string, unknown>) {
      return cfnClient.send(new ExecuteChangeSetCommand(params as never));
    },
    async waitFor(state: string, params: Record<string, unknown>) {
      const waiter = state === 'StackCreateComplete' ? waitUntilStackCreateComplete : waitUntilStackUpdateComplete;
      return waiter({ client: cfnClient, maxWaitTime: 1800 }, params as never);
    },
  };

  const ids = await ensureManagementStack({ cfn, run: runCommand }, { config, rootId });

  const org = await orgs.send(new DescribeOrganizationCommand({}));
  const instances = await sso.send(new ListInstancesCommand({}));
  const discovered: GeneratedConfig = {
    managementAccountId: callerAccountId,
    organizationId: org.Organization?.Id ?? '',
    rootId,
    homeRegion: region,
    ouIds: ids.ouIds,
    accountIds: { orgInfra: ids.accountIds.orgInfra, source: ids.accountIds.source },
    identityCenter: {
      instanceArn: instances.Instances?.[0]?.InstanceArn ?? '',
      identityStoreId: instances.Instances?.[0]?.IdentityStoreId ?? '',
    },
  };
  writeFileSync('config/organization.generated.ts', formatGeneratedConfig(discovered));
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
    memberEnvs[name] = { ...process.env, ...creds, AWS_REGION: region };
  }

  const memberCfn = (env: NodeJS.ProcessEnv) => ({
    async describeStacks(params: { StackName: string }) {
      const client = new CloudFormationClient({
        region,
        credentials: {
          accessKeyId: env['AWS_ACCESS_KEY_ID']!,
          secretAccessKey: env['AWS_SECRET_ACCESS_KEY']!,
          sessionToken: env['AWS_SESSION_TOKEN'],
        },
      });
      const out = await client.send(new DescribeStacksCommand(params));
      return { Stacks: (out.Stacks ?? []).map((s) => ({ StackName: s.StackName })) };
    },
  });

  for (const [name, accountId] of Object.entries(ids.accountIds)) {
    const state = await ensureMemberCdkBootstrap(
      { cfn: memberCfn(memberEnvs[name]!), run: runCommand },
      { accountId, region, memberEnv: memberEnvs[name]! },
    );
    console.log(`${name}: CDK bootstrap ${state}`);
  }

  const deploy = (stack: string, env: NodeJS.ProcessEnv) =>
    runCommand('npx', ['cdk', 'deploy', stack, '--require-approval', 'never', '--region', region], { env });
  await deploy('SourceInfrastructureStack', memberEnvs['source']!);
  const repoUrl = `https://git-codecommit.${region}.amazonaws.com/v1/repos/organization`;
  await ensureInitialGitRevision({ run: runCommand }, { workdir: process.cwd(), remoteUrl: repoUrl });
  await deploy('OrganizationPipelineStack', memberEnvs['orgInfra']!);

  const deployRoleArn = `arn:aws:iam::${ids.accountIds.orgInfra}:role/OrgForgePipelineDeployRole`;
  await ensureDeploymentTrust(cfn, 'OrgForgeBootstrapStack', deployRoleArn);

  await verifyPipelineHandoff(
    {
      codepipeline: {
        async startExecution(pipelineName: string) {
          const out = await codepipelineClient.send(new StartPipelineExecutionCommand({ name: pipelineName }));
          return { executionId: out.pipelineExecutionId ?? '' };
        },
        async getExecution(pipelineName: string, executionId: string) {
          const out = await codepipelineClient.send(new GetPipelineExecutionCommand({ pipelineName, pipelineExecutionId: executionId }));
          return { status: out.pipelineExecution?.status ?? '' };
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
