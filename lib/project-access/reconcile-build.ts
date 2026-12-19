import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertApprovedReconcileRevision } from '../pipeline/approved-reconcile.js';

/** The approved build runs both steps in sequence, with no publisher after a failed phase2. */
export async function runApprovedReconcile(env: NodeJS.ProcessEnv, deps: {
  foundation(env: NodeJS.ProcessEnv, revision: string): Promise<void>;
  publish(handoff: string, revision: string): Promise<void>;
}): Promise<void> {
  const revision = assertApprovedReconcileRevision(env);
  const directory = mkdtempSync(join(tmpdir(), 'org-forge-project-access-'));
  try {
    const handoff = join(directory, 'verified.json');
    await deps.foundation({ ...env, ORG_FORGE_ACCESS_HANDOFF: handoff }, revision);
    await deps.publish(handoff, revision);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
