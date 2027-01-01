import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { App } from 'aws-cdk-lib';
import { CloudFormationClient, CreateChangeSetCommand, DescribeChangeSetCommand, DescribeStacksCommand, ExecuteChangeSetCommand } from '@aws-sdk/client-cloudformation';
import { CodePipelineClient } from '@aws-sdk/client-codepipeline';
import { EventBridgeClient } from '@aws-sdk/client-eventbridge';
import { CodeBuildClient } from '@aws-sdk/client-codebuild';
import { CodeCommitClient } from '@aws-sdk/client-codecommit';
import { KMSClient } from '@aws-sdk/client-kms';
import { ECRClient } from '@aws-sdk/client-ecr';
import { AttachPolicyCommand, DescribeOrganizationCommand, DescribePolicyCommand, OrganizationsClient } from '@aws-sdk/client-organizations';
import { DescribePermissionSetCommand, ListAccountAssignmentsCommand, ListInstancesCommand, ListPermissionSetsCommand, ListRegionsCommand, SSOAdminClient } from '@aws-sdk/client-sso-admin';
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { createCredentialProvider, normalizeCredentialChain, type CredentialChain, type AwsCredentialIdentityProvider } from '../lib/bootstrap/credentials.js';
import { platformToolkitSpec } from '../lib/bootstrap/platform-toolkit.js';
import { identityWorkFromInventory, readOrganizationRoot, runPreflight } from '../lib/bootstrap/preflight.js';
import { listSsoDelegatedAccounts } from '../lib/bootstrap/sso-delegation.js';
import { loadLiveInventory } from '../lib/inventory/live-reader.js';
import { persistManifest, templateFingerprint } from '../lib/inventory/manifest.js';
import { createInventoryReader } from '../lib/inventory/cfn-adapter.js';
import { ROOT_INVENTORY_STACK, parseInventoryManifest, type InventorySnapshot, type OwnedStackSnapshot } from '../lib/inventory/types.js';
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
import { loadOrganizationConfig } from '../lib/config/load-organization-config.js';
import { resolveProjectPipeline, discoverProjectPipelineLogs, createProjectPipelineReader } from '../lib/access/project-pipeline-logs.js';
import { collectPages } from '../lib/project-access/handler.cjs';
import { readProjectAccessOwners, type ListAccessGroups } from '../lib/project-access/ownership-reader.js';
import { prepareProjectAccessHandoff } from '../lib/project-access/reconcile-handoff.js';
import { assertApprovedReconcileRevision } from '../lib/pipeline/approved-reconcile.js';
import { DELEGATED_ACCESS_STACK, MGMT_OWNERSHIP_STACK, groupOutputKey, permissionSetOutputKey } from '../lib/access/permission-set-outputs.js';
import { identityCenterInstanceId, isInstancePermissionSetArn } from '../lib/access/identity-center-arns.js';
import { cloudFormationStackPartition, type CloudTrailOwnershipState } from '../lib/cloudtrail/ownership.js';

// Commercial Regions AWS enables for every account (pre-2019-03-20 launches).
// An opt-in trail home would silently exclude members that have not enabled it.
// https://docs.aws.amazon.com/accounts/latest/reference/manage-acct-regions.html
const defaultEnabledHomeRegions = new Set([
  'ap-northeast-1', 'ap-northeast-2', 'ap-northeast-3', 'ap-south-1', 'ap-southeast-1', 'ap-southeast-2',
  'ca-central-1', 'eu-central-1', 'eu-north-1', 'eu-west-1', 'eu-west-2', 'eu-west-3', 'sa-east-1',
  'us-east-1', 'us-east-2', 'us-west-1', 'us-west-2',
]);

export async function runPhase2Command(env: NodeJS.ProcessEnv, options: { profile?: string; approvedReconcile?: boolean; cloudTrailRevision?: string } = {}) {
  const { profile, approvedReconcile = false, cloudTrailRevision } = options;
  if (cloudTrailRevision !== undefined && cloudTrailRevision !== assertApprovedReconcileRevision(env)) {
    throw new Error('CloudTrail requires the checked approved source revision');
  }
  const input = await loadOrganizationConfig();
  const { default: generated } = await import('../config/organization.generated.js');
  const config = validateOrganizationConfig(input); const region = config.homeRegion;
  // In approved foundation-only builds the revision is for CloudTrail, not a request to publish access.
  const publishVerifiedContext = config.identity.enabled && (cloudTrailRevision === undefined || env.ORG_FORGE_ACCESS_HANDOFF !== undefined)
    ? prepareProjectAccessHandoff(env) : undefined;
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
  if (cloudTrailRevision !== undefined && config.audit.cloudTrail.enabled) {
    const verified = await loadNative();
    const { installation } = verified.manifest;
    const { managementAccountId, organizationId, homeRegion, installationId } = installation;
    const root = verified.stacks[ROOT_INVENTORY_STACK];
    const orgInfra = verified.accounts['foundation/org-infra'];
    const orgInfraAccountId = orgInfra?.accountId;
    const partition = cloudFormationStackPartition(root.stackId, { accountId: managementAccountId, region: homeRegion, stackName: ROOT_INVENTORY_STACK });
    if (!partition || homeRegion !== region || orgInfra?.stackName !== ROOT_INVENTORY_STACK || !orgInfraAccountId ||
        verified.accountStates?.[orgInfraAccountId] !== 'ACTIVE' || orgInfraAccountId === managementAccountId) {
      throw new Error('CloudTrail requires a verified management root and active native org-infra account');
    }
    if (partition !== 'aws' || !defaultEnabledHomeRegions.has(homeRegion)) {
      throw new Error('CloudTrail requires a default-enabled commercial AWS home Region for organization coverage');
    }
    const archiveCredentials = memberProvider(orgInfraAccountId, homeRegion);
    const archive = await assumeAccount(orgInfraAccountId, homeRegion);
    const caller = await new STSClient({ credentials: archiveCredentials, region: homeRegion }).send(new GetCallerIdentityCommand({}));
    if (caller.Account !== orgInfraAccountId || !caller.Arn?.startsWith(`arn:${partition}:sts::${orgInfraAccountId}:assumed-role/OrganizationAccountAccessRole/`)) {
      throw new Error('CloudTrail archive caller is not the confirmed org-infra deployment role');
    }
    let identityCenterRegion: string | undefined;
    if (config.identity.enabled) {
      try {
        identityCenterRegion = await verifyArchiveAdmin({ verified, partition, orgInfraAccountId, sso, archiveCfn: archive.cfn, credentials });
      } catch {
        // Do not log raw AWS/identity details or widen the exception when proof is unavailable.
        console.warn('CloudTrail archive: OrganizationAdmin binding unverified; deny-all human read policy required');
      }
    }

    const { createCloudTrailAwsAdapter } = await import('../lib/cloudtrail/aws-adapter.js');
    const { reconcileCloudTrail } = await import('../lib/cloudtrail/reconcile.js');
    await reconcileCloudTrail(config.audit.cloudTrail, createCloudTrailAwsAdapter({
      target: { partition, organizationId, managementAccountId, orgInfraAccountId, homeRegion, identityCenterRegion },
      revision: cloudTrailRevision,
      management: { cloudFormation: cfn, organizations: orgs, cloudTrail: { credentials }, iam: { credentials } },
      archive: { cloudFormation: archive.cfn, s3: { credentials: archiveCredentials } },
      ownership: {
        async readOwnership() {
          const { manifest, fingerprint } = await readRoot();
          return { state: manifest.cloudTrail, rootFingerprint: fingerprint };
        },
        async persistOwnership(expectedRootFingerprint, state: CloudTrailOwnershipState) {
          const assertExpected = async () => {
            const live = await readRoot();
            if (live.fingerprint !== expectedRootFingerprint) throw new Error('CloudTrail root template changed: concurrent update or stale inventory');
            return live;
          };
          const latest = await assertExpected();
          let appliedFingerprint = expectedRootFingerprint;
          await persistManifest({ read: async () => (await assertExpected()).snapshot, async deploy(template) {
            appliedFingerprint = templateFingerprint(template);
            await deployTemplate(nativeCfn, { stackName: ROOT_INVENTORY_STACK, templateBody: JSON.stringify(template),
              ownership: { installationId, accountId: managementAccountId, region: homeRegion, expectedStackId: root.stackId },
              beforeUpdate: async () => { await assertExpected(); } });
          } }, expectedRootFingerprint, { ...latest.manifest, cloudTrail: state });
          if ((await readRoot()).fingerprint !== appliedFingerprint) throw new Error('CloudTrail root checkpoint did not verify after persistence');
        },
      },
      report: (event) => console[event.level === 'info' ? 'log' : event.level](JSON.stringify(event)),
    }));

    async function readRoot() {
      const snapshot = await inventoryReader.readStack(ROOT_INVENTORY_STACK);
      const accountResource = snapshot?.template.Resources[orgInfra.logicalId];
      if (snapshot?.stackId !== root.stackId || snapshot.stackName !== ROOT_INVENTORY_STACK ||
          snapshot.tags['org-forge:installation'] !== installationId ||
          !['CREATE_COMPLETE', 'UPDATE_COMPLETE', 'IMPORT_COMPLETE'].includes(snapshot.status) ||
          accountResource?.Type !== 'AWS::Organizations::Account' || accountResource.Properties?.AccountName !== orgInfra.accountName ||
          accountResource.Properties?.Email !== orgInfra.email ||
          snapshot.outputs[orgInfra.outputKey] !== orgInfraAccountId || snapshot.physicalIds[orgInfra.logicalId] !== orgInfraAccountId) {
        throw new Error('CloudTrail root ownership or org-infra binding changed; operator recovery required');
      }
      const manifest = parseInventoryManifest(snapshot.template.Metadata?.OrgForgeInventory);
      const currentInfra = manifest.accounts['foundation/org-infra'];
      if (!isDeepStrictEqual(manifest.installation, installation) || !currentInfra ||
          !isDeepStrictEqual({ ...currentInfra, accountId: orgInfraAccountId }, orgInfra) ||
          currentInfra.accountId !== undefined && currentInfra.accountId !== orgInfraAccountId) {
        throw new Error('CloudTrail root installation identity changed; operator recovery required');
      }
      return { snapshot, manifest, fingerprint: templateFingerprint(snapshot.template) };
    }
  }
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

/** Bind the same exact native resource/output and live assignment evidence used by imports. */
async function verifyArchiveAdmin(input: { verified: InventorySnapshot; partition: string; orgInfraAccountId: string;
  sso: SSOAdminClient; archiveCfn: CloudFormationClient; credentials: AwsCredentialIdentityProvider }): Promise<string> {
  const { verified, partition, orgInfraAccountId, sso, archiveCfn, credentials } = input;
  const { managementAccountId, homeRegion, installationId } = verified.manifest.installation;
  const fail = () => { throw new Error('unverified archive administrator binding'); };
  const ownedStack = (stack: OwnedStackSnapshot | null | undefined, stackName: string, accountId: string) => {
    if (!stack || stack.stackName !== stackName || stack.tags['org-forge:installation'] !== installationId ||
        !['CREATE_COMPLETE', 'UPDATE_COMPLETE', 'IMPORT_COMPLETE'].includes(stack.status) ||
        cloudFormationStackPartition(stack.stackId, { accountId, region: homeRegion, stackName }) !== partition) return fail();
    return stack;
  };
  if (verified.manifest.stacks[MGMT_OWNERSHIP_STACK]?.state !== 'owned' ||
      !verified.manifest.targets?.some((t) => t.stackName === DELEGATED_ACCESS_STACK && t.accountId === orgInfraAccountId &&
        t.region === homeRegion && t.action === 'deploy' && verified.manifest.targetStates?.[t.key]?.state === 'owned')) return fail();
  const owner = ownedStack(verified.stacks[MGMT_OWNERSHIP_STACK], MGMT_OWNERSHIP_STACK, managementAccountId);
  const groups = ownedStack(await createInventoryReader(archiveCfn).readStack(DELEGATED_ACCESS_STACK), DELEGATED_ACCESS_STACK, orgInfraAccountId);

  const request = () => ({ abortSignal: AbortSignal.timeout(30_000) });
  const pageOf = <T>(items: T[] | undefined, next?: string) => {
    if (!Array.isArray(items)) return fail();
    return { items, next };
  };
  const instances = await collectPages(async (NextToken) => {
    const page = await sso.send(new ListInstancesCommand({ NextToken }), request());
    return pageOf(page.Instances, page.NextToken);
  });
  const [{ InstanceArn, IdentityStoreId, OwnerAccountId, Status } = {}] = instances;
  const instanceId = InstanceArn && identityCenterInstanceId(InstanceArn);
  if (instances.length !== 1 || !instanceId || !InstanceArn || !IdentityStoreId || OwnerAccountId !== managementAccountId || Status !== 'ACTIVE') return fail();
  const regions = await collectPages(async (NextToken) => {
    const page = await sso.send(new ListRegionsCommand({ InstanceArn, NextToken }), request());
    return pageOf(page.Regions, page.NextToken);
  });
  const primary = regions.filter((r) => r.IsPrimaryRegion === true);
  if (regions.some((r) => typeof r.IsPrimaryRegion !== 'boolean') || primary.length !== 1 ||
      primary[0].RegionName !== homeRegion || primary[0].Status !== 'ACTIVE') return fail();

  function nativeOutput(stack: OwnedStackSnapshot, type: string, match: Record<string, string>, key: string, attr: string) {
    const resources = Object.entries(stack.template.Resources).filter(([, resource]) => resource.Type === type &&
      Object.entries(match).every(([k, v]) => resource.Properties?.[k] === v));
    const [id] = resources[0] ?? [];
    if (resources.length !== 1 || !stack.physicalIds[id] ||
        !isDeepStrictEqual(stack.template.Outputs?.[key], { Value: { 'Fn::GetAtt': [id, attr] } }) || !stack.outputs[key]) return fail();
    return stack.outputs[key];
  }
  const PermissionSetArn = nativeOutput(owner, 'AWS::SSO::PermissionSet', { Name: 'OrganizationAdmin', InstanceArn },
    permissionSetOutputKey('OrganizationAdmin'), 'PermissionSetArn');
  const GroupId = nativeOutput(groups, 'AWS::IdentityStore::Group', { DisplayName: 'OrgAdmins', IdentityStoreId }, groupOutputKey('OrgAdmins'), 'GroupId');
  if (!isInstancePermissionSetArn(PermissionSetArn, instanceId) || !/^[a-f0-9-]{36,47}$/.test(GroupId)) return fail();
  const { IdentitystoreClient, DescribeGroupCommand } = await import('@aws-sdk/client-identitystore');
  const store = new IdentitystoreClient({ region: homeRegion, credentials });
  const [{ PermissionSet }, group] = await Promise.all([
    sso.send(new DescribePermissionSetCommand({ InstanceArn, PermissionSetArn }), request()),
    store.send(new DescribeGroupCommand({ IdentityStoreId, GroupId }), request()),
  ]);
  if (PermissionSet?.Name !== 'OrganizationAdmin' || PermissionSet.PermissionSetArn !== PermissionSetArn ||
      group.DisplayName !== 'OrgAdmins' || group.GroupId !== GroupId || group.IdentityStoreId !== IdentityStoreId) return fail();
  const assignments = await collectPages(async (NextToken) => {
    const page = await sso.send(new ListAccountAssignmentsCommand({ InstanceArn, PermissionSetArn, AccountId: orgInfraAccountId, NextToken }), request());
    return pageOf(page.AccountAssignments, page.NextToken);
  });
  // The bucket role exception cannot distinguish multiple principals assigned to this permission set.
  const [assignment] = assignments;
  if (assignments.length !== 1 || assignment.AccountId !== orgInfraAccountId || assignment.PermissionSetArn !== PermissionSetArn ||
      assignment.PrincipalType !== 'GROUP' || assignment.PrincipalId !== GroupId) return fail();
  return homeRegion;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const index = args.indexOf('--profile');
  const profile = index >= 0 ? args[index + 1] : undefined;
  runPhase2Command(process.env, { profile }).catch((error) => { console.error(toCredentialError(error, profile ?? 'ambient', 'phase-2').message); process.exitCode = 1; });
}
