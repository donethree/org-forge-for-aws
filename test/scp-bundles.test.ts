import { expect, test } from 'vitest';
import { compileScpTarget, type CompiledScpTarget } from '../lib/policies/compiler.js';
import { packScpTarget, type AppliedScpBundle } from '../lib/policies/bundles.js';
import type { ScpTarget } from '../lib/policies/evidence.js';

const target: ScpTarget = { key: 'project/payments', id: 'ou-demo-payments1', parentId: 'ou-demo-applications', accounts: [] };
const iam = 'identity.deny-iam-user-create';
const region = { id: 'region.restrict-requested-regions', allowedRegions: ['us-east-1', 'us-west-2'] } as const;
const full = { directIds: ['p-FullAWSAccess'], totalPolicies: 1 };
const pack = (compiled: CompiledScpTarget, before: AppliedScpBundle[] = [], usage = full) => packScpTarget({ compiled, before, usage });
const compile = (selections: Parameters<typeof compileScpTarget>[1] = []) => compileScpTarget(target, selections);
const appliedIam = (): AppliedScpBundle => ({ ...pack(compile([iam])).after[0], policyId: 'p-exact000' });

test('permuting selections or the Region options does not change bytes, slots, or count', () => {
  expect(pack(compile([iam, { ...region, allowedRegions: [...region.allowedRegions] }]))).toEqual(
    pack(compile([{ ...region, allowedRegions: [...region.allowedRegions].reverse() }, iam])),
  );
});

test('adding a control reuses the existing slot and preserves native identity', () => {
  const before = [appliedIam()];
  const result = pack(compile([iam, 'deny-gpu-instances']), before, { directIds: [...full.directIds, 'p-exact000'], totalPolicies: 2 });
  expect(result.after).toHaveLength(1);
  expect(result.after[0]).toMatchObject({ slot: 1, policyId: 'p-exact000', attached: true });
  expect(result.ops).toHaveLength(1);
  expect(result.after[0].document.Statement.map((s) => s.Sid)).toEqual(['DenyGpuInstances', 'DenyIamUserCreation']);
});

test('empty selections detach without deleting a resource or changing its valid deny document', () => {
  const before = [appliedIam()];
  const result = pack(compile(), before, { directIds: [...full.directIds, 'p-exact000'], totalPolicies: 2 });
  expect(result.after).toEqual([{ ...before[0], attached: false }]);
  expect(result.counts).toMatchObject({ direct: 2, final: 1, peak: 2 });
  expect(pack(compile()).ops).toEqual([]);
});

test('legacy root policies stay outside bundles and are included in transition capacity', () => {
  const root = { ...target, key: 'root', id: 'r-demo', parentId: null } as const;
  const compiled = compileScpTarget(root, ['deny-gpu-instances', iam]);
  expect(compiled.groups.map((g) => g.controlId)).toEqual([iam]);
  expect(compiled.legacyRoot.map((g) => g.controlId)).toEqual(['deny-gpu-instances']);
  const directIds = ['p-FullAWSAccess', ...Array.from({ length: 8 }, (_, i) => `p-external${i}`)];
  expect(() => pack(compiled, [], { directIds, totalPolicies: 9 })).toThrow(/peak.*11/i);
  const before = pack(compileScpTarget(root, ['deny-gpu-instances'])).after.map((b) => ({ ...b, policyId: 'p-legacygpu' }));
  expect(() => pack(compileScpTarget(root, [iam]), before, { directIds: [...directIds, 'p-legacygpu'], totalPolicies: 10 })).toThrow(/peak.*11/i);
});

test('rejects overlarge indivisible groups, cross-target IDs, and detaching the last direct SCP', () => {
  const compiled = compile([iam]);
  const giant = { ...compiled, groups: [{ ...compiled.groups[0], statements: [{ Sid: 'DenyLarge', Effect: 'Deny' as const,
    Action: ['iam:CreateUser'], Resource: 'é'.repeat(2600) }] }] };
  expect(() => pack(giant)).toThrow(/5120|5,120/);
  expect(() => pack(compiled, [{ ...appliedIam(), targetId: 'ou-demo-another12' }])).toThrow(/scope|target/i);
  expect(() => pack(compile(), [appliedIam()], { directIds: ['p-exact000'], totalPolicies: 1 })).toThrow(/last|minimum/i);
  expect(() => pack(compiled, [], { ...full, totalPolicies: 10_000 })).toThrow(/10000|10,000/);
});
