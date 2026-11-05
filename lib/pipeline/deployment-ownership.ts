import type { StackSummary } from '../bootstrap/ensure-management-stack.js';

/** An absent CREATE and a verified owned UPDATE are different authorizations. */
export interface DeploymentOwnership {
  installationId: string;
  accountId: string;
  region: string;
  expectedStackId: string | null;
}

export function validateDeploymentOwnership(stack: StackSummary | null, name: string, expected: DeploymentOwnership): void {
  if (!expected || !/^org-forge:\d{12}:o-[a-z0-9]+$/.test(expected.installationId) ||
      !/^\d{12}$/.test(expected.accountId) || !/^[a-z]{2}-[a-z-]+-\d+$/.test(expected.region) ||
      expected.expectedStackId !== null && typeof expected.expectedStackId !== 'string') throw new Error('explicit native deployment ownership is required');
  if (!stack) {
    if (expected.expectedStackId !== null) throw new Error(`missing owned stack ${name}: recovery required`);
    return;
  }
  if (expected.expectedStackId === null) throw new Error(`native creation collision: ${name} already exists; refusing adoption`);
  const arn = stack.StackId?.split(':') ?? [];
  if (stack.StackName !== name || stack.StackId !== expected.expectedStackId || arn[0] !== 'arn' || arn[1] !== 'aws' ||
      arn[2] !== 'cloudformation' || arn[3] !== expected.region || arn[4] !== expected.accountId ||
      !arn.slice(5).join(':').startsWith(`stack/${name}/`) ||
      !stack.Tags?.some((t) => t.Key === 'org-forge:installation' && t.Value === expected.installationId)) {
    throw new Error(`native stack ownership/identity mismatch: ${name}`);
  }
}
