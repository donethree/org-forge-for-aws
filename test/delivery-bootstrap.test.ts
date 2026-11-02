import { App, CfnResource, DefaultStackSynthesizer, Stack } from 'aws-cdk-lib';
import { Asset } from 'aws-cdk-lib/aws-s3-assets';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { projectToolkitSpecs, projectExecutionPolicies } from '../lib/project-delivery/bootstrap-profile.js';
import { renderToolkitTemplate } from '../lib/bootstrap/toolkit-template.js';
import { ensureToolkit } from '../lib/bootstrap/toolkit-deployment.js';
import type { OwnedStackSnapshot } from '../lib/inventory/types.js';
import { deliveryFixture } from './fixtures/delivery.js';
import { deliveryAuthorizationDigest } from '../lib/project-delivery/contract.js';
import { deliveryNames } from '../lib/project-delivery/names.js';
import { trustAllows, effectiveAllow } from './fixtures/authorization.js';
import { projectBoundaryStatements } from '../lib/project-delivery/permissions.js';

test('project profiles cover every source support/member region with exact modern toolkit identities and a bounded source execution policy', () => {
  const { contract: c } = deliveryFixture(); const specs = projectToolkitSpecs(c);
  const source = specs.filter((s) => s.accountId === '333333333333');
  expect(source.map((s) => s.region).sort()).toEqual(['eu-west-1', 'us-east-1', 'us-west-2']);
  const expected = [c.bootstrap, ...Object.values(c.members).map((m) => m.bootstrap)].flatMap((toolkits) => Object.values(toolkits));
  expect(specs).toHaveLength(expected.length);
  for (const spec of specs) {
    const t = renderToolkitTemplate(spec); const r = t.Resources;
    expect(r.StagingBucket.Properties!.BucketName).toBe(`cdk-${spec.qualifier}-assets-${spec.accountId}-${spec.region}`);
    expect(r.CdkBootstrapVersion.Properties).toMatchObject({ Name: `/cdk-bootstrap/${spec.qualifier}/version`, Value: '32' });
    for (const [id, role] of Object.entries(r).filter(([, v]) => v.Type === 'AWS::IAM::Role')) {
      expect(role.Properties!.Tags).toContainEqual({ Key: 'org-forge:authorization-revision', Value: deliveryAuthorizationDigest(c) });
      expect(role.Properties!.Tags).toContainEqual({ Key: 'org-forge:toolkit-role', Value: ({ FilePublishingRole: 'file', ImagePublishingRole: 'image', DeploymentActionRole: 'deploy', LookupRole: 'lookup', CloudFormationExecutionRole: 'cfn-exec' } as any)[id] });
      if (spec.accountId === '333333333333') expect(role.Properties!.PermissionsBoundary).toBe(c.boundaryArn);
    }
    const execution = r.CloudFormationExecutionRole.Properties!;
    if (spec.accountId === '333333333333') {
      expect(execution.ManagedPolicyArns).not.toContain('arn:aws:iam::aws:policy/AdministratorAccess');
      expect(() => renderToolkitTemplate({ ...spec, executionPolicyArns: ['arn:aws:iam::aws:policy/AdministratorAccess'] })).toThrow(/source|bounded|execution/i);
    } else expect(execution.ManagedPolicyArns).toEqual(['arn:aws:iam::aws:policy/AdministratorAccess']);
    expect(Buffer.byteLength(JSON.stringify(t))).toBeLessThanOrEqual(51200);
  }
  const policies = projectExecutionPolicies(c);
  expect(policies.length).toBeGreaterThan(1);
  for (const p of policies) {
    expect(JSON.stringify(p.document).length).toBeLessThanOrEqual(6144);
    expect(p.arn).toMatch(/^arn:aws:iam::333333333333:policy\/OfD[a-f0-9]{12}-SourceExecution-\d+$/);
  }
  expect(source[0].executionPolicyArns).toEqual(policies.map((p) => p.arn));
});

test('actual toolkit trust admits only this project source runtime/author/initializer paths and intended platform roles', () => {
  const { contract: c } = deliveryFixture(); const other = deliveryFixture('other').contract;
  const n = deliveryNames(c.installationId, c.projectKey);
  for (const spec of projectToolkitSpecs(c)) {
    const t = renderToolkitTemplate(spec);
    const trust = t.Resources.DeploymentActionRole.Properties!.AssumeRolePolicyDocument;
    expect(trustAllows(trust, `arn:aws:iam::333333333333:role/${c.pipeline.stackPrefix}SelfMutation`)).toBe(true);
    expect(trustAllows(trust, `arn:aws:iam::333333333333:role/${n.initializerRoleName}`)).toBe(true);
    expect(trustAllows(trust, `arn:aws:iam::333333333333:role/${other.pipeline.stackPrefix}SelfMutation`)).toBe(false);
    expect(trustAllows(trust, `arn:aws:iam::888888888888:role/${n.authorBridgeRoleName}`)).toBe(false);
  }
});

test('source image publishing remains bounded to this exact bootstrap repository and no default/foreign repository', () => {
  const { contract: c } = deliveryFixture(); const spec = projectToolkitSpecs(c).find((s) => s.accountId === c.source.accountId && s.region === 'us-west-2')!;
  const t = renderToolkitTemplate(spec);
  const statements = (t.Resources.ImagePublishingRoleDefaultPolicy.Properties!.PolicyDocument as any).Statement;
  const boundary = projectBoundaryStatements(c, true).map((s) => s.toStatementJson());
  const context = { 'aws:RequestedRegion': 'us-west-2' };
  expect(effectiveAllow(statements, boundary, 'ecr:GetAuthorizationToken', '*', context)).toBe(true);
  const arn = `arn:aws:ecr:us-west-2:333333333333:repository/${c.bootstrap['us-west-2'].imageRepositoryName}`;
  expect(effectiveAllow(statements, boundary, 'ecr:PutImage', arn, context)).toBe(true);
  expect(effectiveAllow(statements, boundary, 'ecr:PutImage', arn.replace(spec.qualifier, 'hnb659fds'), context)).toBe(false);
});

test('source file publishing can inspect encryption and upload only its scoped staging objects', () => {
  const { contract: c } = deliveryFixture(); const spec = projectToolkitSpecs(c).find((s) => s.accountId === c.source.accountId && s.region === 'us-west-2')!;
  const statements = (renderToolkitTemplate(spec).Resources.FilePublishingRoleDefaultPolicy.Properties!.PolicyDocument as any).Statement;
  const boundary = projectBoundaryStatements(c, true).map((s) => s.toStatementJson());
  const context = { 'aws:RequestedRegion': 'us-west-2', 'aws:ResourceAccount': c.source.accountId };
  const bucket = `arn:aws:s3:::${c.bootstrap['us-west-2'].bucketName}`;
  expect(effectiveAllow(statements, boundary, 's3:GetEncryptionConfiguration', bucket, context)).toBe(true);
  expect(effectiveAllow(statements, boundary, 's3:PutObject', bucket + '/asset.zip', context)).toBe(true);
  expect(effectiveAllow(statements, boundary, 's3:PutBucketPolicy', bucket, context)).toBe(false);
});

test('member deploy roles receive only the project source artifact path and member Lambda ECR consumption is account/region fenced', () => {
  const { contract: c } = deliveryFixture();
  const spec = projectToolkitSpecs(c).find((s) => s.accountId === '666666666666' && s.region === 'eu-west-1')!;
  const t = renderToolkitTemplate(spec);
  const role = t.Resources.DeploymentActionRole.Properties!;
  expect(JSON.stringify(role.Policies)).toContain(`arn:aws:s3:::${c.pipeline.stackPrefix.toLowerCase()}*`);
  expect(JSON.stringify(role.Policies)).not.toContain('arn:aws:s3:::*');
  const policy: any = t.Resources.ContainerAssetsRepository.Properties!.RepositoryPolicyText;
  expect(policy.Statement[0]).toMatchObject({ Principal: { Service: 'lambda.amazonaws.com' },
    Condition: { StringEquals: { 'aws:SourceAccount': '666666666666' }, ArnLike: { 'aws:SourceArn': 'arn:aws:lambda:eu-west-1:666666666666:function:*' } } });
});

test('delivery disable fences member assumption without deleting runtime Lambda access to retained bootstrap image assets', () => {
  const { contract: c } = deliveryFixture();
  const spec = projectToolkitSpecs({ ...c, state: 'inactive' }).find((s) => s.accountId === '666666666666')!;
  const t = renderToolkitTemplate(spec);
  expect(t.Resources.ContainerAssetsRepository.Properties!.RepositoryPolicyText).toBeTruthy();
  expect(trustAllows(t.Resources.DeploymentActionRole.Properties!.AssumeRolePolicyDocument, `arn:aws:iam::333333333333:role/${c.pipeline.stackPrefix}Deploy`)).toBe(false);
});

test('native project toolkit repeat is unchanged and a reviewed epoch/trust repair preserves physical roles/stores', async () => {
  const { contract: c } = deliveryFixture();
  const spec = projectToolkitSpecs(c).find((s) => s.accountId === c.source.accountId && s.region === 'us-west-2')!;
  let native: OwnedStackSnapshot | null = null; let writes = 0;
  const deps = { allowCreate: true, async read() { return structuredClone(native); }, async deploy(_spec: typeof spec, template: any) {
    writes++;
    native = { stackName: spec.stackName, stackId: `arn:aws:cloudformation:us-west-2:333333333333:stack/${spec.stackName}/fixture`, status: 'UPDATE_COMPLETE', template,
      tags: { 'org-forge:installation': c.installationId }, outputs: { BootstrapVersion: '32', BucketName: c.bootstrap['us-west-2'].bucketName, ImageRepositoryName: c.bootstrap['us-west-2'].imageRepositoryName },
      physicalIds: Object.fromEntries(Object.entries(template.Resources).map(([id, r]: any) => [id, String(r.Properties?.RoleName ?? r.Properties?.BucketName ?? r.Properties?.RepositoryName ?? r.Properties?.Name ?? id)])) };
  } };
  expect(await ensureToolkit(deps, spec)).toBe('created');
  expect(await ensureToolkit({ ...deps, allowCreate: false }, spec)).toBe('unchanged');
  const ids = structuredClone(native!.physicalIds);
  const next = { ...spec, projectProfile: { ...spec.projectProfile!, authorizationRevision: 'f'.repeat(64) } };
  expect(await ensureToolkit({ ...deps, allowCreate: false }, next)).toBe('updated');
  expect(native!.physicalIds).toEqual(ids); expect(writes).toBe(2);
});

test('discovered DefaultStackSynthesizer asset assembly resolves the same qualifier, publishing role and bucket', () => {
  const dir = mkdtempSync(join(tmpdir(), 'org-forge-project-bootstrap-'));
  try {
    const { contract: c } = deliveryFixture(); const t = c.bootstrap['us-west-2'];
    const path = join(dir, 'fixture.txt'); writeFileSync(path, 'synthetic asset bytes');
    const app = new App({ outdir: join(dir, 'assembly'), context: { '@aws-cdk/core:versionReporting': false } });
    const stack = new Stack(app, c.pipeline.stackName, { env: { account: c.source.accountId, region: c.source.homeRegion }, synthesizer: new DefaultStackSynthesizer({ qualifier: t.qualifier }) });
    new Asset(stack, 'SyntheticAsset', { path });
    new CfnResource(stack, 'Marker', { type: 'AWS::Logs::LogGroup', properties: { LogGroupName: `/aws/codebuild/${c.pipeline.stackPrefix}Synthetic` } });
    const assembly = app.synth();
    const manifest = assembly.getStackArtifact(stack.artifactId).manifest;
    const resolvePartition = (v: string) => v.replace('${AWS::Partition}', 'aws');
    expect(resolvePartition((manifest.properties as any).assumeRoleArn)).toBe(t.deployRoleArn);
    expect(resolvePartition((manifest.properties as any).cloudFormationExecutionRoleArn)).toBe(t.cfnExecutionRoleArn);
    const assets = JSON.parse(readFileSync(join(assembly.directory, `${stack.artifactId}.assets.json`), 'utf8'));
    const destinations = Object.values(assets.files).flatMap((a: any) => Object.values(a.destinations)) as any[];
    expect(destinations.every((d) => d.bucketName === t.bucketName && resolvePartition(d.assumeRoleArn) === t.fileRoleArn)).toBe(true);
  } finally { rmSync(dir, { recursive: true }); }
});
