import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { expect, test } from 'vitest';
import { boundedName } from '../lib/config/names.js';
import { organizationArtifactBucketName } from '../lib/infrastructure/organization-pipeline-stack.js';
import { AppReposStack } from '../lib/source/app-repos-stack.js';
import { projectStackName } from '../lib/management/org-forge-project-stack.js';
import { nativeContext } from './fixtures/native-context.js';

test('all derived physical names honor complete service limits at maximum supported inputs', () => {
  const project = 'p'.repeat(32); const org = 'o'.repeat(41);
  expect(organizationArtifactBucketName(org)).toMatch(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/);
  expect(projectStackName(project)).toMatch(/^[A-Za-z][A-Za-z0-9-]{0,127}$/);
});
test('normalization, boundary truncation and input-part boundaries cannot alias distinct raw identities', () => {
  for (const style of ['iam', 'logical', 's3', 'stage', 'ecr'] as const) {
    const a = boundedName('Prefix', ['foo-bar', 'x'.repeat(100)], 63, style);
    const b = boundedName('Prefix', ['foo.bar', 'x'.repeat(100)], 63, style);
    expect(a).not.toBe(b); expect(a.length).toBeLessThanOrEqual(63);
    expect(a).toMatch(/[a-f0-9]{12}$/);
    expect(boundedName('Prefix', ['a', 'bc'], 63, style)).not.toBe(boundedName('Prefix', ['ab', 'c'], 63, style));
    if (style === 'logical') expect(a).toMatch(/^[A-Za-z][A-Za-z0-9]*$/);
  }
});
test('application repository logical identities stay valid at maximum supported project key length', () => {
  const f = nativeContext(); const project = structuredClone(f.config.projects[0]);
  project.key = 'p'.repeat(40);
  const app = new App({ context: { '@aws-cdk/core:versionReporting': false } });
  const source = new AppReposStack(app, 'Source', { projects: [project] });
  const resources = Template.fromStack(source).findResources('AWS::CodeCommit::Repository');
  expect(Object.keys(resources)).toHaveLength(1);
  expect(Object.keys(resources)[0]).toMatch(/^[A-Za-z][A-Za-z0-9]{0,254}$/);
  expect(Object.values(resources)[0].Properties.RepositoryName).toBe('payments');
});
