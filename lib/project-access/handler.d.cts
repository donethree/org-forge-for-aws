import type { ProjectAccessPlanV1 } from './model.cjs';

interface Group { id: string; description?: string; name: string }
interface SetSummary { arn: string; owner?: string; name: string }
interface SetDefinition extends SetSummary { session: string; managed: string[]; inline?: string; customer: unknown[]; boundary?: unknown }
interface Principal { PrincipalType?: string; PrincipalId?: string; PermissionSetArn?: string }
export interface ProjectAccessApi {
  groups(name?: string): Promise<Group[]>;
  sets(name?: string): Promise<SetSummary[]>;
  readGroup(id: string): Promise<Group>;
  createGroup(name: string, description: string): Promise<string>;
  createSet(name: string, owner: string, session: string): Promise<string>;
  readSet(arn: string): Promise<SetDefinition>;
  isProvisioned(arn: string): Promise<boolean>;
  hasPendingCreate(arn: string): Promise<boolean>;
  putInline(arn: string, json: string): Promise<unknown>;
  attachManaged(arn: string, policy: string): Promise<unknown>;
  listAssignments(arn: string, accountId: string): Promise<(Principal & { AccountId?: string })[]>;
  createAssignment(arn: string, accountId: string, groupId: string): Promise<string>;
  waitForAssignment(request: string): Promise<Principal & { TargetId?: string; TargetType?: string }>;
  isLatest(arn: string, accountId: string): Promise<boolean>;
}
export interface ProjectAccessResult { revision: string; checkedProjects: number; createdGroups: number; createdSets: number; createdAssignments: number }
export function reconcileProjectAccess(plan: ProjectAccessPlanV1, api: ProjectAccessApi): Promise<ProjectAccessResult>;
export function collectPages<T>(read: (token?: string) => Promise<{ items: T[]; next?: string }>): Promise<T[]>;
export function createAwsApi(plan: ProjectAccessPlanV1, context?: { getRemainingTimeInMillis(): number },
  loadSdk?: (id: string) => Record<string, unknown>): ProjectAccessApi;
export function createProjectAccessHandler(loadSdk?: (id: string) => Record<string, unknown>, readCore?: () => string | undefined): typeof handler;
export function handler(event: unknown, context?: { getRemainingTimeInMillis(): number }): Promise<ProjectAccessResult>;
