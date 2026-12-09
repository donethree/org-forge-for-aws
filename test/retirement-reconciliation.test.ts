import { expect, test } from 'vitest';
import { validateOrganizationConfig } from '../lib/config/schema.js';
import { generatedFromInventory } from '../lib/config/live-context.js';
import { selectActiveAccounts } from '../lib/inventory/reconcile.js';
import { templateFingerprint } from '../lib/inventory/manifest.js';
import { buildDeploymentManifest, persistDeploymentManifest, type DeploymentTarget } from '../lib/pipeline/deployment-manifest.js';
import type { CfnTemplate } from '../lib/inventory/types.js';
import { applyDeploymentManifest, type DeploymentApplyDeps } from '../lib/pipeline/apply-deployment.js';
import { verifyDeployment } from '../lib/pipeline/readiness.js';
import { retireAccount } from '../lib/lifecycle/retire-account.js';
import { retirementFixture } from './fixtures/retirement.js';

function fixture() {
  const f = retirementFixture();
  const identity = { ...f.live().accounts['project/payments/beta'], key: 'project/ledger/beta', projectKey: 'ledger', accountId: '777777777777',
    stackName: 'OrgForgeProjectLedgerStack', logicalId: 'LedgerAccount', outputKey: 'LedgerAccountId', accountName: 'ledger-beta', email: 'ledger@example.com' };
  f.live().accounts[identity.key] = identity; f.live().manifest.accounts = f.live().accounts;
  f.live().manifest.stacks[identity.stackName] = { state: 'owned', accountKeys: [identity.key] };
  f.live().accountStates![identity.accountId] = 'ACTIVE';
  const other = { ...f.target, accountId: identity.accountId, projectKey: 'ledger', key: `member/${identity.accountId}/us-west-2/MemberBaselineStack`, action: 'deploy' as const };
  const otherNative = { ...structuredClone(f.native), stackId: f.native.stackId.replace(f.accountId, identity.accountId) };
  f.live().manifest.targets!.push(other); f.live().manifest.targetStates![other.key] = { state: 'owned' };
  const config = validateOrganizationConfig({ ...f.config, projects: [
    { ...f.config.projects[0], environments: { beta: { ...f.config.projects[0].environments.beta!, enabled: false } } },
    { key: 'ledger', templateVersion: '1.0', repository: false, scps: [], environments: { beta: { enabled: true, accountName: 'ledger-beta', email: 'ledger@example.com' } } },
  ] });
  f.root().template.Metadata!.OrgForgeInventory = structuredClone(f.live().manifest);
  let inaccessible = false; const reads: string[] = []; const deployed: string[] = [];
  const deps: DeploymentApplyDeps = { ...f.journal,
    async persistInventory(next) { await f.journal.persistInventory(next, templateFingerprint(f.root().template)); },
    async readTarget(target) {
      reads.push(target.key);
      if (target.accountId === f.accountId) { if (inaccessible) throw new Error('retired member role assumption denied'); return structuredClone(f.native); }
      return target.key === other.key ? structuredClone(otherNative) : null;
    },
    async deployTarget(target, template, expected) {
      const native = target.key === other.key ? otherNative : f.native;
      expect(expected).toBe(native.stackId); native.template = structuredClone(template); deployed.push(target.key);
    },
    async deleteTarget() { throw new Error('unexpected delete'); }, async waitDeleted() {}, async runningExecutions() { return []; },
  };
  const context = () => ({ ...f.context, inventory: f.live(), active: selectActiveAccounts(config, f.live()),
    generated: generatedFromInventory({ config, inventory: f.live(), identityCenter: f.context.generated.identityCenter }) });
  const manifest = () => buildDeploymentManifest({ config, context: context(), previous: f.live().manifest.targets! });
  const run = (targets: DeploymentTarget[] = [other], fresh: CfnTemplate = { ...structuredClone(otherNative.template), Description: 'updated unrelated foundation' }) => applyDeploymentManifest(deps, {
    manifest: { installationId: f.live().manifest.installation.installationId, identityWork: 'none', targets },
    freshTemplates: { [other.key]: fresh }, expectedRootFingerprint: templateFingerprint(f.root().template),
  });
  return { ...f, config, other, otherNative, deps, reads, deployed, manifest, run,
    closeReads() { inaccessible = true; reads.length = 0; },
  };
}

test.each(['CLOSED', 'NOT_IN_ORGANIZATION'])('disable, deactivate, retire, then %s permits unrelated member reconciliation/readiness without retired access', async (status) => {
  const f = fixture();
  (f.native.template.Resources.Role.Properties!.AssumeRolePolicyDocument as any).Statement[0].Effect = 'Allow';
  f.live().manifest.targets![0] = { ...f.target, action: 'deploy' };
  await f.run([f.target]); // real deactivation before any closure intent
  await retireAccount({ ...f.journal, readTarget: f.deps.readTarget,
    async getCallerAccountId() { return '111111111111'; }, async getOrganizationId() { return 'o-example'; },
    async listAccountIds() { return [f.accountId]; }, async describeAccount() { return { status: 'ACTIVE' }; }, async closeAccount() {},
  }, { inventory: f.live(), accountId: f.accountId, confirmation: f.accountId, activeAccountIds: ['777777777777'],
    decommissioned: true, accessWritersStopped: true });
  f.live().accountStates![f.accountId] = status; f.closeReads();
  expect(f.manifest().targets.some((t) => t.accountId === f.accountId)).toBe(false);
  const effective = await f.run();
  expect(f.deployed).toContain(f.other.key);
  const readiness = await verifyDeployment({ readStack: f.deps.readTarget, async inspectControlPlane() { return []; } }, effective);
  expect(readiness.ok).toBe(true);
  expect(f.reads.every((key) => !key.includes(f.accountId))).toBe(true);
  expect(f.live().manifest.targets).toContainEqual(f.target);
  expect(f.live().manifest.targetStates![f.target.key]).toEqual({ state: 'owned' });
});

test('pending accepted-close crash recovers its result from Organizations state before unrelated writes', async () => {
  const f = fixture(); f.live().manifest.retirements = { [f.accountId]: f.receipt };
  f.root().template.Metadata!.OrgForgeInventory = structuredClone(f.live().manifest);
  f.live().accountStates![f.accountId] = 'CLOSED'; f.closeReads();
  expect(f.manifest().targets.some((t) => t.accountId === f.accountId)).toBe(false);
  await f.run();
  expect(f.live().manifest.retirements![f.accountId].state).toBe('closed');
  expect(f.reads.every((key) => !key.includes(f.accountId))).toBe(true);
});

test('executor independently refuses a stale direct request for an archived target before reading it', async () => {
  const f = fixture(); f.live().manifest.retirements = { [f.accountId]: { ...f.receipt, state: 'closure-requested' } }; f.closeReads();
  await expect(f.run([f.target])).rejects.toThrow(/archived|retire/i);
  expect(f.reads).toEqual([]);
});

test.each(['CLOSED', 'NOT_IN_ORGANIZATION', 'SUSPENDED'])('unrecorded %s never grants permission to skip missing owned targets', async (status) => {
  const f = fixture(); f.live().accountStates![f.accountId] = status; f.closeReads();
  expect(f.manifest().targets.some((t) => t.accountId === f.accountId)).toBe(true);
  await expect(f.run([f.target, f.other])).rejects.toThrow('role assumption denied');
  expect(f.deployed).toEqual([]);
});

test('pending ACTIVE retirement is not archived; archived historical targets survive full manifest persistence', async () => {
  const f = fixture(); f.live().manifest.retirements = { [f.accountId]: f.receipt };
  expect(f.manifest().targets.some((t) => t.accountId === f.accountId)).toBe(true);
  f.live().manifest.retirements![f.accountId].state = 'closure-requested';
  f.root().template.Metadata!.OrgForgeInventory = structuredClone(f.live().manifest);
  let saved = f.root().template;
  await persistDeploymentManifest({ async read() { return f.root(); }, async deploy(template) { saved = template; } },
    { inventory: f.live(), deployment: f.manifest(), expectedFingerprint: templateFingerprint(f.root().template) });
  expect((saved.Metadata!.OrgForgeInventory as any).targets).toContainEqual(f.target);
});
