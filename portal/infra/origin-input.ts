import { CfnParameter, type Stack } from 'aws-cdk-lib';

export const PORTAL_ORIGIN_HEADER = 'X-Portal-Origin';

/** The deployment supplies the same generated 256-bit value to both stacks. */
export function portalOriginParameter(stack: Stack): string {
  return new CfnParameter(stack, 'PortalOriginValue', {
    type: 'String',
    noEcho: true,
    allowedPattern: '^[0-9a-f]{64}$',
    description:
      'Deployment-generated server-only origin credential (same value in portal hosting and edge).',
  }).valueAsString;
}
