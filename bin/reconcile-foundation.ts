import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertApprovedReconcileRevision } from '../lib/pipeline/approved-reconcile.js';
import { runPhase2Command } from './phase2.js';

/** The approved pipeline variant without a project-access publisher. */
export async function runReconcileFoundationCommand(env: NodeJS.ProcessEnv): Promise<void> {
  const cloudTrailRevision = assertApprovedReconcileRevision(env);
  await runPhase2Command({ ...env, ORG_FORGE_ACCESS_HANDOFF: undefined }, { cloudTrailRevision });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runReconcileFoundationCommand(process.env).catch((error) => {
    console.error(error instanceof Error ? error.message : 'Reconcile failed'); process.exitCode = 1;
  });
}
