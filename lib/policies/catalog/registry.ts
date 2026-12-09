import { GPU_INSTANCES_SCP, S3_ENCRYPTION_SCP } from '../scp-content.js';
import { regionScpId, scpScopes, type ScpControlId, type ScpScope, type ScpSelection } from './contracts.js';

export type DenyStatement = { Sid: string; Effect: 'Deny'; Resource: string | readonly string[];
  Condition?: Readonly<Record<string, Readonly<Record<string, string | readonly string[]>>>> } &
  ({ Action: readonly string[]; NotAction?: never } | { Action?: never; NotAction: readonly string[] });
export interface ScpDescription {
  id: ScpControlId;
  scopes: readonly ScpScope[];
  parameters: readonly string[];
  coverage: string;
  limitations: string;
  prerequisites: string;
  references: readonly string[];
}
const ec2 = 'https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazonec2.html';
const descriptions: Record<ScpControlId, Omit<ScpDescription, 'id' | 'scopes'>> = {
  'deny-gpu-instances': { parameters: [], coverage: 'Deny RunInstances for the legacy accelerator instance families.',
    limitations: 'Launch only; not a cost cap or a prohibition on every accelerator.', prerequisites: 'Verify workload instance requirements.', references: [ec2] },
  'deny-unencrypted-s3-uploads': { parameters: [], coverage: 'Require an explicit AES256 or aws:kms header for PutObject.',
    limitations: 'Can deny bucket-default encryption, multipart workflows and DSSE-KMS; not a check of stored encryption.',
    prerequisites: 'Verify legitimate upload methods, including artifact and log delivery.',
    references: ['https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazons3.html'] },
  'identity.deny-iam-user-create': { parameters: [], coverage: 'Deny IAM CreateUser.',
    limitations: 'Does not affect existing users or revoke credentials.', prerequisites: 'Verify provisioning does not require IAM users.',
    references: ['https://docs.aws.amazon.com/service-authorization/latest/reference/list_awsidentityandaccessmanagementiam.html'] },
  [regionScpId]: { parameters: ['allowedRegions'], coverage: 'Deny requests to endpoints outside the specified Regions except reviewed global APIs.',
    limitations: 'Not data residency; does not exempt all services with global endpoints or their regional dependencies.',
    prerequisites: 'Include required deployment, home and workload Regions; use regional STS and check global/edge dependencies.',
    references: ['https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_condition-keys.html#condition-keys-requestedregion',
      'https://docs.aws.amazon.com/general/latest/gr/rande.html',
      'https://github.com/aws-samples/service-control-policy-examples/tree/fa87634990e6c4f8af744e7041520a8ee582011d/Region-controls'] },
};
export function describeScp(id: ScpControlId): ScpDescription { return { id, scopes: scpScopes[id], ...descriptions[id] }; }
export function listScps(): readonly ScpDescription[] { return (Object.keys(descriptions) as ScpControlId[]).map(describeScp); }

// These namespaces use global endpoints. Regional STS, KMS, ACM and Route 53 Resolver are not exempt.
const globalActions = ['cloudfront:*', 'iam:*', 'organizations:*', 'route53:*'] as const;
export function renderScp(selection: ScpSelection): readonly DenyStatement[] {
  switch (selection) {
    case 'deny-gpu-instances': return GPU_INSTANCES_SCP.Statement;
    case 'deny-unencrypted-s3-uploads': return S3_ENCRYPTION_SCP.Statement;
    case 'identity.deny-iam-user-create': return [{ Sid: 'DenyIamUserCreation', Effect: 'Deny', Action: ['iam:CreateUser'], Resource: '*' }];
    default: return [{ Sid: 'DenyRequestsOutsideAllowedRegions', Effect: 'Deny', Resource: '*', NotAction: globalActions,
      Condition: { StringNotEquals: { 'aws:RequestedRegion': [...selection.allowedRegions].sort() } } }];
  }
}
