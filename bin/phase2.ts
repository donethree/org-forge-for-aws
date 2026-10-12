import { writeFileSync } from 'node:fs';
import { App } from 'aws-cdk-lib';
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
  DescribeOrganizationCommand,
  ListRootsCommand,
  OrganizationsClient,
} from '@aws-sdk/client-organizations';
import { ListInstancesCommand, SSOAdminClient } from '@aws-sdk/client-sso-admin';
import { AssumeRoleCommand, GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { assumeMemberCredentials } from '../lib/bootstrap/member-account-credentials.js';
import { ensureMemberCdkBootstrap } from '../lib/bootstrap/ensure-cdk-bootstrap.js';
import { commitGeneratedFile } from '../lib/bootstrap/ensure-git-source.js';
import { runPreflight } from '../lib/bootstrap/preflight.js';
import { runCommand } from '../lib/bootstrap/run-command.js';
import { checkStableAgainstRevision } from '../lib/bootstrap/stable-gate.js';
import { toCredentialError } from '../lib/bootstrap/credentials-error.js';
import { deployTemplate, deployTopology } from '../lib/pipeline/deploy-topology.js';
import { initAccounts } from '../lib/pipeline/init-accounts.js';
import { defaultSynthStacks, runPhase2 } from '../lib/pipeline/phase2.js';
import { formatGeneratedConfig, resolveConfig } from '../lib/config/generate.js';
import { validateOrganizationConfig } from '../lib/config/schema.js';

const args = process.argv.slice(2);
const profileIndex = args.indexOf('--profile');
const profile = profileIndex >= 0 ? args[profileIndex + 1] : 'management';

async function main() {
  const { default: input } = await import('../config/organization.config.js');
  const { default: generated } = await import('../config/organization.generated.js');
  const config = validateOrganizationConfig(input);
  const previous = resolveConfig(input, generated, { allowMissingGenerated: false }).generated!;
  const region = config.homeRegion;
  const credentials = fromIni({ profile });
  const sts = new STSClient({ credentials, region });
  const orgs = new OrganizationsClient({ credentials, region });
  const sso = new SSOAdminClient({ credentials, region });
  const cfnClient = new CloudFormationClient({ credentials, region });
  const err = (e: unknown, action: string): Error => toCredentialError(e, profile ?? 'management', action);

  const cfn = {
    async describeStacks(params: { StackName: string }) {
      try {
        const out = await cfnClient.send(new DescribeStacksCommand(params));
        return { Stacks: (out.Stacks ?? []).map((s) => ({ StackName: s.StackName, StackStatus: s.StackStatus, Outputs: s.Outputs })) };
      } catch (error) {
        throw err(error, 'describe stack');
      }
    },
    async createChangeSet(params: Record<string, unknown>) {
      try {
        return cfnClient.send(new CreateChangeSetCommand(params as never));
      } catch (error) {
        throw err(error, 'create change set');
      }
    },
    async executeChangeSet(params: Record<string, unknown>) {
      try {
        return cfnClient.send(new ExecuteChangeSetCommand(params as never));
      } catch (error) {
        throw err(error, 'execute change set');
      }
    },
    async waitFor(state: string, params: Record<string, unknown>) {
      const waiter = state === 'StackCreateComplete' ? waitUntilStackCreateComplete : waitUntilStackUpdateComplete;
      return waiter({ client: cfnClient, maxWaitTime: 1800 }, params as never);
    },
  };

  const memberCfn = (env: NodeJS.ProcessEnv) => ({
    async describeStacks(params: { StackName: string }) {
      const client = new CloudFormationClient({
        region,
        credentials: { accessKeyId: env['AWS_ACCESS_KEY_ID']!, secretAccessKey: env['AWS_SECRET_ACCESS_KEY']!, sessionToken: env['AWS_SESSION_TOKEN'] },
      });
      try {
        const out = await client.send(new DescribeStacksCommand(params));
        return { Stacks: (out.Stacks ?? []).map((s) => ({ StackName: s.StackName })) };
      } catch (error) {
        throw err(error, 'describe member stack');
      }
    },
  });

  const clients = {
    sts: {
      async getCallerIdentity() {
        const out = await sts.send(new GetCallerIdentityCommand({})).catch((e) => {
          throw err(e, 'preflight');
        });
        return { Account: out.Account ?? '' };
      },
    },
    orgs: {
      async describeOrganization() {
        const out = await orgs.send(new DescribeOrganizationCommand({})).catch((e) => {
          throw err(e, 'preflight');
        });
        return { FeatureSet: out.Organization?.FeatureSet ?? '' };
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
  };

  const final = await runPhase2(
    {
      preflight: (cfg) => runPreflight(cfg, clients, { generated }),
      checkStable: (current) => checkStableAgainstRevision({ run: runCommand }, { workdir: process.cwd(), current }),
      synthStacks: (cfg, ouIds) => defaultSynthStacks(new App(), cfg, ouIds),
      deploy: (stacks) =>
        deployTopology({ cfn, deploy: (name, body) => deployTemplate(cfn, { stackName: name, templateBody: body }) }, { stacks }),
      discover: async () => {
        const organization = await orgs.send(new DescribeOrganizationCommand({})).catch((e) => {
          throw err(e, 'describe organization');
        });
        const roots = await orgs.send(new ListRootsCommand({})).catch((e) => {
          throw err(e, 'list roots');
        });
        const inst = await sso.send(new ListInstancesCommand({})).catch((e) => {
          throw err(e, 'list instances');
        });
        return {
          organizationId: organization.Organization?.Id ?? '',
          rootId: roots.Roots?.[0]?.Id ?? '',
          instances: (inst.Instances ?? []).map((i) => ({ instanceArn: i.InstanceArn ?? '', identityStoreId: i.IdentityStoreId ?? '' })),
        };
      },
      persist: async (generatedOut) => {
        writeFileSync('config/organization.generated.ts', formatGeneratedConfig(generatedOut));
        await commitGeneratedFile({ run: runCommand }, { workdir: process.cwd() });
      },
      init: ({ accounts }) => {
        const envCache = new Map<string, NodeJS.ProcessEnv>();
        return initAccounts(
          {
            sts: {
              assumeRole: async (p) => {
                const out = await sts.send(new AssumeRoleCommand(p)).catch((e) => {
                  throw err(e, 'assume member role');
                });
                const creds = { AccessKeyId: out.Credentials?.AccessKeyId, SecretAccessKey: out.Credentials?.SecretAccessKey, SessionToken: out.Credentials?.SessionToken };
                const accountId = /::(\d+):/.exec(p.RoleArn)?.[1];
                if (accountId && creds.AccessKeyId) {
                  envCache.set(accountId, {
                    ...process.env,
                    AWS_ACCESS_KEY_ID: creds.AccessKeyId,
                    AWS_SECRET_ACCESS_KEY: creds.SecretAccessKey!,
                    AWS_SESSION_TOKEN: creds.SessionToken,
                    AWS_REGION: region,
                  });
                }
                return creds;
              },
            },
            cfnFor: memberCfn,
            run: runCommand,
            deployBaseline: async (accountId, env) => {
              await runCommand('npx', ['cdk', 'deploy', 'MemberBaselineStack', '--require-approval', 'never', '--region', region], { env }).catch((e) => {
                throw err(e, `deploy baseline to ${accountId}`);
              });
            },
            baselinePresent: async (accountId) => {
              const env = envCache.get(accountId);
              if (!env) return false;
              try {
                const { Stacks = [] } = await memberCfn(env).describeStacks({ StackName: 'MemberBaselineStack' });
                return Stacks.length > 0;
              } catch {
                return false;
              }
            },
          },
          { accounts, region },
        );
      },
    },
    { config, previous },
  );
  console.log(`phase-2 complete: rediscovered ${Object.keys(final.accountIds.projects ?? {}).length} projects`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
