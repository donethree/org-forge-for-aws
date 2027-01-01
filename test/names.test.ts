import { expect, test } from 'vitest';
import { boundedName } from '../lib/config/names.js';
import { organizationArtifactBucketName } from '../lib/infrastructure/organization-pipeline-stack.js';
import { projectStackName } from '../lib/management/org-forge-project-stack.js';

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
