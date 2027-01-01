import type { OrganizationConfigInput } from '../../lib/config/schema.js';

// Synthetic data for safety regressions, not an application or a shipped starter project.
const config = {
  organizationName: 'example-org', homeRegion: 'us-west-2',
  accountEmail: { domain: 'example.com', localPartPrefix: 'aws' },
  foundation: { orgInfra: { accountName: 'org-infra' }, dns: { accountName: 'dns', enabled: true } },
  identity: {
    enabled: true, identitySource: 'identity-center-directory', groups: ['OrgAdmins', 'ReleaseApprovers'], delegatedAdminAccount: 'org-infra',
    permissionSets: {
      OrganizationAdmin: { sessionHours: 1, policies: ['arn:aws:iam::aws:policy/AdministratorAccess'] },
      PlatformOperator: { sessionHours: 4, policies: ['arn:aws:iam::aws:policy/ReadOnlyAccess'] },
      ReleaseApprover: { sessionHours: 4, policies: ['arn:aws:iam::aws:policy/AWSCodePipelineApproverAccess'] },
    },
  },
  dns: { parentDomains: ['example.com'] },
  security: { scpGuardrails: true, requireReviewForSCPChanges: true, costProfile: 'minimal', scps: [] },
  audit: { cloudTrail: { enabled: false } },
  billing: { alertEmails: ['aws-billing@example.com'] },
  projects: [{ key: 'example', templateVersion: '1.0', scps: [], environments: {
    beta: { accountName: 'example-beta', email: 'aws+example-beta@example.com', enabled: true },
    prod: { accountName: 'example-prod', email: 'aws+example-prod@example.com', enabled: true },
  } }],
} satisfies OrganizationConfigInput;

export default config;
