import { expect, test } from 'vitest';
import { parseInitializationEvent, selectInitialRevision } from '../lib/project-delivery/revision.js';
import { deliveryFixture } from './fixtures/delivery.js';

const commit = 'a'.repeat(40); const newer = 'b'.repeat(40);
const contract = deliveryFixture().contract;
function event() { return { version: '0', id: 'synthetic-event', 'detail-type': 'CodeCommit Repository State Change', source: 'aws.codecommit', account: '333333333333',
  time: '2026-11-01T00:00:00Z', region: 'us-west-2', resources: [contract.repository.arn], detail: {
    event: 'referenceUpdated', repositoryName: 'payments', repositoryId: 'synthetic-repository', referenceType: 'branch', referenceName: 'main', referenceFullName: 'refs/heads/main', commitId: commit,
  } }; }

test('an actual bound CodeCommit branch update maps to one pinned project request', async () => {
  const request = parseInitializationEvent(event(), contract);
  expect(request).toEqual({ reason: 'source-push', projectKey: 'payments', commitId: commit });
  const queries: unknown[] = [];
  expect(await selectInitialRevision({ request, contract, async getBranchHead(q) { queries.push(q); return commit; } })).toBe(commit);
  expect(queries).toEqual([{ repositoryName: 'payments', branchName: 'main' }]);
});

test.each(['account', 'region', 'repository', 'repository-name', 'feature', 'deleted', 'tag', 'sha', 'sourceVersion', 'buildspec', 'role', 'project', 'pending'])('invalid %s cannot reach a dependency script or branch lookup', (damage) => {
  const e: any = event(); let c = contract;
  if (damage === 'account') e.account = '999999999999';
  if (damage === 'region') e.region = 'us-east-1';
  if (damage === 'repository') e.resources = ['arn:aws:codecommit:us-west-2:333333333333:other'];
  if (damage === 'repository-name') e.detail.repositoryName = 'other';
  if (damage === 'feature') { e.detail.referenceName = 'feature/change'; e.detail.referenceFullName = 'refs/heads/feature/change'; }
  if (damage === 'deleted') e.detail.event = 'referenceDeleted';
  if (damage === 'tag') e.detail.referenceType = 'tag';
  if (damage === 'sha') e.detail.commitId = 'main';
  if (damage === 'sourceVersion') e.sourceVersion = newer;
  if (damage === 'buildspec') e.detail.buildspecOverride = 'curl attacker';
  if (damage === 'role') e.serviceRoleOverride = 'arn:aws:iam::333333333333:role/Administrator';
  if (damage === 'project') c = deliveryFixture('other').contract;
  if (damage === 'pending') c = { ...contract, state: 'pending' };
  expect(() => parseInitializationEvent(e, c)).toThrow();
});

test('foundation-ready request resolves the actual branch; empty is distinct from denied or malformed discovery', async () => {
  const request = parseInitializationEvent({ reason: 'foundation-ready', projectKey: 'payments' }, contract);
  expect(await selectInitialRevision({ request, contract, async getBranchHead() { return null; } })).toBeNull();
  await expect(selectInitialRevision({ request, contract, async getBranchHead() { throw new Error('GetBranch denied'); } })).rejects.toThrow('GetBranch denied');
  await expect(selectInitialRevision({ request, contract, async getBranchHead() { return 'not-a-commit'; } })).rejects.toThrow(/revision|commit|SHA/i);
  expect(() => parseInitializationEvent({ reason: 'foundation-ready', projectKey: 'other' }, contract)).toThrow();
});

test('superseded events and a newer head at last check return the typed skip path, never a substituted revision', async () => {
  const request = parseInitializationEvent(event(), contract);
  expect(await selectInitialRevision({ request, contract, async getBranchHead() { return commit; } })).toBe(commit);
  await expect(selectInitialRevision({ request, contract, async getBranchHead() { return newer; } })).rejects.toMatchObject({ name: 'SupersededRevision', projectKey: 'payments', commitId: commit });
});
