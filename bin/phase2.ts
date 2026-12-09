import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { App } from 'aws-cdk-lib';
import { CloudFormationClient, CreateChangeSetCommand, DescribeChangeSetCommand, DescribeStacksCommand, ExecuteChangeSetCommand } from '@aws-sdk/client-cloudformation';
import { CodePipelineClient } from '@aws-sdk/client-codepipeline';
import { EventBridgeClient } from '@aws-sdk/client-eventbridge';
import { CodeBuildClient } from '@aws-sdk/client-codebuild';
import { CodeCommitClient } from '@aws-sdk/client-codecommit';
import { KMSClient } from '@aws-sdk/client-kms';
import { ECRClient } from '@aws-sdk/client-ecr';
import { AttachPolicyCommand, DescribeOrganizationCommand, DescribePolicyCommand, OrganizationsClient } from '@aws-sdk/client-organizations';
import { ListInstancesCommand, ListPermissionSetsCommand, SSOAdminClient } from '@aws-sdk/client-sso-admin';
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { createCredentialProvider, normalizeCredentialChain, type CredentialChain, type AwsCredentialIdentityProvider } from '../lib/bootstrap/credentials.js';
import { platformToolkitSpec } from '../lib/bootstrap/platform-toolkit.js';
import { identityWorkFromInventory, readOrganizationRoot, runPreflight } from '../lib/bootstrap/preflight.js';
import { listSsoDelegatedAccounts } from '../lib/bootstrap/sso-delegation.js';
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
import { deploymentRoleArn } from '../lib/pipeline/deploy-auth.js';
import { OUR_BASELINE_POLICY_NAME, resolveScpBaseline, listOrganizationPolicies } from '../lib/policies/scp-baseline.js';
import { OrgForgePoliciesStack } from '../lib/management/org-forge-policies-stack.js';
import { guardScpChanges, hasOptionalScps, hasReservedScpName, reconcileScps } from '../lib/policies/apply.js';
import { readScpEvidence } from '../lib/policies/evidence.js';
import { createScpOrgReaders } from '../lib/policies/organizations-reader.js';
import { createScpStack, verifyScpCreateReview } from '../lib/policies/native-scp-create.js';
import { OrgForgeBillingStack } from '../lib/management/org-forge-billing-stack.js';
import { runPhase2 } from '../lib/pipeline/phase2.js';
import { formatGeneratedConfig } from '../lib/config/generate.js';
import { validateOrganizationConfig } from '../lib/config/schema.js';
import { resolveProjectPipeline, discoverProjectPipelineLogs, createProjectPipelineReader } from '../lib/access/project-pipeline-logs.js';
import { collectPages } from '../lib/project-access/handler.cjs';
import { readProjectAccessOwners, type ListAccessGroups } from '../lib/project-access/ownership-reader.js';
import { prepareProjectAccessHandoff } from '../lib/project-access/reconcile-handoff.js';

export async function runPhase2Command(env: NodeJS.ProcessEnv, options: { profile?: string; approvedReconcile?: boolean } = {}) {
  const { profile, approvedReconcile = false } = options;
  const { default: input } = await import('../config/organization.config.js');
  const { default: generated } = await import('../config/organization.generated.js');
  const config = validateOrganizationConfig(input); const region = config.homeRegion;
  const publishVerifiedContext = config.identity.enabled ? prepareProjectAccessHandoff(env) : undefined;
  const chain: CredentialChain = normalizeCredentialChain({ base: profile ? { kind: 'profile', profile } : { kind: 'container' }, roles: [
    { roleArn: deploymentRoleArn(env.ORG_FORGE_MANAGEMENT_ACCOUNT_ID || generated.managementAccountId), region, sessionName: 'org-forge-management' },
  ] });
  const credentials = createCredentialProvider(chain);
  const sts = new STSClient({ credentials, region }); const orgs = new OrganizationsClient({ credentials, region });
  const sso = new SSOAdminClient({ credentials, region }); const cfn = new CloudFormationClient({ credentials, region });
  const listInstances = () => collectPages(async (NextToken) => {
    const page = await sso.send(new ListInstancesCommand({ NextToken }));
    return { items: page.Instances ?? [], next: page.NextToken };
  });
  let lastInventory: InventorySnapshot;
  const inventoryReader = createInventoryReader(cfn, async (intent, stackId) => { await verifyScpCreateReview(cfn, intent, stackId); });
  const loadNative = async () => {
    const result = await loadLiveInventory({ cfn, orgs, sts, organizationName: config.organizationName, homeRegion: region, mode: 'steady', inventoryReader });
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
    async describeChangeSet(params: ConstructorParameters<typeof DescribeChangeSetCommand>[0]) { return cfn.send(new DescribeChangeSetCommand(params)); },
    async waitFor(state: string, params: Record<string, unknown>) { return waitForCloudFormation(cfn, state, params); },
  };
  const providers = new Map<string, AwsCredentialIdentityProvider>();
  const memberProvider = (accountId: string, targetRegion: string) => {
    const key = `${accountId}/${targetRegion}`;
    if (!providers.has(key)) providers.set(key, createCredentialProvider({ ...chain, roles: [...chain.roles,
      { roleArn: `arn:aws:iam::${accountId}:role/OrganizationAccountAccessRole`, region: targetRegion, sessionName: 'org-forge-foundation' }] }));
    return providers.get(key)!;
  };
  const assumeAccount = async (accountId: string, targetRegion: string) => {
      const credentials = memberProvider(accountId, targetRegion);
      const options = { region: targetRegion, credentials };
      return { cfn: new CloudFormationClient(options), codepipeline: new CodePipelineClient(options), events: new EventBridgeClient(options),
        codebuild: new CodeBuildClient(options), codecommit: new CodeCommitClient(options), kms: new KMSClient(options), ecr: new ECRClient(options) };
  };
  const deployment = createDeploymentAdapter({ managementClient: cfn, managementAccountId: initial.manifest.installation.managementAccountId,
    homeRegion: region, installationId: initial.manifest.installation.installationId, assumeAccount,
    toolkitSpec: (target) => platformToolkitSpec({ target, installationId: initial.manifest.installation.installationId, orgInfraAccountId: previous.accountIds.orgInfra }),
  });
  const readiness = createReadinessAdapter({ managementClient: cfn, assumeAccount });
  const listed = await listOrganizationPolicies(orgs); const { strategy, policyId: adoptedId } = resolveScpBaseline(listed, initial);
  const baselinePolicyId = strategy === 'adopt' ? adoptedId : listed.find((p) => p.Name === OUR_BASELINE_POLICY_NAME)?.Id;
  if (strategy === 'adopt' && !adoptedId) throw new Error('adopt strategy has no policy ID: inspect organization policies');
  const app = new App({ outdir: join(dir, 'management'), context: { '@aws-cdk/core:versionReporting': false } });
  const policies = new OrgForgePoliciesStack(app, 'OrgForgePoliciesStack', { rootId: previous.rootId, baselineStrategy: strategy,
    baselinePolicyId: adoptedId });
  const billing = new OrgForgeBillingStack(app, 'OrgForgeBillingStack', { alertEmails: config.billing.alertEmails, thresholdsUsd: config.billing.monthlyThresholdsUsd });
  const assembly = app.synth();
  const final = await runPhase2({
    async projectPipelineLogs(current, context) {
      const scopes = [];
      for (const project of current.projects) for (const registration of project.pipelineDiagnostics?.pipelines ?? []) {
        const location = resolveProjectPipeline(current, context.inventory, project.key, registration.name);
        const account = await assumeAccount(location.accountId, location.region);
        scopes.push(await discoverProjectPipelineLogs(location, createProjectPipelineReader(account)));
      }
      return scopes;
    },
    loadInventory: loadNative,
    async prepareScps(current, baseline, inventory) {
      if (!hasOptionalScps(current, inventory) && !hasReservedScpName(listed)) return inventory;
      return reconcileScps({ config: current, baseline, baselinePolicyId }, {
        readEvidence: () => readScpEvidence(current, { ...createScpOrgReaders(orgs), readInventory: loadNative, readStack: inventoryReader.readStack }),
        readRoot: () => inventoryReader.readStack(ROOT_INVENTORY_STACK),
        persistInventory: persistNativeInventory,
        async deploy(change, evidence, beforeExecute) {
          const live = evidence.inventory.stacks[change.stackName];
          const installation = evidence.inventory.manifest.installation;
          const { installationId, managementAccountId, homeRegion } = installation;
          if (change.stackId === null) {
            await createScpStack(cfn, { name: change.stackName, template: change.template, installation }, beforeExecute, nativeCfn.waitFor);
            return;
          }
          if (!live) throw new Error('missing native SCP UPDATE stack');
          await deployTemplate(nativeCfn, { stackName: change.stackName, templateBody: JSON.stringify(change.template),
            ownership: { installationId, accountId: managementAccountId, region: homeRegion, expectedStackId: change.stackId },
            guardUpdate: guardScpChanges(live.template, change.template, live.physicalIds), beforeUpdate: beforeExecute });
        },
        report: (message) => console.log(message),
      }, approvedReconcile);
    },
    persistInventory: persistNativeInventory,
    async deployInventoryStack(stack) { await deployTemplate(nativeCfn, stack); },
    deployment,
    preflight: (current) => runPreflight(current, {
      sts: { async getCallerIdentity() { return { Account: (await sts.send(new GetCallerIdentityCommand({}))).Account ?? '' }; } },
      orgs: { async describeOrganization() { const out = await orgs.send(new DescribeOrganizationCommand({}));
        return { FeatureSet: out.Organization?.FeatureSet ?? '', ManagementAccountId: out.Organization?.MasterAccountId ?? '' }; },
        async listRoots() { return readOrganizationRoot(orgs); },
        async listDelegatedAdministrators() { return listSsoDelegatedAccounts(orgs); } },
      sso: { listInstances },
    }, { generated: previous, identityWork }),
    async discover() {
      const organization = await orgs.send(new DescribeOrganizationCommand({})); const roots = await readOrganizationRoot(orgs);
      const instances = identityWork === 'none' ? [] : await listInstances();
      return { organizationId: organization.Organization?.Id ?? '', rootId: roots.RootId,
        instances: instances.map((i) => ({ instanceArn: i.InstanceArn ?? '', identityStoreId: i.IdentityStoreId ?? '' })) };
    },
    async readProjectAccessOwners(binding) {
      // Load only when enrollment is considered; other phase2 modes do not use Identity Store.
      const { IdentitystoreClient, ListGroupsCommand } = createRequire(import.meta.url)('@aws-sdk/client-identitystore') as {
        IdentitystoreClient: new (options: { region: string; credentials: AwsCredentialIdentityProvider }) => {
          send(command: object, options: { abortSignal: AbortSignal }): ReturnType<ListAccessGroups>;
        };
        ListGroupsCommand: new (input: Parameters<ListAccessGroups>[0]) => object;
      };
      const store = new IdentitystoreClient({ region, credentials });
      // Only the list operation moves to the registered org-infra delegate. The
      // installed management role can already describe sets and read tags/groups.
      const delegate = publishVerifiedContext ? new SSOAdminClient({ region, credentials: createCredentialProvider({ ...chain, roles: [] }) }) : undefined;
      return readProjectAccessOwners(binding, { admin: sso, listPermissionSets: delegate &&
        ((input, options) => delegate.send(new ListPermissionSetsCommand(input), options)),
        listGroups: (input) => store.send(new ListGroupsCommand(input), { abortSignal: AbortSignal.timeout(30_000) }) });
    },
    async persist(context) {
      writeFileSync('config/organization.generated.ts', formatGeneratedConfig(context.generated));
      writeFileSync(path, JSON.stringify(context), { mode: 0o600 }); process.env.ORG_FORGE_LIVE_CONTEXT = path;
    },
    publishVerifiedContext,
    async verifyOrg(manifest) { const result = await verifyDeployment(readiness, manifest); console.log(JSON.stringify(result)); return result; },
    async describePolicy(policyId) { return JSON.parse((await orgs.send(new DescribePolicyCommand({ PolicyId: policyId }))).Policy?.Content ?? '{}'); },
    attachmentOps: { listTargets: (policyId) => listPolicyTargets(orgs, policyId),
      async attachPolicy(policyId, targetId) { await orgs.send(new AttachPolicyCommand({ PolicyId: policyId, TargetId: targetId })); } },
  }, { config, previous, extraManagementStacks: [policies, billing].map((s) => ({ stackName: s.stackName,
    templateBody: JSON.stringify(assembly.getStackArtifact(s.artifactId).template) })), adoptedPolicyId: strategy === 'adopt' ? adoptedId : undefined });
  console.log(`control-plane structure verified: ${Object.keys(final.accountIds.projects ?? {}).length} active projects; live acceptance unverified (see JSON unverified list)`);
  async function persistNativeInventory(next: Parameters<typeof persistManifest>[2]) {
    const expected = templateFingerprint(lastInventory.stacks[ROOT_INVENTORY_STACK].template);
    await persistManifest({ async read() {
      const root = await createInventoryReader(cfn).readStack(ROOT_INVENTORY_STACK);
      if (!root) throw new Error('root native inventory vanished: recovery required'); return root;
    }, async deploy(template) { await deployTemplate(nativeCfn, { stackName: ROOT_INVENTORY_STACK, templateBody: JSON.stringify(template),
      ownership: { installationId: initial.manifest.installation.installationId, accountId: initial.manifest.installation.managementAccountId,
        region, expectedStackId: lastInventory.stacks[ROOT_INVENTORY_STACK].stackId } }); } }, expected, next);
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const index = args.indexOf('--profile');
  const profile = index >= 0 ? args[index + 1] : undefined;
  runPhase2Command(process.env, { profile }).catch((error) => { console.error(toCredentialError(error, profile ?? 'ambient', 'phase-2').message); process.exitCode = 1; });
}
