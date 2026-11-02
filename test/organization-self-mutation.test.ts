import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { App } from 'aws-cdk-lib';
import { expect, test } from 'vitest';
import { parsePipelineBinding } from '../lib/infrastructure/pipeline-binding.js';
import { OrganizationSourceStack } from '../lib/infrastructure/organization-source-stack.js';
import { OrganizationPipelineStack, organizationArtifactBucketName } from '../lib/infrastructure/organization-pipeline-stack.js';
import { applyDeploymentManifest } from '../lib/pipeline/apply-deployment.js';
import { manifestTemplate, templateFingerprint } from '../lib/inventory/manifest.js';
import { parseInventoryManifest, type InventoryManifest, type InventorySnapshot, type OwnedStackSnapshot, type CfnTemplate } from '../lib/inventory/types.js';
import type { DeploymentManifest, DeploymentTarget } from '../lib/pipeline/deployment-manifest.js';
import { inventorySnapshots } from './fixtures/inventory.js';
import { pipelineBinding } from './fixtures/pipeline.js';

const installationId = 'org-forge:111111111111:o-example';
const target: DeploymentTarget = { key: 'member/222222222222/us-west-2/OrganizationPipelineStack', kind: 'member', accountId: '222222222222', region: 'us-west-2',
  stackName: 'OrganizationPipelineStack', purpose: 'pipeline', action: 'deploy', updateOwner: 'cdk-self-mutation' };
const manifest: DeploymentManifest = { installationId, identityWork: 'none', targets: [target] };
const template: CfnTemplate = { Resources: { Pipeline: { Type: 'AWS::CodePipeline::Pipeline', Properties: { Name: 'OrgForgeOrganizationPipeline', PipelineType: 'V2', ExecutionMode: 'QUEUED' } } } };

function nativeFixture() {
  const original = inventorySnapshots(); const root = original.snapshots.OrgForgeBootstrapStack;
  root.template.Resources.ApplicationsOU = { Type: 'AWS::Organizations::OrganizationalUnit', Properties: { Name: 'Applications' } };
  root.template.Outputs = { ApplicationsOuId: { Value: { Ref: 'ApplicationsOU' } } };
  let native: OwnedStackSnapshot | null = null; let crash = false; const writes: string[] = [];
  const deps = {
    async loadInventory(): Promise<InventorySnapshot> { const m = parseInventoryManifest(root.template.Metadata!.OrgForgeInventory); return { manifest: m, accounts: m.accounts, stacks: original.snapshots }; },
    async persistInventory(next: InventoryManifest) { root.template = manifestTemplate(root.template, next); writes.push('checkpoint'); },
    async readTarget() { return structuredClone(native); },
    async deployTarget(t: DeploymentTarget, body: CfnTemplate) { writes.push('deploy'); native = { stackName: t.stackName, stackId: `arn:aws:cloudformation:us-west-2:222222222222:stack/${t.stackName}/fixture`,
      status: 'CREATE_COMPLETE', template: structuredClone(body), outputs: {}, physicalIds: { Pipeline: 'OrgForgeOrganizationPipeline' }, tags: { 'org-forge:installation': installationId } };
      if (crash) { crash = false; throw new Error('interrupted after native create'); } },
    async deleteTarget() { throw new Error('must not delete pipeline'); }, async waitDeleted() {}, async runningExecutions() { return []; },
  };
  const run = (allowSelfMutationBootstrap = false) => applyDeploymentManifest(deps, { manifest, freshTemplates: { [target.key]: template },
    expectedRootFingerprint: templateFingerprint(root.template), allowSelfMutationBootstrap });
  return { deps, writes, root, run, get: () => native!, lose() { native = null; }, mutate() { native!.template.Description = 'updated by CDK self-mutation'; }, crashNext() { crash = true; } };
}

test('pipeline binding rejects missing/wildcard/foreign account or installation coordinates', () => {
  for (const corrupt of [undefined, { ...pipelineBinding, managementAccountId: '*' }, { ...pipelineBinding, orgInfraAccountId: '' },
    { ...pipelineBinding, installationId: 'org-forge:999999999999:o-example' }, { ...pipelineBinding, repositoryName: 'foreign' }]) expect(() => parsePipelineBinding(corrupt)).toThrow(/binding|account|installation/i);
  expect(parsePipelineBinding(pipelineBinding)).toEqual(pipelineBinding);
});

test('organization source and pipeline constructors refuse a foreign environment before creating resources', () => {
  expect(() => new OrganizationSourceStack(new App(), 'Source', { binding: pipelineBinding, env: { account: '333333333333', region: 'us-west-2' } })).toThrow(/account|binding|environment/i);
  expect(() => new OrganizationPipelineStack(new App(), 'Pipeline', { binding: pipelineBinding, organizationName: 'example-org', artifactBucketName: organizationArtifactBucketName('example-org'),
    env: { account: '222222222222', region: 'eu-west-1' } })).toThrow(/region|binding|environment/i);
});

test('only explicit bootstrap can create the self-mutation target; steady native apply preserves later self-updates', async () => {
  const f = nativeFixture();
  await expect(f.run()).rejects.toThrow(/bootstrap|self-mutation|owner/i); expect(f.writes).toEqual([]);
  await f.run(true); expect(f.writes.filter((w) => w === 'deploy')).toHaveLength(1);
  f.mutate(); const after = structuredClone(f.get().template); f.writes.length = 0;
  await f.run(); expect(f.get().template).toEqual(after); expect(f.writes).toEqual([]);
});

test('even explicit bootstrap cannot recreate a lost owned pipeline', async () => {
  const f = nativeFixture(); await f.run(true); f.lose(); f.writes.length = 0;
  await expect(f.run(true)).rejects.toThrow(/missing owned|recover/i); expect(f.writes).toEqual([]);
});

test('a mismatched pending bootstrap intent still refuses instead of being treated as legitimate self-mutation', async () => {
  const f = nativeFixture(); f.crashNext(); await expect(f.run(true)).rejects.toThrow(/interrupted/);
  f.mutate(); f.writes.length = 0;
  await expect(f.run(true)).rejects.toThrow(/pending intent|recover/i); expect(f.writes).toEqual([]);
});

test('a subsequent foundation caller cannot change the recorded pipeline update owner', async () => {
  const f = nativeFixture(); await f.run(true); f.writes.length = 0;
  await expect(applyDeploymentManifest(f.deps, { manifest: { ...manifest, targets: [{ ...target, updateOwner: 'foundation' }] },
    freshTemplates: { [target.key]: { ...template, Description: 'competing foundation writer' } }, expectedRootFingerprint: templateFingerprint(f.root.template) }))
    .rejects.toThrow(/owner|migration/i);
  expect(f.writes).toEqual([]);
});

test('the isolated pipeline entrypoint rejects missing binding without member/management placeholder synthesis', () => {
  const dir = mkdtempSync(join(tmpdir(), 'org-forge-pipeline-entry-'));
  try {
    expect(() => execFileSync('pnpm', ['exec', 'tsx', 'bin/organization-pipeline.ts'], { stdio: 'pipe', timeout: 15_000,
      env: { ...process.env, CDK_OUTDIR: dir, ORG_FORGE_PIPELINE_BINDING: '', AWS_EC2_METADATA_DISABLED: 'true' } })).toThrow(/binding/i);
  } finally { rmSync(dir, { recursive: true }); }
});

test('a discovered pipeline-only entrypoint emits only org-infra delivery, independent of generated member hints', () => {
  const dir = mkdtempSync(join(tmpdir(), 'org-forge-pipeline-discovered-'));
  try {
    execFileSync('pnpm', ['exec', 'tsx', 'bin/organization-pipeline.ts'], { stdio: 'pipe', timeout: 20_000,
      env: { ...process.env, CDK_OUTDIR: dir, ORG_FORGE_PIPELINE_BINDING: JSON.stringify(pipelineBinding),
        ORG_FORGE_ORGANIZATION_NAME: 'example-org', AWS_EC2_METADATA_DISABLED: 'true' } });
    const assembly = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
    const stacks = Object.entries(assembly.artifacts).filter(([, a]: any) => a.type === 'aws:cloudformation:stack');
    expect(stacks.map(([id]) => id)).toEqual(['OrganizationPipelineStack']);
    expect((stacks[0][1] as any).environment).toBe('aws://222222222222/us-west-2');
  } finally { rmSync(dir, { recursive: true }); }
}, 25_000);
