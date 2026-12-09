import { createHash } from 'node:crypto';
import type { LegacyScpName } from './catalog/contracts.js';

export type ScpTargetKey = 'root' | `project/${string}`;
export const SCP_CATALOG_PREFIX = 'OrgForgeScpCatalog-';
export const LEGACY_SCP_STACK = 'OrgForgePoliciesStack';
export const scpBundleStackName = (key: ScpTargetKey): string => `${SCP_CATALOG_PREFIX}${createHash('sha256').update(key).digest('hex')}`;
export const bundlePolicyName = (key: ScpTargetKey, slot: number): string => `${scpBundleStackName(key)}-${slot}`;
export const legacyPolicies = {
  'deny-gpu-instances': { logicalId: 'DenyGpuInstances', name: 'OrgForgeDenyGpuInstances', description: 'Deny GPU instance launches (opt-in example guardrail)' },
  'deny-unencrypted-s3-uploads': { logicalId: 'DenyUnencryptedS3', name: 'OrgForgeDenyUnencryptedS3', description: 'Deny S3 uploads without server-side encryption' },
} as const satisfies Record<LegacyScpName, { logicalId: string; name: string; description: string }>;
export function isOptionalPolicyName(name: string): boolean {
  return name.startsWith(SCP_CATALOG_PREFIX) || Object.values(legacyPolicies).some((p) => p.name === name);
}
