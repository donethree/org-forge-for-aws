import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runPhase2Command } from './phase2.js';
import { validateOrganizationConfig } from '../lib/config/schema.js';
import { loadOrganizationConfig } from '../lib/config/load-organization-config.js';
import { parsePipelineBinding } from '../lib/infrastructure/pipeline-binding.js';
import { runProjectAccessFromHandoff } from '../lib/project-access/invocation.js';
import { runApprovedReconcile } from '../lib/project-access/reconcile-build.js';
import { createProjectAccessTransport } from '../lib/project-access/transport.js';

export async function runReconcileProjectAccessCommand(env: NodeJS.ProcessEnv): Promise<void> {
  const config = validateOrganizationConfig(await loadOrganizationConfig());
  const pipelineBinding = parsePipelineBinding(env.ORG_FORGE_PIPELINE_BINDING);
  if (config.homeRegion !== pipelineBinding.homeRegion || config.organizationName !== env.ORG_FORGE_ORGANIZATION_NAME) {
    throw new Error('Reconcile config disagrees with immutable native organization name/home-region binding');
  }
  const functionVersionArn = env.ORG_FORGE_PROJECT_ACCESS_VERSION ?? '';
  await runApprovedReconcile(env, {
    async foundation(env, cloudTrailRevision) {
      await runPhase2Command(env, { approvedReconcile: true, cloudTrailRevision });
    },
    async publish(handoffPath, revision) {
      await runProjectAccessFromHandoff({ config, handoffPath, revision, pipelineBinding, functionVersionArn }, {
        ...createProjectAccessTransport(pipelineBinding.homeRegion), write: (message) => console.log(message),
      });
    },
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runReconcileProjectAccessCommand(process.env).catch((error) => {
    console.error(error instanceof Error ? error.message : 'Reconcile failed'); process.exitCode = 1;
  });
}
