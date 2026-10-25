import type { ProjectConfig } from '../../lib/config/schema.js';

// Copy to config/projects/<key>.project.ts and import it in
// config/organization.config.ts. Placeholders only — no real domains.
export const exampleProject = {
  key: 'example',
  repository: 'example',
  environments: {
    beta: {
      accountName: 'example-beta',
      enabled: true,
      email: 'aws+example-beta@example.com',
      // Exact role paths/names created by your app CDK, e.g. service-role/AppExecutionRole.
      runtimePullRoleNames: [],
    },
    prod: {
      accountName: 'example-prod',
      enabled: true,
      email: 'aws+example-prod@example.com',
      runtimePullRoleNames: [],
    },
  },
  pipeline: { requireProductionApproval: true },
} satisfies ProjectConfig;
