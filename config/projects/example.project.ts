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
      dns: { mode: 'shared', parentDomain: 'example.com' },
    },
    prod: {
      accountName: 'example-prod',
      enabled: true,
      email: 'aws+example-prod@example.com',
      dns: { mode: 'shared', parentDomain: 'example.com' },
    },
  },
  pipeline: { requireProductionApproval: true },
} satisfies ProjectConfig;
