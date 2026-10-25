import type { OrganizationConfig } from '../config/schema.js';
import type { ActiveAccount } from '../inventory/types.js';
import { projectBuildRoleArns } from '../infrastructure/project-pipeline-stack.js';
import { isExactRolePath } from '../config/iam-role.js';

export const ECR_PUSH_ACTIONS = Object.freeze(['ecr:BatchCheckLayerAvailability', 'ecr:InitiateLayerUpload', 'ecr:UploadLayerPart', 'ecr:CompleteLayerUpload', 'ecr:PutImage']);
export const ECR_PULL_ACTIONS = Object.freeze(['ecr:BatchCheckLayerAvailability', 'ecr:BatchGetImage', 'ecr:GetDownloadUrlForLayer']);
export const RUNTIME_ECR_PULL_ACTIONS = Object.freeze(['ecr:GetAuthorizationToken', ...ECR_PULL_ACTIONS]);

export interface ProjectEcrAccess { buildRoleArns: string[]; memberRoleArns: string[]; runtimeRoleArns: string[] }
export function resolveEcrAccess(input: { config: OrganizationConfig; active: ActiveAccount[]; orgInfraAccountId: string; partition: string }): Record<string, ProjectEcrAccess> {
  if (input.partition !== 'aws' || !/^\d{12}$/.test(input.orgInfraAccountId)) throw new Error('ECR access requires a native commercial org-infra account');
  const result: Record<string, ProjectEcrAccess> = {};
  if (!input.config.foundation.images.enabled) return result;
  for (const project of input.config.projects) {
    const envs = [ ...(project.environments.beta ? [{ key: 'beta', ...project.environments.beta }] : []),
      ...(project.environments.prod ? [{ key: 'prod', ...project.environments.prod }] : []),
      ...(project.environments.sandbox ?? []).map((s) => ({ key: s.name, ...s })) ];
    const selected = envs.filter((env) => env.enabled).flatMap((env) => input.active.filter((a) => a.projectKey === project.key && a.envKey === env.key && a.key === `project/${project.key}/${env.key}`)
      .map((account) => ({ env, account })));
    if (!selected.length) continue;
    if (new Set(selected.map((s) => s.env.key)).size !== selected.length) throw new Error('ambiguous active project environment ownership');
    if (selected.some((s) => !/^\d{12}$/.test(s.account.accountId))) throw new Error('invalid active ECR recipient account ID');
    const enabledKeys = new Set(selected.map((s) => s.env.key));
    const activeProject = { ...project, environments: {
      ...(enabledKeys.has('beta') ? { beta: project.environments.beta } : {}), ...(enabledKeys.has('prod') ? { prod: project.environments.prod } : {}),
      sandbox: (project.environments.sandbox ?? []).filter((s) => enabledKeys.has(s.name)),
    } };
    const unique = (items: string[]) => [...new Set(items)].sort();
    result[project.key] = {
      buildRoleArns: unique(projectBuildRoleArns(activeProject, input.orgInfraAccountId, input.config.homeRegion)),
      memberRoleArns: unique(selected.map(({ account }) => `arn:aws:iam::${account.accountId}:role/OrgForgeMemberDeployRole`)),
      runtimeRoleArns: unique(selected.flatMap(({ env, account }) => (env.runtimePullRoleNames ?? []).map((name) => {
        if (!isExactRolePath(name)) throw new Error('runtime pull role must be an exact IAM role path/name');
        return `arn:aws:iam::${account.accountId}:role/${name}`;
      }))),
    };
  }
  return result;
}
