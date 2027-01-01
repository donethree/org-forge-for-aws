import type { OrganizationConfigInput } from '../lib/config/schema.js';

// Working copy for local runs. Placeholders only — replace with your own
// values (see organization.config.example.ts). Starts with NO projects.
const config = {
  organizationName: 'example-org',
  homeRegion: 'us-west-2',
  accountEmail: { domain: 'example.com', localPartPrefix: 'aws' },
  foundation: {
    orgInfra: { accountName: 'org-infra' },
    dns: { accountName: 'dns', enabled: true },
  },
  identity: {
    enabled: true,
    identitySource: 'identity-center-directory',
    groups: ['OrgAdmins', 'ReleaseApprovers'],
    delegatedAdminAccount: 'org-infra',
    permissionSets: {
      OrganizationAdmin: { sessionHours: 1, policies: ['arn:aws:iam::aws:policy/AdministratorAccess'] },
      PlatformOperator: { sessionHours: 4, policies: ['arn:aws:iam::aws:policy/ReadOnlyAccess'] },
      ReleaseApprover: { sessionHours: 4, policies: ['arn:aws:iam::aws:policy/AWSCodePipelineApproverAccess'] },
    },
  },
  dns: { parentDomains: ['example.com'] },
  security: { scpGuardrails: true, requireReviewForSCPChanges: true, costProfile: 'minimal', scps: [] },
  audit: { cloudTrail: { enabled: true, retentionDays: 180 } },
  billing: { alertEmails: ['aws-billing@example.com'] },
  projects: [],
} satisfies OrganizationConfigInput;

export default config;
