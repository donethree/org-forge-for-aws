import type { OrganizationConfigInput } from '../lib/config/schema.js';

// Working copy for local runs. Placeholders only — replace with your own
// values (see organization.config.example.ts). Starts with NO projects:
// example.project.ts is documentation for copying only and is never
// provisioned unless you import it below.
const config = {
  organizationName: 'example-org',
  homeRegion: 'us-west-2',
  accountEmail: { domain: 'example.com', localPartPrefix: 'aws' },
  foundation: {
    orgInfra: { accountName: 'org-infra' },
    source: { accountName: 'source' },
    dns: { accountName: 'dns', enabled: true },
    images: { accountName: 'images', enabled: true },
  },
  identity: {
    enabled: true,
    identitySource: 'identity-center-directory',
    groups: ['OrgAdmins', 'Developers', 'ReleaseApprovers'],
    delegatedAdminAccount: 'org-infra',
    permissionSets: {
      OrganizationAdmin: { sessionHours: 1, policies: ['arn:aws:iam::aws:policy/AdministratorAccess'] },
      PlatformOperator: { sessionHours: 4, policies: ['arn:aws:iam::aws:policy/ReadOnlyAccess'] },
      CodeCommitDeveloper: { sessionHours: 8, policies: ['arn:aws:iam::aws:policy/AWSCodeCommitPowerUser'] },
      SandboxDeveloper: { sessionHours: 8, policies: ['arn:aws:iam::aws:policy/PowerUserAccess'] },
      EnvironmentReadOnly: { sessionHours: 8, policies: ['arn:aws:iam::aws:policy/ReadOnlyAccess'] },
      ReleaseApprover: { sessionHours: 4, policies: ['arn:aws:iam::aws:policy/AWSCodePipeline_ApproverAccess'] },
    },
  },
  dns: { parentDomains: ['example.com'], autoDelegateProjectZones: true },
  security: { scpGuardrails: true, requireReviewForSCPChanges: true, costProfile: 'minimal', extraScps: [] },
  billing: { alertEmails: ['aws-billing@example.com'] },
  projects: [],
} satisfies OrganizationConfigInput;

export default config;
