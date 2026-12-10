import { GPU_INSTANCES_SCP, S3_ENCRYPTION_SCP } from '../scp-content.js';
import { regionScpId, scpScopes, type ScpControlId, type ScpScope, type ScpSelection } from './contracts.js';
import { additionalFixedControls, type AdditionalFixedScpId } from './fixed-controls.js';
import { ec2Instance, ec2Reference, instanceTypesScpId } from './workload-controls.js';
import { scopedControls, type ScopedScpId } from './scoped-controls.js';
import { advancedControls, globalEndpointActions, type AdvancedScpId } from './advanced-controls.js';

type ResourceList = string | readonly string[];
export type DenyStatement = { Sid: string; Effect: 'Deny';
  Condition?: Readonly<Record<string, Readonly<Record<string, string | readonly string[]>>>> } &
  ({ Action: readonly string[]; NotAction?: never } | { Action?: never; NotAction: readonly string[] }) &
  ({ Resource: ResourceList; NotResource?: never } | { Resource?: never; NotResource: ResourceList });
export interface ScpDescription {
  id: ScpControlId;
  scopes: readonly ScpScope[];
  parameters: readonly string[];
  coverage: string;
  limitations: string;
  prerequisites: string;
  references: readonly string[];
}
const iam = 'https://docs.aws.amazon.com/service-authorization/latest/reference/list_awsidentityandaccessmanagementiam.html';
const descriptions: Record<Exclude<ScpControlId, AdditionalFixedScpId | ScopedScpId | AdvancedScpId>, Omit<ScpDescription, 'id' | 'scopes'>> = {
  'deny-gpu-instances': { parameters: [], coverage: 'Deny RunInstances for the legacy accelerator instance families.',
    limitations: 'Launch only; not a cost cap or a prohibition on every accelerator.', prerequisites: 'Verify workload instance requirements.', references: [ec2Reference] },
  'deny-unencrypted-s3-uploads': { parameters: [], coverage: 'Require an explicit AES256 or aws:kms header for PutObject.',
    limitations: 'Can deny bucket-default encryption, multipart workflows and DSSE-KMS; not a check of stored encryption.',
    prerequisites: 'Verify legitimate upload methods, including artifact and log delivery.',
    references: ['https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazons3.html'] },
  'identity.deny-iam-user-create': { parameters: [], coverage: 'Deny IAM CreateUser.',
    limitations: 'Does not affect existing users or revoke credentials.', prerequisites: 'Verify provisioning does not require IAM users.', references: [iam] },
  'identity.deny-long-lived-credentials': { parameters: [], coverage: 'Deny IAM credential creation, certificate and SSH key uploads, and administrative password and service-specific credential resets.',
    limitations: 'Does not revoke existing credentials or deny deletion, deactivation, self-service password changes, or reactivation.',
    prerequisites: 'Plan alternatives for provisioning and rotation workflows that issue credentials or reset passwords.', references: [iam] },
  'organization.restrict-region-opt-in': { parameters: [], coverage: 'Deny AWS Account Management EnableRegion and DisableRegion.',
    limitations: 'Does not change which Regions are enabled, restrict API endpoints, or deny Region status reads.',
    prerequisites: 'Keep a Region administration path outside the affected principals, including for delegated administration.',
    references: ['https://docs.aws.amazon.com/service-authorization/latest/reference/list_awsaccountmanagement.html'] },
  [regionScpId]: { parameters: ['allowedRegions'], coverage: 'Deny requests to endpoints outside the specified Regions except reviewed global APIs.',
    limitations: 'Not data residency; does not exempt all services with global endpoints or their regional dependencies.',
    prerequisites: 'Include required deployment, home and workload Regions; use regional STS and check global/edge dependencies.',
    references: ['https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_condition-keys.html#condition-keys-requestedregion',
      'https://docs.aws.amazon.com/general/latest/gr/rande.html',
      'https://github.com/aws-samples/service-control-policy-examples/tree/fa87634990e6c4f8af744e7041520a8ee582011d/Region-controls'] },
  [instanceTypesScpId]: { parameters: ['allowedInstanceTypes'], coverage: 'Deny RunInstances for instance types outside the allowlist.',
    limitations: 'Matches exact types or family.* patterns; not a restriction on every launch API, tenancy, or existing instances.',
    prerequisites: 'Include the type families used by affected workloads.', references: [ec2Reference] },
};
function isAdditionalFixed(id: ScpControlId): id is AdditionalFixedScpId { return Object.hasOwn(additionalFixedControls, id); }
const parameterizedControls = [...scopedControls, ...advancedControls];
const parameterizedById = new Map<ScpControlId, typeof parameterizedControls[number]>(parameterizedControls.map((control) => [control.id, control]));
export function describeScp(id: ScpControlId): ScpDescription {
  const scope = { id, scopes: scpScopes[id] };
  const parameterized = parameterizedById.get(id);
  if (parameterized) return { ...scope, ...parameterized.description };
  if (!isAdditionalFixed(id)) return { ...scope, ...descriptions[id as keyof typeof descriptions] };
  const { coverage, limitations, prerequisites, references } = additionalFixedControls[id];
  return { ...scope, parameters: [], coverage, limitations, prerequisites, references };
}
export function listScps(): readonly ScpDescription[] { return (Object.keys(scpScopes) as ScpControlId[]).map(describeScp); }

export function renderScp(selection: ScpSelection): readonly DenyStatement[] {
  if (typeof selection === 'string' && isAdditionalFixed(selection)) return additionalFixedControls[selection].statements;
  switch (selection) {
    case 'deny-gpu-instances': return GPU_INSTANCES_SCP.Statement;
    case 'deny-unencrypted-s3-uploads': return S3_ENCRYPTION_SCP.Statement;
    case 'identity.deny-iam-user-create': return [{ Sid: 'DenyIamUserCreation', Effect: 'Deny', Action: ['iam:CreateUser'], Resource: '*' }];
    case 'identity.deny-long-lived-credentials': return [{ Sid: 'DenyLongLivedCredentialIssuance', Effect: 'Deny', Resource: '*',
      Action: ['iam:CreateAccessKey', 'iam:CreateLoginProfile', 'iam:CreateServiceSpecificCredential',
        'iam:ResetServiceSpecificCredential', 'iam:UpdateLoginProfile', 'iam:UploadSSHPublicKey', 'iam:UploadSigningCertificate'] }];
    case 'organization.restrict-region-opt-in': return [{ Sid: 'DenyRegionOptInChanges', Effect: 'Deny', Resource: '*',
      Action: ['account:DisableRegion', 'account:EnableRegion'] }];
  }
  if (typeof selection === 'string') throw new Error(`Unknown SCP selection: ${selection}`);
  switch (selection.id) {
    case regionScpId: return [{ Sid: 'DenyRequestsOutsideAllowedRegions', Effect: 'Deny', Resource: '*', NotAction: globalEndpointActions,
      Condition: { StringNotEquals: { 'aws:RequestedRegion': [...selection.allowedRegions].sort() } } }];
    case instanceTypesScpId: return [{ Sid: 'DenyUnapprovedInstanceTypes', Effect: 'Deny', Action: ['ec2:RunInstances'],
      Resource: ec2Instance, Condition: { StringNotLike: { 'ec2:InstanceType': [...selection.allowedInstanceTypes].sort() } } }];
    default: {
      const parameterized = parameterizedById.get(selection.id);
      if (!parameterized) throw new Error(`Unknown parameterized SCP selection: ${selection.id}`);
      return parameterized.render(selection);
    }
  }
}
