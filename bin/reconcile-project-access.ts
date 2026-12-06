import { spawn } from 'node:child_process';
import { validateOrganizationConfig } from '../lib/config/schema.js';
import { parsePipelineBinding } from '../lib/infrastructure/pipeline-binding.js';
import { runProjectAccessFromHandoff } from '../lib/project-access/invocation.js';
import { runApprovedReconcile } from '../lib/project-access/reconcile-build.js';
import { createProjectAccessTransport } from '../lib/project-access/transport.js';

async function main() {
  const { default: input } = await import('../config/organization.config.js');
  const config = validateOrganizationConfig(input);
  const pipelineBinding = parsePipelineBinding(process.env.ORG_FORGE_PIPELINE_BINDING);
  if (config.homeRegion !== pipelineBinding.homeRegion || config.organizationName !== process.env.ORG_FORGE_ORGANIZATION_NAME) {
    throw new Error('Reconcile config disagrees with immutable native organization name/home-region binding');
  }
  const functionVersionArn = process.env.ORG_FORGE_PROJECT_ACCESS_VERSION ?? '';
  await runApprovedReconcile(process.env, {
    async foundation(env) {
      await new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, ['--import', 'tsx', 'bin/phase2.ts'], { env, stdio: 'inherit' });
        child.once('error', reject);
        child.once('close', (code, signal) => {
          if (code === 0) resolve();
          else reject(new Error(`phase2 did not succeed (${signal ?? code}); project access was not published`));
        });
      });
    },
    async publish(handoffPath, revision) {
      await runProjectAccessFromHandoff({ config, handoffPath, revision, pipelineBinding, functionVersionArn }, {
        ...createProjectAccessTransport(pipelineBinding.homeRegion), write: (message) => console.log(message),
      });
    },
  });
}

main().catch((error) => { console.error(error instanceof Error ? error.message : 'Reconcile failed'); process.exitCode = 1; });
