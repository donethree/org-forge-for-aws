import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, test } from 'vitest';
import { applyBootstrapTargets } from '../lib/bootstrap/apply-targets.js';
import { runPhase2 } from '../lib/pipeline/phase2.js';
import { nativePhase2Fixture } from './fixtures/native-phase2.js';
import { parseLiveContext } from '../lib/config/live-context.js';

test('bootstrap passes the native org-infra repository coordinates to the seeder before pipeline creation', async () => {
  const f = nativePhase2Fixture(false, false);
  await applyBootstrapTargets({ ...f.deps.deployment, loadInventory: f.loadNative, persistInventory: f.deps.persistInventory,
    async seedSource(...args: any[]) {
      expect(args[0]).toEqual({ accountId: '222222222222', region: 'us-west-2', repositoryName: 'organization', branch: 'main' });
      expect(f.native.has('member/222222222222/us-west-2/OrganizationSourceStack')).toBe(true);
      expect(f.native.has('member/222222222222/us-west-2/OrganizationPipelineStack')).toBe(false);
    },
  }, { config: f.config, identityCenter: f.context.generated.identityCenter });
});

test.each(['missing-pipeline', 'missing-source', 'foreign-pipeline', 'in-progress', 'pending-mismatch'])('steady reconciliation refuses %s before any native writes', async (damage) => {
  const f = nativePhase2Fixture();
  const key = 'member/222222222222/us-west-2/OrganizationPipelineStack';
  if (damage === 'missing-pipeline') f.native.delete(key);
  if (damage === 'missing-source') f.native.delete('member/222222222222/us-west-2/OrganizationSourceStack');
  if (damage === 'foreign-pipeline') f.native.get(key)!.tags['org-forge:installation'] = 'org-forge:999999999999:o-foreign';
  if (damage === 'in-progress') f.native.get(key)!.status = 'UPDATE_IN_PROGRESS';
  if (damage === 'pending-mismatch') (f.root().template.Metadata!.OrgForgeInventory as any).targetStates[key] = {
    state: 'pending', template: { Resources: {}, Description: 'unfulfilled bootstrap intent' },
  };
  await expect(runPhase2(f.deps, { config: f.config, extraManagementStacks: f.extraManagementStacks })).rejects.toThrow(/control.plane|native|pending|missing|ownership|status/i);
  expect(f.writes).toEqual([]);
});

test('a fresh CODE_ZIP workspace reconciles from native state and never rewrites its self-mutated pipeline', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'org-forge-codezip-cutover-'));
  try {
    const f = nativePhase2Fixture();
    const pipeline = f.native.get('member/222222222222/us-west-2/OrganizationPipelineStack')!;
    pipeline.template.Description = 'new self-mutated native pipeline';
    const original = structuredClone(pipeline.template);
    await runPhase2({ ...f.deps, async persist(context) { writeFileSync(join(dir, 'context.json'), JSON.stringify(context)); } },
      { config: f.config, previous: null, extraManagementStacks: f.extraManagementStacks });
    expect(parseLiveContext(JSON.parse(readFileSync(join(dir, 'context.json'), 'utf8'))).generated.accountIds.orgInfra).toBe('222222222222');
    expect(pipeline.template).toEqual(original);
    expect(f.writes).not.toContain('deploy:OrganizationPipelineStack');
    expect(f.writes).toContain('deploy:MemberBaselineStack');
    const manifest = (await f.loadNative()).manifest;
    expect(manifest.targets!.filter((t) => t.purpose === 'pipeline').map((t) => t.stackName)).toEqual(['OrganizationPipelineStack']);
    const verdict = await f.deps.verifyOrg({ installationId: manifest.installation.installationId, identityWork: 'none', targets: manifest.targets! });
    expect(verdict.unverified.join(' ')).toMatch(/admin-run first install/i);
  } finally { rmSync(dir, { recursive: true }); }
});
