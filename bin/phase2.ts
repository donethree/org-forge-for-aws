import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { App } from 'aws-cdk-lib';
import { CloudFormationClient, CreateChangeSetCommand, DescribeStacksCommand, ExecuteChangeSetCommand } from '@aws-sdk/client-cloudformation';
import { CodePipelineClient } from '@aws-sdk/client-codepipeline';
import { EventBridgeClient } from '@aws-sdk/client-eventbridge';
import { CodeBuildClient } from '@aws-sdk/client-codebuild';
import { CodeCommitClient } from '@aws-sdk/client-codecommit';
import { KMSClient } from '@aws-sdk/client-kms';
import { ECRClient } from '@aws-sdk/client-ecr';
import { AttachPolicyCommand, DescribeOrganizationCommand, DescribePolicyCommand, ListRootsCommand, OrganizationsClient } from '@aws-sdk/client-organizations';
import { ListInstancesCommand, SSOAdminClient } from '@aws-sdk/client-sso-admin';
import { EC2Client } from '@aws-sdk/client-ec2';
import { AssumeRoleCommand, GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { assumeMemberCredentials } from '../lib/bootstrap/member-account-credentials.js';
import { identityWorkFromInventory, runPreflight } from '../lib/bootstrap/preflight.js';
import { listSsoDelegatedAccounts } from '../lib/bootstrap/sso-delegation.js';
import { runCommand } from '../lib/bootstrap/run-command.js';
import { loadLiveInventory } from '../lib/inventory/live-reader.js';
import { persistManifest, templateFingerprint } from '../lib/inventory/manifest.js';
import { createInventoryReader } from '../lib/inventory/cfn-adapter.js';
import { ROOT_INVENTORY_STACK, type InventorySnapshot } from '../lib/inventory/types.js';
import { generatedFromInventory } from '../lib/config/live-context.js';
import { toCredentialError } from '../lib/bootstrap/credentials-error.js';
import { deployTemplate } from '../lib/pipeline/deploy-topology.js';
import { waitForCloudFormation } from '../lib/bootstrap/change-sets.js';
import { createDeploymentAdapter } from '../lib/pipeline/deployment-adapter.js';
import { verifyDeployment } from '../lib/pipeline/readiness.js';
import { createReadinessAdapter } from '../lib/pipeline/readiness-adapter.js';
import { listPolicyTargets } from '../lib/access/deploy-access.js';
import { deploymentRoleArn, pipelineCredentials } from '../lib/pipeline/deploy-auth.js';
import { resolveScpBaseline, listOrganizationPolicies } from '../lib/policies/scp-baseline.js';
import { OrgForgePoliciesStack } from '../lib/management/org-forge-policies-stack.js';
import { tieredScpWarning } from '../lib/policies/scp-content.js';
import { OrgForgeBillingStack } from '../lib/management/org-forge-billing-stack.js';
import { runPhase2 } from '../lib/pipeline/phase2.js';
import { formatGeneratedConfig } from '../lib/config/generate.js';
import { validateOrganizationConfig } from '../lib/config/schema.js';
import { createSharingAdapter } from '../lib/images/ec2-sharing-adapter.js';

const args = process.argv.slice(2);
const profileIndex = args.indexOf('--profile');
const profile = profileIndex >= 0 ? args[profileIndex + 1] : undefined;

async function main() {
  const { default: input } = await import('../config/organization.config.js');
  const { default: generated } = await import('../config/organization.generated.js');
  const config = validateOrganizationConfig(input); const region = config.homeRegion;
  const ambient = new STSClient({ credentials: pipelineCredentials(profile), region });
  const mgmtEnv = await assumeMemberCredentials({ async assumeRole(params) {
    const out = await ambient.send(new AssumeRoleCommand(params));
    return { AccessKeyId: out.Credentials?.AccessKeyId, SecretAccessKey: out.Credentials?.SecretAccessKey, SessionToken: out.Credentials?.SessionToken };
  } }, deploymentRoleArn(process.env.ORG_FORGE_MANAGEMENT_ACCOUNT_ID || generated.managementAccountId));
  const credentials = { accessKeyId: mgmtEnv.AWS_ACCESS_KEY_ID, secretAccessKey: mgmtEnv.AWS_SECRET_ACCESS_KEY, sessionToken: mgmtEnv.AWS_SESSION_TOKEN };
  const sts = new STSClient({ credentials, region }); const orgs = new OrganizationsClient({ credentials, region });
  const sso = new SSOAdminClient({ credentials, region }); const cfn = new CloudFormationClient({ credentials, region });
  let lastInventory: InventorySnapshot;
  const loadNative = async () => {
    const result = await loadLiveInventory({ cfn, orgs, sts, organizationName: config.organizationName, homeRegion: region, mode: 'steady' });
    if (!result) throw new Error('native inventory missing: run bootstrap first');
    lastInventory = result; return result;
  };
  const initial = await loadNative();
  const previous = generatedFromInventory({ config, inventory: initial, identityCenter: generated.identityCenter });
  const identityWork = identityWorkFromInventory(config, initial);
  const dir = mkdtempSync(join(tmpdir(), 'org-forge-live-')); const path = join(dir, 'context.json');
  process.once('exit', () => rmSync(dir, { recursive: true, force: true }));
  const nativeCfn = {
    async describeStacks(params: { StackName: string }) { return { Stacks: (await cfn.send(new DescribeStacksCommand(params))).Stacks }; },
    async createChangeSet(params: Record<string, unknown>) { return cfn.send(new CreateChangeSetCommand(params as never)); },
    async executeChangeSet(params: Record<string, unknown>) { return cfn.send(new ExecuteChangeSetCommand(params as never)); },
    async waitFor(state: string, params: Record<string, unknown>) { return waitForCloudFormation(cfn, state, params); },
  };
  const envs = new Map<string, Promise<NodeJS.ProcessEnv>>();
  const memberEnv = (accountId: string, targetRegion = region) => {
    const key = `${accountId}/${targetRegion}`;
    if (!envs.has(key)) envs.set(key, (async () => {
      const creds = await assumeMemberCredentials({ async assumeRole(params) {
        const out = await sts.send(new AssumeRoleCommand(params));
        return { AccessKeyId: out.Credentials?.AccessKeyId, SecretAccessKey: out.Credentials?.SecretAccessKey, SessionToken: out.Credentials?.SessionToken };
      } }, `arn:aws:iam::${accountId}:role/OrganizationAccountAccessRole`);
      const env: NodeJS.ProcessEnv = { ...process.env, ...creds, AWS_REGION: targetRegion, AWS_DEFAULT_REGION: targetRegion };
      for (const key of Object.keys(env)) if (/^AWS_(PROFILE|DEFAULT_PROFILE|ROLE_ARN|WEB_IDENTITY_TOKEN_FILE|CONTAINER_.*)$/.test(key)) env[key] = undefined;
      return env;
    })());
    return envs.get(key)!;
  };
  const assumeAccount = async (accountId: string, targetRegion: string) => {
      const env = await memberEnv(accountId, targetRegion);
      const credentials = { accessKeyId: env.AWS_ACCESS_KEY_ID!, secretAccessKey: env.AWS_SECRET_ACCESS_KEY!, sessionToken: env.AWS_SESSION_TOKEN };
      const options = { region: targetRegion, credentials };
      return { cfn: new CloudFormationClient(options), codepipeline: new CodePipelineClient(options), events: new EventBridgeClient(options),
        codebuild: new CodeBuildClient(options), codecommit: new CodeCommitClient(options), kms: new KMSClient(options), ecr: new ECRClient(options), env };
  };
  const deployment = createDeploymentAdapter({ managementClient: cfn, managementAccountId: initial.manifest.installation.managementAccountId,
    homeRegion: region, installationId: initial.manifest.installation.installationId, run: runCommand, assumeAccount,
  });
  const readiness = createReadinessAdapter({ managementClient: cfn, assumeAccount });
  const listed = await listOrganizationPolicies(orgs); const { strategy, policyId: adoptedId } = resolveScpBaseline(listed, initial);
  const warning = tieredScpWarning(strategy, config.security.scpGuardrails); if (warning) console.warn(`warning: ${warning}`);
  if (strategy === 'adopt' && !adoptedId) throw new Error('adopt strategy has no policy ID: inspect organization policies');
  const app = new App({ outdir: join(dir, 'management'), context: { '@aws-cdk/core:versionReporting': false } });
  const policies = new OrgForgePoliciesStack(app, 'OrgForgePoliciesStack', { rootId: previous.rootId, baselineStrategy: strategy,
    baselinePolicyId: adoptedId, scpGuardrails: config.security.scpGuardrails, extraScps: config.security.extraScps });
  const billing = new OrgForgeBillingStack(app, 'OrgForgeBillingStack', { alertEmails: config.billing.alertEmails, thresholdsUsd: config.billing.monthlyThresholdsUsd });
  const assembly = app.synth();
  const final = await runPhase2({
    loadInventory: loadNative,
    async persistInventory(next) {
      const expected = templateFingerprint(lastInventory.stacks[ROOT_INVENTORY_STACK].template);
      await persistManifest({ async read() {
        const root = await createInventoryReader(cfn).readStack(ROOT_INVENTORY_STACK);
        if (!root) throw new Error('root native inventory vanished: recovery required'); return root;
      }, async deploy(template) { await deployTemplate(nativeCfn, { stackName: ROOT_INVENTORY_STACK, templateBody: JSON.stringify(template) }); } }, expected, next);
    },
    async deployInventoryStack(stack) { await deployTemplate(nativeCfn, stack); },
    deployment,
    preflight: (current) => runPreflight(current, {
      sts: { async getCallerIdentity() { return { Account: (await sts.send(new GetCallerIdentityCommand({}))).Account ?? '' }; } },
      orgs: { async describeOrganization() { const out = await orgs.send(new DescribeOrganizationCommand({}));
        return { FeatureSet: out.Organization?.FeatureSet ?? '', ManagementAccountId: out.Organization?.MasterAccountId ?? '' }; },
        async listRoots() { return { RootId: (await orgs.send(new ListRootsCommand({}))).Roots?.[0]?.Id ?? '' }; },
        async listDelegatedAdministrators() { return listSsoDelegatedAccounts(orgs); } },
      sso: { async listInstances() { return (await sso.send(new ListInstancesCommand({}))).Instances ?? []; } },
    }, { generated: previous, identityWork }),
    async discover() {
      const organization = await orgs.send(new DescribeOrganizationCommand({})); const roots = await orgs.send(new ListRootsCommand({}));
      const instances = identityWork === 'none' ? [] : (await sso.send(new ListInstancesCommand({}))).Instances ?? [];
      return { organizationId: organization.Organization?.Id ?? '', rootId: roots.Roots?.[0]?.Id ?? '',
        instances: instances.map((i) => ({ instanceArn: i.InstanceArn ?? '', identityStoreId: i.IdentityStoreId ?? '' })) };
    },
    async persist(context) {
      writeFileSync('config/organization.generated.ts', formatGeneratedConfig(context.generated));
      writeFileSync(path, JSON.stringify(context), { mode: 0o600 }); process.env.ORG_FORGE_LIVE_CONTEXT = path;
    },
    async imagesEc2(accountId) {
      const env = await memberEnv(accountId);
      return createSharingAdapter(new EC2Client({ region, credentials: { accessKeyId: env.AWS_ACCESS_KEY_ID!, secretAccessKey: env.AWS_SECRET_ACCESS_KEY!, sessionToken: env.AWS_SESSION_TOKEN } }),
        { imagesAccountId: accountId, installationTag: createHash('sha256').update(initial.manifest.installation.installationId).digest('hex').slice(0, 16) });
    },
    async verifyOrg(manifest) { const result = await verifyDeployment(readiness, manifest); console.log(JSON.stringify(result)); return result; },
    async describePolicy(policyId) { return JSON.parse((await orgs.send(new DescribePolicyCommand({ PolicyId: policyId }))).Policy?.Content ?? '{}'); },
    attachmentOps: { listTargets: (policyId) => listPolicyTargets(orgs, policyId),
      async attachPolicy(policyId, targetId) { await orgs.send(new AttachPolicyCommand({ PolicyId: policyId, TargetId: targetId })); } },
  }, { config, previous, extraManagementStacks: [policies, billing].map((s) => ({ stackName: s.stackName,
    templateBody: JSON.stringify(assembly.getStackArtifact(s.artifactId).template) })), adoptedPolicyId: strategy === 'adopt' ? adoptedId : undefined });
  console.log(`control-plane structure verified: ${Object.keys(final.accountIds.projects ?? {}).length} active projects; live acceptance unverified (see JSON unverified list)`);
}
main().catch((error) => { console.error(toCredentialError(error, profile ?? 'ambient', 'phase-2').message); process.exitCode = 1; });
