export interface ProjectAccessRepository { arn: string; deliveryBranch: string }
export interface ProjectAccessProject {
  key: string;
  alias: string;
  repository: ProjectAccessRepository | null;
  environments: { key: string; accountId: string }[];
}
export interface ProjectAccessPlanV1 {
  version: 1;
  revision: string;
  installationId: string;
  instanceArn: string;
  identityStoreId: string;
  homeRegion: string;
  sourceAccountId: string;
  excludedAccountIds: string[];
  projects: ProjectAccessProject[];
}
export interface ProjectGrant {
  projectKey: string;
  alias: string;
  group: string;
  permissionSet: string;
  accountId: string;
  capability: 'git' | 'merge' | 'prod-debug' | 'prod-admin' | 'nonprod-debug' | 'nonprod-admin';
  repository?: ProjectAccessRepository;
}
export const aliasPattern: RegExp;
export const projectAccessOwnerTag: 'org-forge:project-access-owner';
export const PROJECT_ACCESS_BINDING_PARAMETER: '/org-forge/project-access/v1/binding';
export interface ProjectAccessOwners {
  groups: { name: string; description?: string }[];
  sets: { name: string; owner?: string }[];
}
export function verifyProjectAccessAliases(installationId: string, projects: readonly { key: string; alias: string }[], owners: ProjectAccessOwners): void;
export function isProjectKey(value: unknown): value is string;
export function isDeliveryBranch(value: unknown): value is string;
export function isProductionEnv(key: string): boolean;
export function parseProjectAccessPlan(input: unknown): ProjectAccessPlanV1;
export function projectGrants(plan: ProjectAccessPlanV1): ProjectGrant[];
