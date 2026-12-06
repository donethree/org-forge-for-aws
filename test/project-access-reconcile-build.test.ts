import { existsSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { expect, test, vi } from 'vitest';
import { runApprovedReconcile } from '../lib/project-access/reconcile-build.js';

const revision = 'a'.repeat(40);

test.each(['foundation failed structural readiness', 'writer did not confirm success'])('Reconcile propagates failures and cleans up the private handoff: %s', async (error) => {
  const failFoundation = error.startsWith('foundation');
  let handoff: string | undefined;
  const foundation = vi.fn(async (env: NodeJS.ProcessEnv) => {
    handoff = env.ORG_FORGE_ACCESS_HANDOFF!;
    expect(env.ORG_FORGE_ACCESS_REVISION).toBe(revision);
    writeFileSync(handoff, 'simulated handoff', { mode: 0o600 });
    if (failFoundation) throw new Error(error);
  });
  const publish = vi.fn(async (file: string, sourceRevision: string) => {
    expect(file).toBe(handoff);
    expect(sourceRevision).toBe(revision);
    expect(existsSync(file)).toBe(true);
    throw new Error(error);
  });
  await expect(runApprovedReconcile({ ORG_FORGE_ACCESS_REVISION: revision, CODEBUILD_RESOLVED_SOURCE_VERSION: revision,
    ORG_FORGE_ACCESS_HANDOFF: '/not-the-real-file' }, { foundation, publish })).rejects.toThrow(error);
  expect(foundation).toHaveBeenCalledOnce();
  expect(publish).toHaveBeenCalledTimes(failFoundation ? 0 : 1);
  expect(existsSync(dirname(handoff!))).toBe(false);
});

test.each(['#{Source.CommitId}', 'b'.repeat(40)])('the build rejects an unresolved or mismatched source revision before either step: %s', async (badRevision) => {
  const deps = { foundation: vi.fn(), publish: vi.fn() };
  await expect(runApprovedReconcile({ ORG_FORGE_ACCESS_REVISION: badRevision, CODEBUILD_RESOLVED_SOURCE_VERSION: revision }, deps)).rejects.toThrow(/approved source revision/);
  expect(deps.foundation).not.toHaveBeenCalled();
  expect(deps.publish).not.toHaveBeenCalled();
});
