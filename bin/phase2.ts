import { writeFileSync } from 'node:fs';
import { App } from 'aws-cdk-lib';
import {
  CloudFormationClient,
  CreateChangeSetCommand,
  DescribeStacksCommand,
  ExecuteChangeSetCommand,
  waitUntilStackCreateComplete,
  waitUntilStackUpdateComplete,
} from '@aws-sdk/client-cloudformation';
import {
  AttachPolicyCommand,
  DescribeOrganizationCommand,
  DescribePolicyCommand,
  ListPoliciesCommand,
  ListRootsCommand,
  ListTargetsForPolicyCommand,
  OrganizationsClient,
} from '@aws-sdk/client-organizations';
import { ListInstancesCommand, SSOAdminClient } from '@aws-sdk/client-sso-admin';
import {
  DescribeImageAttributeCommand,
  DescribeImagesCommand,
  DescribeSnapshotAttributeCommand,
  EC2Client,
  GetEbsDefaultKmsKeyIdCommand,
  ModifyImageAttributeCommand,
  ModifySnapshotAttributeCommand,
} from '@aws-sdk/client-ec2';
import { AssumeRoleCommand, GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { assumeMemberCredentials } from '../lib/bootstrap/member-account-credentials.js';
import { ensureMemberCdkBootstrap } from '../lib/bootstrap/ensure-cdk-bootstrap.js';
import { commitGeneratedFile } from '../lib/bootstrap/ensure-git-source.js';import { runPreflight } from '../lib/bootstrap/preflight.js';
import { runCommand } from '../lib/bootstrap/run-command.js';
import { checkStableAgainstRevision } from '../lib/bootstrap/stable-gate.js';
import { toCredentialError } from '../lib/bootstrap/credentials-error.js';
import { deployTemplate, deployTopology } from '../lib/pipeline/deploy-topology.js';
import { deployMemberStacks, type MemberDeployTarget } from '../lib/pipeline/deploy-members.js';
import { verifyOrganization } from '../lib/pipeline/verify.js';
import { projectStackName } from '../lib/management/org-forge-project-stack.js';
import { listPolicyTargets } from '../lib/access/deploy-access.js';
import { deploymentRoleArn, pipelineCredentials } from '../lib/pipeline/deploy-auth.js';
import { decideScpStrategy, findAdoptedPolicyId, listOrganizationPolicies } from '../lib/policies/scp-baseline.js';
import { OrgForgePoliciesStack } from '../lib/management/org-forge-policies-stack.js';
import { tieredScpWarning } from '../lib/policies/scp-content.js';
import { OrgForgeBillingStack } from '../lib/management/org-forge-billing-stack.js';
import { initAccounts } from '../lib/pipeline/init-accounts.js';
import { defaultSynthStacks, runPhase2 } from '../lib/pipeline/phase2.js';
import { formatGeneratedConfig, resolveConfig } from '../lib/config/generate.js';
import { validateOrganizationConfig } from '../lib/config/schema.js';

const args = process.argv.slice(2);
const profileIndex = args.indexOf('--profile');
const profile = profileIndex >= 0 ? args[profileIndex + 1] : undefined;

async function main() {
  const { default: input } = await import('../config/organization.config.js');
  const { default: generated } = await import('../config/organization.generated.js');
  const config = validateOrganizationConfig(input);
  const previous = resolveConfig(input, generated, { allowMissingGenerated: false }).generated!;
  const region = config.homeRegion;
  // CodeBuild has no profiles: ambient default chain unless --profile overrides (local runs).
  const ambient = new STSClient({ credentials: pipelineCredentials(profile), region });
  const mgmtEnv = await assumeMemberCredentials(
    {
      assumeRole: async (p) => {
        const out = await ambient.send(new AssumeRoleCommand(p));
        return { AccessKeyId: out.Credentials?.AccessKeyId, SecretAccessKey: out.Credentials?.SecretAccessKey, SessionToken: out.Credentials?.SessionToken };
      },
    },
    deploymentRoleArn(previous.managementAccountId),
  ).catch((e) => {
    throw toCredentialError(e, profile ?? 'ambient', 'assume deployment role');
  });
  const credentials = {
    accessKeyId: mgmtEnv.AWS_ACCESS_KEY_ID,
    secretAccessKey: mgmtEnv.AWS_SECRET_ACCESS_KEY,
    sessionToken: mgmtEnv.AWS_SESSION_TOKEN,
  };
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
        return {
          Stacks: (out.Stacks ?? []).map((s) => ({
            StackName: s.StackName,
            StackStatus: s.StackStatus,
            Outputs: (s.Outputs ?? []).map((o) => ({ OutputKey: o.OutputKey, OutputValue: o.OutputValue })),
          })),
        };
      } catch (error) {
        throw err(error, 'describe member stack');
      }
    },
  });

  const assumeMemberEnv = async (accountId: string): Promise<NodeJS.ProcessEnv> => {
    const out = await sts
      .send(new AssumeRoleCommand({ RoleArn: `arn:aws:iam::${accountId}:role/OrganizationAccountAccessRole`, RoleSessionName: 'org-forge-phase2' }))
      .catch((e) => {
        throw err(e, `assume member role in ${accountId}`);
      });
    return {
      ...process.env,
      AWS_ACCESS_KEY_ID: out.Credentials?.AccessKeyId!,
      AWS_SECRET_ACCESS_KEY: out.Credentials?.SecretAccessKey!,
      AWS_SESSION_TOKEN: out.Credentials?.SessionToken,
      AWS_REGION: region,
    };
  };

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

  const listed = await listOrganizationPolicies(orgs).catch((e) => {
    throw err(e, 'list organization policies');
  });
  const strategy = decideScpStrategy(listed.map((p) => p.Name ?? ''));
  const adoptedWarning = tieredScpWarning(strategy, config.security.scpGuardrails);
  if (adoptedWarning) console.warn(`warning: ${adoptedWarning}`);
  const adoptedId = findAdoptedPolicyId(listed);
  if (strategy === 'adopt' && !adoptedId) {
    throw new Error('adopt strategy decided but no adoptable policy ID found: recovery: inspect organization policies');
  }
  const policiesApp = new App();
  const policiesStack = new OrgForgePoliciesStack(policiesApp, 'OrgForgePoliciesStack', {
    rootId: previous.rootId,
    baselineStrategy: strategy,
    baselinePolicyId: adoptedId,
    scpGuardrails: config.security.scpGuardrails,
    extraScps: config.security.extraScps,
  });
  const policiesAssembly = policiesApp.synth();
  const policiesTemplate = JSON.stringify(
    (policiesAssembly.getStackArtifact(policiesStack.artifactId) as { template: unknown }).template,
  );
  const billingApp = new App();
  const billingStack = new OrgForgeBillingStack(billingApp, 'OrgForgeBillingStack', {
    alertEmails: config.billing.alertEmails,
    thresholdsUsd: config.billing.monthlyThresholdsUsd,
  });
  const billingAssembly = billingApp.synth();
  const billingTemplate = JSON.stringify(
    (billingAssembly.getStackArtifact(billingStack.artifactId) as { template: unknown }).template,
  );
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
      init: ({ accounts }) => {        const envCache = new Map<string, NodeJS.ProcessEnv>();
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
            deployBaseline: async (accountId, env, context) => {
              const contextArgs = Object.entries(context ?? {}).flatMap(([k, v]) => ['-c', `${k}=${v}`]);
              await runCommand('npx', ['cdk', 'deploy', 'MemberBaselineStack', '--require-approval', 'never', '--region', region, ...contextArgs], { env }).catch((e) => {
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
      memberDeploy: (targets: MemberDeployTarget[]) =>
        deployMemberStacks(
          {
            sts: {
              assumeRole: async (p) => {
                const out = await sts.send(new AssumeRoleCommand(p)).catch((e) => {
                  throw err(e, 'assume member role');
                });
                return { AccessKeyId: out.Credentials?.AccessKeyId, SecretAccessKey: out.Credentials?.SecretAccessKey, SessionToken: out.Credentials?.SessionToken };
              },
            },
            run: runCommand,
          },
          { targets },
        ),
      memberOutputs: async (targets: { accountId: string; stackName: string }[]) => {
        const outputs: Record<string, Record<string, string>> = {};
        for (const target of targets) {
          const env = await assumeMemberEnv(target.accountId);
          const { Stacks = [] } = await memberCfn(env).describeStacks({ StackName: target.stackName });
          outputs[target.stackName] = Object.fromEntries((Stacks[0]?.Outputs ?? []).map((o) => [o.OutputKey ?? '', o.OutputValue ?? '']));
        }
        return outputs;
      },
      imagesEc2: await (async () => {
        if (!previous.accountIds.images) return undefined;
        const env = await assumeMemberEnv(previous.accountIds.images);
        const ec2 = new EC2Client({
          region,
          credentials: { accessKeyId: env['AWS_ACCESS_KEY_ID']!, secretAccessKey: env['AWS_SECRET_ACCESS_KEY']!, sessionToken: env['AWS_SESSION_TOKEN'] },
        });
        const send = async (command: object, action: string): Promise<any> => {
          try {
            return await ec2.send(command as never);
          } catch (error) {
            throw err(error, action);
          }
        };
        return {
          async describeImages(amiIds: string[]) {
            const out = await send(new DescribeImagesCommand({ ImageIds: amiIds }), 'describe images');
            return (out.Images ?? []).map((image: any) => ({
              imageId: image.ImageId ?? '',
              snapshots: (image.BlockDeviceMappings ?? []).map((b: any) => b.Ebs?.SnapshotId).filter(Boolean),
              encrypted: (image.BlockDeviceMappings ?? []).some((b: any) => b.Ebs?.Encrypted),
              kmsKeyId: (image.BlockDeviceMappings ?? []).map((b: any) => b.Ebs?.KmsKeyId).find(Boolean),
            }));
          },
          async describeOwnedImages() {
            const out = await send(new DescribeImagesCommand({ Owners: ['self'] }), 'list owned images');
            const owned: { imageId: string; snapshots: string[]; sharedAccountIds: string[] }[] = [];
            for (const image of out.Images ?? []) {
              const attr = await send(new DescribeImageAttributeCommand({ ImageId: image.ImageId, Attribute: 'launchPermission' }), 'describe launch permissions');
              owned.push({
                imageId: image.ImageId ?? '',
                snapshots: ((image as any).BlockDeviceMappings ?? []).map((b: any) => b.Ebs?.SnapshotId).filter(Boolean),
                sharedAccountIds: ((attr as any).LaunchPermissions ?? []).map((p: any) => p.UserId).filter(Boolean),
              });
            }
            return owned;
          },
          async describeLaunchPermissions(imageId: string) {
            const out = await send(new DescribeImageAttributeCommand({ ImageId: imageId, Attribute: 'launchPermission' }), 'describe launch permissions');
            return ((out as any).LaunchPermissions ?? []).map((p: any) => p.UserId).filter(Boolean);
          },
          async describeSnapshotPermissions(snapshotId: string) {
            const out = await send(new DescribeSnapshotAttributeCommand({ SnapshotId: snapshotId, Attribute: 'createVolumePermission' }), 'describe snapshot permissions');
            return ((out as any).CreateVolumePermissions ?? []).map((p: any) => p.UserId).filter(Boolean);
          },
          async getEbsDefaultKmsKeyId() {
            const out = await send(new GetEbsDefaultKmsKeyIdCommand({}), 'describe default KMS key');
            return (out as any).KmsKeyId ?? '';
          },
          async setLaunchPermissions(imageId: string, add: string[], remove: string[]) {
            await send(
              new ModifyImageAttributeCommand({ ImageId: imageId, LaunchPermission: { Add: add.map((UserId) => ({ UserId })), Remove: remove.map((UserId) => ({ UserId })) } }),
              `share image ${imageId}`,
            );
          },
          async setSnapshotPermissions(snapshotId: string, add: string[], remove: string[]) {
            await send(
              new ModifySnapshotAttributeCommand({ SnapshotId: snapshotId, CreateVolumePermission: { Add: add.map((UserId) => ({ UserId })), Remove: remove.map((UserId) => ({ UserId })) } }),
              `share snapshot ${snapshotId}`,
            );
          },
        };
      })(),
      verifyOrg: async (generated) =>
        verifyOrganization(
          {
            assumeRole: async (accountId: string) => {
              await assumeMemberEnv(accountId);
            },
            stackOutputs: async (stackName: string) => {
              const { Stacks = [] } = await cfn.describeStacks({ StackName: stackName });
              return Object.fromEntries((Stacks[0]?.Outputs ?? []).map((o) => [o.OutputKey ?? '', o.OutputValue ?? '']));
            },
          },
          {
            generated,
            expectedStacks: [
              'OrgForgeBootstrapStack',
              'OrgForgeFoundationStack',
              'OrgForgePoliciesStack',
              'OrgForgeAccessManagementStack',
              ...config.projects.map((p) => projectStackName(p.key)),
            ],
          },
        ),
      describePolicy: async (policyId: string) => {
        const out = await orgs.send(new DescribePolicyCommand({ PolicyId: policyId })).catch((e) => {
          throw err(e, 'describe adopted policy');
        });
        return JSON.parse((out.Policy as { Content?: string })?.Content ?? '{}');
      },
      attachmentOps: {
        listTargets: async (policyId: string) =>
          listPolicyTargets(orgs, policyId).catch((e) => {
            throw err(e, 'list policy targets');
          }),
        attachPolicy: async (policyId: string, targetId: string) => {
          await orgs.send(new AttachPolicyCommand({ PolicyId: policyId, TargetId: targetId })).catch((e) => {
            throw err(e, 'attach adopted policy');
          });
        },
      },
    },
    {
      config,
      previous,
      extraManagementStacks: [
        { stackName: 'OrgForgePoliciesStack', templateBody: policiesTemplate },
        { stackName: 'OrgForgeBillingStack', templateBody: billingTemplate },
      ],
      adoptedPolicyId: strategy === 'adopt' ? adoptedId : undefined,
    },
  );
  console.log(`phase-2 complete: rediscovered ${Object.keys(final.accountIds.projects ?? {}).length} projects`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
