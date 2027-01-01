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
  accountIds: { orgInfra: '222222222222', dns: '444444444444', projects: { example: {
    beta: '555555555555', prod: '666666666666', prod1: '777777777777', 'prod-special': '888888888888',
  } } },
  identityCenter: { instanceArn: 'arn:aws:sso:::instance/ssoins-1234567890abcdef', identityStoreId: 'd-1234567890' },
};
const revision = 'c'.repeat(40);

test('a pre-marker project enrolls through its verified native account owner, not the current name generator', () => {
  const { config, context } = nativeContext(true);
  const { inventory } = context;
  const name = 'HistoricalPaymentsAccounts';
  const old = 'OrgForgeProjectPaymentsStack';
  inventory.manifest.stacks[name] = inventory.manifest.stacks[old];
  delete inventory.manifest.stacks[old];
  inventory.stacks[name] = { ...inventory.stacks[old], stackName: name,
    stackId: `arn:aws:cloudformation:us-west-2:111111111111:stack/${name}/fixture` };
  delete inventory.stacks[old];
  inventory.accounts['project/payments/beta'].stackName = name;
  inventory.manifest.accounts['project/payments/beta'].stackName = name;
  config.projects[0].templateVersion = '1.0';
  const eligibleProjectKeys = projectAccess.selectNewProjectAccessKeys(inventory, ['payments']);
  expect([...eligibleProjectKeys]).toEqual(['payments']);
  expect(projectAccess.buildProjectAccessPlan({ config, generated: context.generated, revision, eligibleProjectKeys })?.projects)
    .toEqual([{ key: 'payments', alias: 'payments', environments: [{ key: 'beta', accountId: '666666666666' }] }]);
  const beta = inventory.accounts['project/payments/beta'];
  inventory.accounts['project/payments/prod'] = { ...beta, key: 'project/payments/prod', envKey: 'prod', stackName: 'OtherOwner' };
  expect(() => projectAccess.selectNewProjectAccessKeys(inventory, ['payments'])).toThrow(/ambiguous native project stack ownership/);
  delete inventory.accounts['project/payments/prod'];
  inventory.stacks[name].status = 'UPDATE_FAILED';
  expect(() => projectAccess.selectNewProjectAccessKeys(inventory, ['payments'])).toThrow(/unverified native project owner/);
});
const eligibleProjectKeys = new Set(['example']);
const project = { ...example.projects[0], environments: { ...example.projects[0].environments, sandbox: [
  { name: 'prod1', enabled: true, accountName: 'example-prod1', email: 'prod1@example.com' },
  { name: 'prod-special', enabled: true, accountName: 'example-prod2', email: 'prod2@example.com' },
] } };

test('environment grants stay scoped to each project and prod prefix', () => {
  const ledger = { key: 'ledger', templateVersion: '1.0', scps: [], environments: { beta: { enabled: true, accountName: 'ledger-beta', email: 'ledger@example.com' } } };
  const snapshot = structuredClone(generated);
  snapshot.accountIds.projects!.ledger = { beta: '999999999999' };
  const plan = projectAccess.buildProjectAccessPlan({ config: validateOrganizationConfig({ ...example, projects: [project, ledger] }), generated: snapshot, revision,
    eligibleProjectKeys: new Set(['example', 'ledger']) })!;
  expect(projectAccess.projectGrants(plan).map(({ group, permissionSet, accountId }) => [group, permissionSet, accountId])).toEqual([
    ['example-Dev', 'OrgForgeNonProdDebug', '555555555555'],
    ['example-NonProdAdmins', 'OrgForgeNonProdAdmin', '555555555555'],
    ['example-ProdDebug', 'OrgForgeProdDebug', '666666666666'],
    ['example-ProdAdmins', 'OrgForgeProdAdmin', '666666666666'],
    ['example-ProdDebug', 'OrgForgeProdDebug', '888888888888'],
    ['example-ProdAdmins', 'OrgForgeProdAdmin', '888888888888'],
    ['example-ProdDebug', 'OrgForgeProdDebug', '777777777777'],
    ['example-ProdAdmins', 'OrgForgeProdAdmin', '777777777777'],
    ['ledger-Dev', 'OrgForgeNonProdDebug', '999999999999'],
    ['ledger-NonProdAdmins', 'OrgForgeNonProdAdmin', '999999999999'],
  ]);
});

test.each(['111111111111', '222222222222', '444444444444', '555555555555', '999999999999'])('rejects reserved, duplicate or imported account binding %s', (id) => {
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
  const empty = validateOrganizationConfig({ ...example, projects: [{ key: 'example', templateVersion: '1.0', environments: {}, scps: [] }] });
  expect(projectAccess.projectGrants(projectAccess.buildProjectAccessPlan({ config: empty, generated: snapshot, revision, eligibleProjectKeys })!)).toEqual([]);
  delete snapshot.accountIds.projects!.example.prod1;
  expect(() => projectAccess.buildProjectAccessPlan({ config: validateOrganizationConfig({ ...example, projects: [project] }), generated: snapshot, revision, eligibleProjectKeys })).toThrow(/missing.*prod1/);
  const disabled = validateOrganizationConfig({ ...example, identity: { ...example.identity, enabled: false } });
  expect(projectAccess.buildProjectAccessPlan({ config: disabled, generated: snapshot, revision, eligibleProjectKeys })).toBeNull();
});

test('two projects cannot claim the same access alias', () => {
  expect(() => validateOrganizationConfig({ ...example, projects: [project, { ...project, key: 'other', accessAlias: 'example', environments: {} }] }))
    .toThrow(/duplicate project access alias/);
});

const installationId = 'org-forge:111111111111:o-example';
type Owners = { groups: { name: string; description?: string }[]; sets: { name: string; owner?: string }[] };

function preflightFixture(owners: Owners | Error = { groups: [], sets: [] }, { key = 'ledger', alias = 'billing', owned = false } = {}) {
  const f = nativeContext(true);
  const project = f.config.projects[0];
  const config = validateOrganizationConfig({ ...f.config, projects: [{ ...project, key, accessAlias: alias,
    environments: owned ? project.environments : { beta: { enabled: true, accountName: `${key}-beta`, email: `${key}-beta@example.com` } } }] });
  const inventory = f.context.inventory;
  const targets = desiredMemberTargets({ config: f.config, generated: f.context.generated }).slice(0, 2);
  inventory.manifest.targets = targets;
  inventory.manifest.targetStates = Object.fromEntries(targets.map(({ key }) => [key, { state: 'owned' }]));
  const ownedStack = (name: string, accountId: string) => ({ stackName: name, status: 'CREATE_COMPLETE',
    stackId: `arn:aws:cloudformation:us-west-2:${accountId}:stack/${name}/id`, template: { Resources: {} },
    tags: { 'org-forge:installation': installationId }, outputs: {}, physicalIds: {} });
  if (owned) {
    const name = 'OrgForgeProjectPaymentsStack';
    const identity = { ...inventory.accounts['project/payments/beta'], key: `project/${key}/beta`, projectKey: key };
    inventory.manifest.stacks[name].accountKeys = [identity.key];
    for (const accounts of [inventory.manifest.accounts, inventory.accounts]) {
      delete accounts['project/payments/beta'];
      accounts[identity.key] = identity;
    }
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

test('phase2 rejects an alias reserved by a surviving group', async () => {
  const f = preflightFixture({ groups: [{ name: 'billing-Dev', description: `${installationId}/project/retired/billing/billing-Dev` }], sets: [] });
  await expect(f.run()).rejects.toThrow(/alias billing is reserved by retired/);
  expect(f.write).not.toHaveBeenCalled();
});

test('phase2 refuses to change the alias of an existing project', async () => {
  const f = preflightFixture({ groups: [{ name: 'old-Dev', description: `${installationId}/project/ledger/old/old-Dev` }], sets: [] }, { owned: true });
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

test('a pre-marker owned project with an unusable key needs an alias before mutation', async () => {
  const f = preflightFixture(undefined, { key: 'legacy-key', owned: true });
  delete f.config.projects[0].accessAlias;
  await expect(f.run()).rejects.toThrow(/valid access alias/);
  expect(f.read).not.toHaveBeenCalled();
  expect(f.write).not.toHaveBeenCalled();
});

test('an empty registration by itself cannot enroll; verified account ownership can', () => {
  const { config: base, context } = nativeContext(true);
  const { inventory } = context;
  const snapshot = inventory.stacks.OrgForgeProjectPaymentsStack;
  for (const [key, registration] of [['scratchrepo', {}], ['manuals', { templateVersion: '1.0' }]] as const) {
    const name = projectStackName(key);
    inventory.manifest.stacks[name] = { state: 'owned', accountKeys: [], ...registration };
    inventory.stacks[name] = { ...snapshot, stackName: name, stackId: `arn:aws:cloudformation:us-west-2:111111111111:stack/${name}/id` };
  }
  const config = validateOrganizationConfig({ ...base, projects: [
    ...base.projects, { key: 'scratchrepo', templateVersion: '1.0', environments: {}, scps: [] },
    { key: 'manuals', templateVersion: '1.0', environments: {}, scps: [] },
  ] });
  const eligibleProjectKeys = projectAccess.selectNewProjectAccessKeys(inventory, config.projects.map(({ key }) => key));
  expect([...eligibleProjectKeys]).toEqual(['payments']);
  expect(projectAccess.buildProjectAccessPlan({ config, generated: context.generated, revision, eligibleProjectKeys })?.projects.map((p) => p.key))
    .toEqual(['payments']);
});

test('alias inventory grants permission-set discovery at the instance, not wildcard or account scope', () => {
  const policy = managementPermissionStatements({ partition: 'aws', accountId: '111111111111', region: 'us-west-2' });
  const list = policy.filter((statement) => statement.actions.includes('sso:ListPermissionSets'));
  expect(list.map((statement) => statement.resources)).toEqual([['arn:aws:sso:::instance/*']]);
});
