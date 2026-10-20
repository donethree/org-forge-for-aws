import type { GeneratedConfig } from '../config/generate.js';
import type { OrganizationConfig } from '../config/schema.js';
import type { MemberDeployTarget } from './deploy-members.js';
import { DELEGATED_ACCESS_STACK } from '../access/permission-set-outputs.js';
import { desiredMemberTargets } from './deployment-manifest.js';
import { APP_REPOS_STACK, CENTRAL_STACK, IMAGES_STACK } from './target-selection.js';
export { APP_REPOS_STACK, CENTRAL_STACK, IMAGES_STACK, projectPipelineStackName, shouldProvisionCentralZone } from './target-selection.js';
export const ACCESS_STACK = DELEGATED_ACCESS_STACK;

/** Resource wave; assignment-only stages run after these native resources. */
export function buildWave1Targets(input: { config: OrganizationConfig; generated: GeneratedConfig }): MemberDeployTarget[] {
  return desiredMemberTargets(input).filter((t) => t.purpose !== 'assignments' &&
    !['SourceInfrastructureStack', 'OrganizationPipelineStack'].includes(t.stackName)).map((t) => ({
    name: t.stackName === ACCESS_STACK ? 'access' : t.stackName === CENTRAL_STACK ? 'dns-central'
      : t.stackName === APP_REPOS_STACK ? 'app-repos' : t.stackName === IMAGES_STACK ? 'images' : `pipeline-${t.projectKey}`,
    accountId: t.accountId, region: t.region, stackName: t.stackName,
  }));
}
