import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** The approved build runs both steps in sequence, with no publisher after a failed phase2. */
export async function runApprovedReconcile(env: NodeJS.ProcessEnv, deps: {
  foundation(env: NodeJS.ProcessEnv): Promise<void>;
  publish(handoff: string, revision: string): Promise<void>;
}): Promise<void> {
  const revision = env.ORG_FORGE_ACCESS_REVISION;
  if (!revision || !/^[a-f0-9]{40}$/.test(revision) || revision !== env.CODEBUILD_RESOLVED_SOURCE_VERSION) {
    throw new Error('Reconcile requires the approved source revision to match the CodeBuild input');
  }
  const directory = mkdtempSync(join(tmpdir(), 'org-forge-project-access-'));
  try {
    const handoff = join(directory, 'verified.json');
    await deps.foundation({ ...env, ORG_FORGE_ACCESS_HANDOFF: handoff });
    await deps.publish(handoff, revision);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
