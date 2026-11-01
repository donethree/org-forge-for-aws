import { expect, test } from 'vitest';
import { renderToolkitTemplate, type ToolkitSpec } from '../lib/bootstrap/toolkit-template.js';
import { ensureToolkit } from '../lib/bootstrap/toolkit-deployment.js';
import type { CfnTemplate, OwnedStackSnapshot } from '../lib/inventory/types.js';

const spec: ToolkitSpec = { installationId: 'org-forge:111111111111:o-example', accountId: '222222222222', region: 'us-west-2',
  stackName: 'CDKToolkit', qualifier: 'hnb659fds', trustedRoleArns: ['arn:aws:iam::222222222222:role/OrganizationAccountAccessRole',
    'arn:aws:iam::222222222222:role/OrgForgeDeployBuildRole'], executionPolicyArns: ['arn:aws:iam::aws:policy/AdministratorAccess'], active: true };

function fixture() {
  let native: OwnedStackSnapshot | null = null; const writes: CfnTemplate[] = [];
  const deps = { allowCreate: true, async read() { return structuredClone(native); }, async deploy(_spec: ToolkitSpec, template: CfnTemplate) {
    writes.push(template); native = { stackName: spec.stackName, stackId: `arn:aws:cloudformation:us-west-2:222222222222:stack/CDKToolkit/fixture`,
      status: 'CREATE_COMPLETE', template, outputs: { BootstrapVersion: '32', BucketName: 'cdk-hnb659fds-assets-222222222222-us-west-2',
        BucketDomainName: 'cdk-hnb659fds-assets-222222222222-us-west-2.s3.us-west-2.amazonaws.com', ImageRepositoryName: 'cdk-hnb659fds-container-assets-222222222222-us-west-2' },
      physicalIds: Object.fromEntries(Object.entries(template.Resources).map(([id, r]) => [id, String(r.Properties?.RoleName ?? r.Properties?.BucketName ?? r.Properties?.RepositoryName ?? r.Properties?.Name ?? id)])),
      tags: { 'org-forge:installation': spec.installationId } };
  } };
  return { deps, writes, set(value: OwnedStackSnapshot) { native = value; }, get: () => native! };
}

test('approved modern bootstrap has v32 stores, standard synthesizer role identities and exact caller trust', () => {
  const template = renderToolkitTemplate(spec); const resources = Object.values(template.Resources);
  expect(resources.filter((r) => r.Type === 'AWS::S3::Bucket')).toHaveLength(1);
  expect(resources.filter((r) => r.Type === 'AWS::ECR::Repository')).toHaveLength(1);
  expect(resources.filter((r) => r.Type === 'AWS::IAM::Role')).toHaveLength(5);
  expect(resources.find((r) => r.Type === 'AWS::SSM::Parameter')?.Properties).toMatchObject({ Name: '/cdk-bootstrap/hnb659fds/version', Value: '32' });
  for (const role of resources.filter((r) => r.Type === 'AWS::IAM::Role')) {
    expect(JSON.stringify(role.Properties!.RoleName)).toContain('cdk-hnb659fds-');
    if (!JSON.stringify(role.Properties!.AssumeRolePolicyDocument).includes('cloudformation.amazonaws.com')) {
      const doc = role.Properties!.AssumeRolePolicyDocument as any;
      expect(doc.Statement).toEqual([{ Effect: 'Allow', Action: ['sts:AssumeRole', 'sts:TagSession'], Principal: { AWS: 'arn:aws:iam::222222222222:root' },
        Condition: { ArnEquals: { 'aws:PrincipalArn': spec.trustedRoleArns }, Null: { 'sts:ExternalId': 'true' } } }]);
    }
  }
  expect(Buffer.byteLength(JSON.stringify(template))).toBeLessThanOrEqual(51_200);
  expect(() => renderToolkitTemplate({ ...spec, executionPolicyArns: [] })).toThrow(/execution|polic/i);
});

test('native toolkit creation is tagged, verified and repeatable without any AWS CLI bootstrap', async () => {
  const f = fixture();
  expect(await ensureToolkit(f.deps, spec)).toBe('created');
  expect(await ensureToolkit(f.deps, spec)).toBe('unchanged');
  expect(f.writes).toHaveLength(1);
});

test('a verified owned toolkit can update explicit trust without replacing bootstrap role/store identities', async () => {
  const f = fixture(); await ensureToolkit(f.deps, spec);
  const ids = { ...f.get().physicalIds };
  expect(await ensureToolkit({ ...f.deps, allowCreate: false }, { ...spec,
    trustedRoleArns: [...spec.trustedRoleArns, 'arn:aws:iam::222222222222:role/OrgForgePipelineSelfMutationRole'] })).toBe('updated');
  expect(f.get().physicalIds).toEqual(ids); expect(f.writes).toHaveLength(2);
});

test.each(['missing-owned', 'foreign-account', 'foreign-owner', 'wrong-qualifier', 'wrong-version', 'in-progress', 'wrong-physical', 'wrong-output'] as const)('native toolkit refuses %s before mutation', async (damage) => {
  const f = fixture(); await ensureToolkit(f.deps, spec); f.writes.length = 0;
  if (damage === 'missing-owned') {
    await expect(ensureToolkit({ ...f.deps, allowCreate: false, async read() { return null; } }, spec)).rejects.toThrow(/missing|owned|recover/i);
  } else {
    const native = structuredClone(f.get());
    if (damage === 'foreign-account') native.stackId = native.stackId.replace('222222222222', '999999999999');
    if (damage === 'foreign-owner') native.tags['org-forge:installation'] = 'other';
    if (damage === 'wrong-qualifier') Object.values(native.template.Resources).find((r) => r.Type === 'AWS::SSM::Parameter')!.Properties!.Name = '/cdk-bootstrap/other/version';
    if (damage === 'wrong-version') native.outputs.BootstrapVersion = '1';
    if (damage === 'in-progress') native.status = 'UPDATE_IN_PROGRESS';
    if (damage === 'wrong-physical') native.physicalIds.FilePublishingRole = 'unrelated-role';
    if (damage === 'wrong-output') native.outputs.BucketName = 'unrelated-bucket';
    f.set(native);
    await expect(ensureToolkit(f.deps, spec)).rejects.toThrow(/toolkit|bootstrap|owner|version|recover/i);
  }
  expect(f.writes).toEqual([]);
});
