import { App } from 'aws-cdk-lib';
import { expect, test } from 'vitest';
import example from '../config/organization.config.example.js';
import { OrgForgeBillingStack } from '../lib/management/org-forge-billing-stack.js';
import { OrgForgeBootstrapStack } from '../lib/management/org-forge-bootstrap-stack.js';
import { OrgForgeFoundationStack } from '../lib/management/org-forge-foundation-stack.js';
import { OrgForgePoliciesStack } from '../lib/management/org-forge-policies-stack.js';
import { OrgForgeProjectStack } from '../lib/management/org-forge-project-stack.js';
import type { OrganizationConfig } from '../lib/config/schema.js';

const config = example as unknown as OrganizationConfig;

function template(build: (app: App) => unknown): Record<string, unknown> {
  const app = new App({ context: { '@aws-cdk/core:versionReporting': false } });
  const unit = build(app) as { artifactId: string };
  const assembly = app.synth();
  return (assembly.getStackArtifact(unit.artifactId) as unknown as { template: Record<string, unknown> }).template;
}

test('management stacks synthesize without CDKToolkit bootstrap requirements', () => {
  const templates: Record<string, unknown>[] = [
    template((app) => new OrgForgeBootstrapStack(app, 'B', { config, rootId: 'r-ab12' })),
    template((app) => new OrgForgeBillingStack(app, 'G', { alertEmails: ['a@example.com'], thresholdsUsd: [1, 10] })),
    template((app) => new OrgForgePoliciesStack(app, 'P', { rootId: 'r-ab12', baselineStrategy: 'create' })),
    template((app) => new OrgForgeProjectStack(app, 'J', { project: config.projects[0], applicationsOuId: 'ou-a1' })),
    template((app) => new OrgForgeFoundationStack(app, 'F', { config, infrastructureOuId: 'ou-i1' })),
  ];
  for (const t of templates) {
    expect(JSON.stringify(t)).not.toContain('BootstrapVersion');
    expect(t.Rules).toBeUndefined();
    expect(JSON.stringify(t)).not.toContain('"aws:assets"');
    expect(JSON.stringify(t)).not.toContain('cdk:asset');
  }
});
