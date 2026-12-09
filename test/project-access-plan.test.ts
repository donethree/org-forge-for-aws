import { expect, test, vi } from 'vitest';
import example from './fixtures/config.js';
import { nativeContext } from './fixtures/native-context.js';
import type { GeneratedConfig } from '../lib/config/generate.js';
import { validateOrganizationConfig } from '../lib/config/schema.js';
import * as projectAccess from '../lib/project-access/plan.js';
import { runPhase2, type Phase2Deps } from '../lib/pipeline/phase2.js';
import { desiredMemberTargets } from '../lib/pipeline/deployment-manifest.js';
import { projectStackName } from '../lib/config/names.js';
import { managementPermissionStatements } from '../lib/bootstrap/deployment-permissions.js';

vi.mock('../lib/pipeline/phase2-templates.js', () => ({
  ownershipTemplate() { throw new Error('reached topology preparation'); },
  defaultSynthStacks() { throw new Error('unexpected synth'); },
}));

const generated: GeneratedConfig = {
  managementAccountId: '111111111111', organizationId: 'o-example', rootId: 'r-example', homeRegion: 'us-west-2',
  ouIds: { infrastructure: 'ou-example-i', applications: 'ou-example-a' },
  accountIds: { orgInfra: '222222222222', source: '333333333333', dns: '444444444444', projects: { example: {
    beta: '555555555555', prod: '666666666666', prod1: '777777777777', 'prod-2': '888888888888',
  } } },
  identityCenter: { instanceArn: 'arn:aws:sso:::instance/ssoins-1234567890abcdef', identityStoreId: 'd-1234567890' },
};
const revision = 'c'.repeat(40);
const eligibleProjectKeys = new Set(['example']);
const project = { ...example.projects[0], environments: { ...example.projects[0].environments, sandbox: [
  { name: 'prod1', enabled: true, accountName: 'example-prod1', email: 'prod1@example.com' },
  { name: 'prod-2', enabled: true, accountName: 'example-prod2', email: 'prod2@example.com' },
] } };

test('a project declared as 0.1 never enters the access plan, even with a matching eligibility key', () => {
  const config = { ...validateOrganizationConfig({ ...example, projects: [project] }) };
  config.projects[0] = { ...config.projects[0], templateVersion: '0.1' } as typeof config.projects[number];
  expect(projectAccess.buildProjectAccessPlan({ config, generated, revision, eligibleProjectKeys })).toBeNull();
});

test('prod prefix has no nonprod assignment and the repo grants are distinct', () => {
  const plan = projectAccess.buildProjectAccessPlan({ config: validateOrganizationConfig({ ...example, projects: [project] }), generated, revision, eligibleProjectKeys })!;
  expect(projectAccess.projectGrants(plan).map(({ group, permissionSet, accountId }) => [group, permissionSet, accountId])).toEqual([
    ['example-Dev', 'orgforge-example-git', '333333333333'],
    ['example-ReleaseMaintainers', 'orgforge-example-merge', '333333333333'],
    ['example-Dev', 'OrgForgeNonProdDebug', '555555555555'],
    ['example-NonProdAdmins', 'OrgForgeNonProdAdmin', '555555555555'],
    ['example-ProdDebug', 'OrgForgeProdDebug', '666666666666'],
    ['example-ProdAdmins', 'OrgForgeProdAdmin', '666666666666'],
    ['example-ProdDebug', 'OrgForgeProdDebug', '888888888888'],
    ['example-ProdAdmins', 'OrgForgeProdAdmin', '888888888888'],
    ['example-ProdDebug', 'OrgForgeProdDebug', '777777777777'],
    ['example-ProdAdmins', 'OrgForgeProdAdmin', '777777777777'],
  ]);
  expect(plan.projects[0].repository).toEqual({ arn: 'arn:aws:codecommit:us-west-2:333333333333:example', deliveryBranch: 'main' });
});

test.each(['222222222222', '555555555555', '999999999999'])('rejects reserved, duplicate or unplanned account binding %s', (id) => {
  const snapshot = structuredClone(generated);
  snapshot.accountIds.projects!.example.prod = id;
  const config = validateOrganizationConfig({ ...example, projects: [project], importedAccounts: [{ key: 'standalone', accountId: '999999999999', ouName: 'Legacy' }] });
  expect(() => projectAccess.buildProjectAccessPlan({ config, generated: snapshot, revision, eligibleProjectKeys })).toThrow(/account binding/i);
});

test('legacy aliases resolve without renaming the project and unsupported new keys cannot enroll', () => {
  const snapshot = structuredClone(generated);
  snapshot.accountIds.projects = { 'legacy-key': snapshot.accountIds.projects!.example };
  const config = validateOrganizationConfig({ ...example, projects: [{ ...project, key: 'legacy-key', accessAlias: 'first' }] });
  expect(() => projectAccess.verifyProjectEnrollment(config, new Set())).toThrow(/new project/);
  projectAccess.verifyProjectEnrollment(config, new Set(['legacy-key']));
  expect(projectAccess.buildProjectAccessPlan({ config, generated: snapshot, revision, eligibleProjectKeys: new Set() })).toBeNull();
});

test('unbound, disabled and absent targets cannot be introduced by stale coordinates', () => {
  const snapshot = structuredClone(generated);
  const empty = validateOrganizationConfig({ ...example, projects: [{ key: 'example', templateVersion: '1.0', repository: false, environments: {}, scps: [] }] });
  expect(projectAccess.projectGrants(projectAccess.buildProjectAccessPlan({ config: empty, generated: snapshot, revision, eligibleProjectKeys })!)).toEqual([]);
  delete snapshot.accountIds.projects!.example.prod1;
  expect(() => projectAccess.buildProjectAccessPlan({ config: validateOrganizationConfig({ ...example, projects: [project] }), generated: snapshot, revision, eligibleProjectKeys })).toThrow(/missing.*prod1/);
  const disabled = validateOrganizationConfig({ ...example, identity: { ...example.identity, enabled: false } });
  expect(projectAccess.buildProjectAccessPlan({ config: disabled, generated: snapshot, revision, eligibleProjectKeys })).toBeNull();
});

test('rejects a delivery branch in the feature write namespace', () => {
  const config = validateOrganizationConfig({ ...example, projects: [{ ...project, delivery: { enabled: true, branch: 'feature/release' } }] });
  expect(() => projectAccess.buildProjectAccessPlan({ config, generated, revision, eligibleProjectKeys })).toThrow(/delivery branch/);
});

const installationId = 'org-forge:111111111111:o-example';
type Owners = { groups: { name: string; description?: string }[]; sets: { name: string; owner?: string }[] };

function preflightFixture(owners: Owners | Error = { groups: [], sets: [] }, { key = 'ledger', alias = 'billing', owned = false, templateVersion = '1.0' } = {}) {
  const f = nativeContext(true);
  const config = validateOrganizationConfig({ ...f.config, projects: [{ key, templateVersion, accessAlias: alias, repository: 'payments', environments: {}, scps: [] }] });
  const inventory = f.context.inventory;
  const targets = desiredMemberTargets({ config: f.config, generated: f.context.generated }).slice(0, 2);
  inventory.manifest.targets = targets;
  inventory.manifest.targetStates = Object.fromEntries(targets.map(({ key }) => [key, { state: 'owned' }]));
  const ownedStack = (name: string, accountId: string) => ({ stackName: name, status: 'CREATE_COMPLETE',
    stackId: `arn:aws:cloudformation:us-west-2:${accountId}:stack/${name}/id`, template: { Resources: {} },
    tags: { 'org-forge:installation': installationId }, outputs: {}, physicalIds: {} });
  if (owned) {
    const name = projectStackName(key);
    inventory.manifest.stacks[name] = { state: 'owned', accountKeys: [] };
    inventory.stacks[name] = ownedStack(name, '111111111111');
  }
  const write = vi.fn(async () => { throw new Error('unexpected native write'); });
  const read = vi.fn(async () => { if (owners instanceof Error) throw owners; return owners; });
  const deps = {
    async loadInventory() { return inventory; },
    async preflight() { return { ok: true, failures: [], warnings: [] }; },
    async discover() { return { organizationId: 'o-example', rootId: 'r-example', instances: [f.context.generated.identityCenter] }; },
    readProjectAccessOwners: read,
    persist: write, persistInventory: write, deployInventoryStack: write, verifyOrg: write,
    deployment: { async readTarget(t) { return ownedStack(t.stackName, t.accountId); }, deployTarget: write, deleteTarget: write,
      waitDeleted: write, async runningExecutions() { return []; } },
  } satisfies Phase2Deps & { readProjectAccessOwners: typeof read };
  const run = () => runPhase2(deps, { config, extraManagementStacks: [] });
  return { run, write, read, deps, config };
}

test('phase2 rejects a new legacy-shaped project key before reading aliases or writing topology', async () => {
  const f = preflightFixture(undefined, { key: 'legacy-key' });
  await expect(f.run()).rejects.toThrow(/new project 'legacy-key'/);
  expect(f.read).not.toHaveBeenCalled();
  expect(f.write).not.toHaveBeenCalled();
});

test.each<Owners>([
  { groups: [{ name: 'billing-Dev', description: `${installationId}/project/retired/billing/billing-Dev` }], sets: [] },
  { groups: [], sets: [{ name: 'orgforge-billing-merge', owner: `${installationId}/project/retired/billing/orgforge-billing-merge` }] },
])('phase2 rejects an alias reserved by a surviving group or permission set', async (owners) => {
  const f = preflightFixture(owners);
  await expect(f.run()).rejects.toThrow(/alias billing is reserved by retired/);
  expect(f.write).not.toHaveBeenCalled();
});

test('phase2 refuses to change the alias of an existing project', async () => {
  const f = preflightFixture({ groups: [{ name: 'old-Dev', description: `${installationId}/project/ledger/old/old-Dev` }], sets: [] }, { owned: true });
  const inventory = await f.deps.loadInventory();
  inventory.manifest.stacks[projectStackName('ledger')].templateVersion = '1.0';
  await expect(f.run()).rejects.toThrow(/alias changed for ledger/);
  expect(f.write).not.toHaveBeenCalled();
});

test('phase2 rejects an unowned group in the requested alias namespace', async () => {
  const f = preflightFixture({ groups: [{ name: 'billing-Dev' }], sets: [] });
  await expect(f.run()).rejects.toThrow(/group ownership mismatch: billing-Dev/);
  expect(f.write).not.toHaveBeenCalled();
});

test('phase2 does not treat unreadable ownership or stale discovery as an available alias', async () => {
  const denied = preflightFixture(new Error('AccessDeniedException'));
  await expect(denied.run()).rejects.toThrow(/could not verify project access alias ownership/);
  const stale = preflightFixture();
  await expect(runPhase2({ ...stale.deps, async discover() { return { organizationId: 'o-example', rootId: 'r-example', instances: [] }; } },
    { config: stale.config, previous: generated, extraManagementStacks: [] })).rejects.toThrow(/one live Identity Center instance/);
  expect(stale.read).not.toHaveBeenCalled();
  expect(denied.write).not.toHaveBeenCalled();
  expect(stale.write).not.toHaveBeenCalled();
});

test('a native repo-only legacy project reaches topology preparation without reading access owners', async () => {
  const f = preflightFixture(undefined, { key: 'legacy-key', owned: true, templateVersion: '0.1' });
  await expect(f.run()).rejects.toThrow('reached topology preparation');
  expect(f.read).not.toHaveBeenCalled();
  expect(f.write).not.toHaveBeenCalled();
});

test('legacy config compatibility cannot create a fresh project with broad developer access', async () => {
  const f = preflightFixture(undefined, { templateVersion: '0.1' });
  await expect(f.run()).rejects.toThrow(/new project 'ledger' requires template version '1\.0'/);
  expect(f.read).not.toHaveBeenCalled();
  expect(f.write).not.toHaveBeenCalled();
});

test('only new native ownership enrolls; configured legacy repo-only and account projects are excluded', () => {
  const { config: base, context } = nativeContext(true);
  const { inventory } = context;
  const snapshot = inventory.stacks.OrgForgeProjectPaymentsStack;
  for (const [key, registration] of [['scratchrepo', {}], ['manuals', { templateVersion: '1.0' }]] as const) {
    const name = projectStackName(key);
    inventory.manifest.stacks[name] = { state: 'owned', accountKeys: [], ...registration };
    inventory.stacks[name] = { ...snapshot, stackName: name, stackId: `arn:aws:cloudformation:us-west-2:111111111111:stack/${name}/id` };
  }
  const config = validateOrganizationConfig({ ...base, projects: [
    ...base.projects, { key: 'scratchrepo', templateVersion: '1.0', repository: 'scratchrepo', environments: {}, scps: [] },
    { key: 'manuals', templateVersion: '1.0', repository: 'manuals', environments: {}, scps: [] },
  ] });
  const eligibleProjectKeys = projectAccess.selectNewProjectAccessKeys(inventory, config.projects.map(({ key }) => key));
  expect([...eligibleProjectKeys]).toEqual(['manuals']);
  expect(projectAccess.buildProjectAccessPlan({ config, generated: context.generated, revision, eligibleProjectKeys })?.projects.map((p) => p.key))
    .toEqual(['manuals']);
});

test('alias inventory grants permission-set discovery at the instance, not wildcard or account scope', () => {
  const policy = managementPermissionStatements({ partition: 'aws', accountId: '111111111111', region: 'us-west-2' });
  const list = policy.filter((statement) => statement.actions.includes('sso:ListPermissionSets'));
  expect(list.map((statement) => statement.resources)).toEqual([['arn:aws:sso:::instance/*']]);
});
