import type { GeneratedConfig } from '../config/generate.js';
import type { OrganizationConfig } from '../config/schema.js';
import { DELEGATED_ACCESS_STACK } from '../access/permission-set-outputs.js';
import { desiredMemberTargets } from './deployment-manifest.js';
import { APP_REPOS_STACK, CENTRAL_STACK } from './target-selection.js';
export { APP_REPOS_STACK, CENTRAL_STACK, shouldProvisionCentralZone } from './target-selection.js';
export { desiredMemberTargets } from './deployment-manifest.js';
export const ACCESS_STACK = DELEGATED_ACCESS_STACK;
export interface MemberDeployTarget { name: string; accountId: string; region: string; stackName: string }

/** Resource wave; assignment-only stages run after these native resources. */
export function buildWave1Targets(input: { config: OrganizationConfig; generated: GeneratedConfig }): MemberDeployTarget[] {
  return desiredMemberTargets(input).filter((t) => t.purpose !== 'assignments' &&
    !['OrganizationSourceStack', 'OrganizationPipelineStack'].includes(t.stackName)).map((t) => ({
    name: t.stackName === ACCESS_STACK ? 'access' : t.stackName === CENTRAL_STACK ? 'dns-central'
      : t.stackName === APP_REPOS_STACK ? 'app-repos' : t.stackName,
    accountId: t.accountId, region: t.region, stackName: t.stackName,
  }));
}
