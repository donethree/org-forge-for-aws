import { z } from 'zod';
import { MGMT_ASSIGNMENTS_STACK, MEMBER_ASSIGNMENTS_STACK } from '../access/permission-set-outputs.js';

export const deploymentTargetSchema = z.object({
  key: z.string().min(1),
  kind: z.enum(['management', 'member', 'bootstrap']),
  accountId: z.string().regex(/^\d{12}$/),
  region: z.string().min(1),
  stackName: z.string().regex(/^[A-Za-z][A-Za-z0-9-]{0,127}$/),
  action: z.enum(['deploy', 'preserve', 'deactivate', 'delete']),
  purpose: z.enum(['inventory', 'identity-resources', 'assignments', 'source', 'dns', 'pipeline', 'artifacts', 'billing', 'policy', 'baseline', 'project-foundation', 'author-bridge']),
  projectKey: z.string().min(1).optional(),
  updateOwner: z.enum(['foundation', 'cdk-self-mutation']).default('foundation'),
}).strict().superRefine((target, ctx) => {
  if (target.key !== `${target.kind}/${target.accountId}/${target.region}/${target.stackName}`) ctx.addIssue({ code: 'custom', message: 'target key disagrees with native coordinates' });
  if (target.purpose === 'pipeline' && (target.stackName !== 'OrganizationPipelineStack' || target.projectKey)) {
    ctx.addIssue({ code: 'custom', message: 'only the organization pipeline is platform-owned; external project pipelines cannot be native mutation targets' });
  }
  if (target.updateOwner === 'cdk-self-mutation' && (target.purpose !== 'pipeline' || target.kind !== 'member' || !['deploy', 'preserve'].includes(target.action))) ctx.addIssue({ code: 'custom', message: 'self-mutation ownership is limited to the active organization pipeline' });
  if (target.purpose === 'project-foundation' && (target.kind !== 'member' || !target.projectKey || !/^OfP[a-f0-9]{12}-Foundation$/.test(target.stackName))) ctx.addIssue({ code: 'custom', message: 'project foundation requires its project-bound native source stack' });
  if (target.purpose === 'author-bridge' && (target.kind !== 'member' || !target.projectKey || !/^OfP[a-f0-9]{12}-AuthorBridge$/.test(target.stackName))) ctx.addIssue({ code: 'custom', message: 'author bridge requires its project-bound native member stack' });
  if (target.action === 'delete' && (target.purpose !== 'assignments' || ![MGMT_ASSIGNMENTS_STACK, MEMBER_ASSIGNMENTS_STACK].includes(target.stackName))) {
    ctx.addIssue({ code: 'custom', message: 'only known assignment-only stacks may be deleted' });
  }
});
export type DeploymentTarget = z.infer<typeof deploymentTargetSchema>;

/** Reserved even if a stale manifest labels the stack with another purpose. */
export function isLegacyProjectDeliveryTarget(target: DeploymentTarget): boolean {
  return target.purpose === 'project-foundation' || target.purpose === 'author-bridge' ||
    /^OfP[a-f0-9]{12}-(?:Foundation|AuthorBridge)$/.test(target.stackName);
}
