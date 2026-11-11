import { BootstraplessSynthesizer } from 'aws-cdk-lib';

/**
 * Asset-free platform templates are submitted directly to CloudFormation and
 * must not require a target CDKToolkit. Reject assets rather than silently
 * introducing bootstrap buckets, repositories or an SSM version prerequisite.
 * The asset-bearing organization pipeline deliberately does not use this.
 */
export function nativeSynthesizer(): BootstraplessSynthesizer {
  return new BootstraplessSynthesizer();
}
