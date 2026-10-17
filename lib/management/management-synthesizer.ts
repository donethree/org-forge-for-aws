import { BootstraplessSynthesizer } from 'aws-cdk-lib';

/**
 * Management-side stacks deploy through direct CloudFormation APIs and this
 * account deliberately has no CDKToolkit: no bootstrap SSM parameter, no
 * bootstrap version rule, no asset bucket indirection.
 */
export function managementSynthesizer(): BootstraplessSynthesizer {
  return new BootstraplessSynthesizer();
}
