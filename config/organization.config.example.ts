import type { OrganizationConfigInput } from '../lib/config/schema.js';

// Starter configuration. Placeholders only — replace every value with
// your own naming, email domain, region, and projects. Copy this file to
// config/organization.config.ts and never commit real IDs here (there are
// none: AWS-assigned identifiers live in organization.generated.ts).
const config = {
  organizationName: 'example-org',
  homeRegion: 'us-west-2',
  accountEmail: { domain: 'example.com', localPartPrefix: 'aws' },
  foundation: {
    orgInfra: { accountName: 'org-infra' },
    source: { accountName: 'source' },
    dns: { accountName: 'dns', enabled: true },
  },
  identity: {
    enabled: true,
    permissions: { diagnostics: { enabled: false } },
    identitySource: 'identity-center-directory',
    groups: ['OrgAdmins', 'Developers', 'ReleaseApprovers'],
    delegatedAdminAccount: 'org-infra',
    permissionSets: {
      OrganizationAdmin: { sessionHours: 1, policies: ['arn:aws:iam::aws:policy/AdministratorAccess'] },
      PlatformOperator: { sessionHours: 4, policies: ['arn:aws:iam::aws:policy/ReadOnlyAccess'] },
      CodeCommitDeveloper: { sessionHours: 8, policies: [] },
      SandboxDeveloper: { sessionHours: 8, policies: ['arn:aws:iam::aws:policy/PowerUserAccess'] },
      EnvironmentReadOnly: { sessionHours: 8, policies: ['arn:aws:iam::aws:policy/ReadOnlyAccess'] },
      ReleaseApprover: { sessionHours: 4, policies: ['arn:aws:iam::aws:policy/AWSCodePipelineApproverAccess'] },
    },
  },
  dns: { parentDomains: ['example.com'] },
  security: { scpGuardrails: true, requireReviewForSCPChanges: true, costProfile: 'minimal', extraScps: [] },
  billing: { alertEmails: ['aws-billing@example.com'] },
  // A project may optionally register an already-installed pipeline:
  // pipelineDiagnostics: { pipelines: [{ name: 'actual-pipeline-name', stackName: 'ActualPipelineStack' }] }
  // Add this inside that project's entry, with diagnostics enabled. Account IDs
  // and exact build log groups are discovered by the organization pipeline.
  projects: [],
  importedAccounts: [],
} satisfies OrganizationConfigInput;

export default config;
