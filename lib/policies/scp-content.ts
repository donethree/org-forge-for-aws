/** Deny S3 uploads without server-side encryption. */
export const S3_ENCRYPTION_SCP = {
  Version: '2012-10-17',
  Statement: [
    {
      Sid: 'DenyUnencryptedS3Uploads',
      Effect: 'Deny',
      Action: ['s3:PutObject'],
      Resource: '*',
      Condition: {
        StringNotEquals: {
          's3:x-amz-server-side-encryption': ['AES256', 'aws:kms'],
        },
      },
    },
  ],
} as const;

/** Example deny for GPU instance families (opt-in via security.extraScps). */
export const GPU_INSTANCES_SCP = {
  Version: '2012-10-17',
  Statement: [
    {
      Sid: 'DenyGpuInstances',
      Effect: 'Deny',
      Action: ['ec2:RunInstances'],
      Resource: '*',
      Condition: {
        StringLike: {
          'ec2:InstanceType': ['p*', 'g*', 'inf*', 'trn*', 'dl*', 'f1*'],
        },
      },
    },
  ],
} as const;

/**
 * Adopt mode owns only the baseline policy: tiered S3/GPU denies are
 * skipped. Returns the warning text when skipping despite guardrails on.
 */
export function tieredScpWarning(strategy: 'adopt' | 'create', scpGuardrails: boolean): string | null {
  if (strategy === 'adopt' && scpGuardrails) {
    return 'adopt strategy: tiered S3/GPU denies are skipped (baseline adopted as-is)';
  }
  return null;
}
