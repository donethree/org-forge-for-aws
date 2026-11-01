import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { OrgForgeBootstrapStack } from '../lib/management/org-forge-bootstrap-stack.js';
import { ensureManagementStack, ensureDeploymentTrust, buildDeploymentTrustTemplate, preserveDeploymentTrust } from '../lib/bootstrap/ensure-management-stack.js';
import { initialManifest, manifestTemplate } from '../lib/inventory/manifest.js';
import type { CfnTemplate } from '../lib/inventory/types.js';
import { inventoryFixture } from './fixtures/inventory.js';
import example from './fixtures/config.js';
import { validateOrganizationConfig } from '../lib/config/schema.js';

const config = validateOrganizationConfig(example);
const BUILD = 'arn:aws:iam::222222222222:role/OrgForgeDeployBuildRole';
const outputs = [
  { OutputKey: 'OrgInfraAccountId', OutputValue: '222222222222' }, { OutputKey: 'SourceAccountId', OutputValue: '333333333333' },
  { OutputKey: 'InfrastructureOuId', OutputValue: 'ou-infra' }, { OutputKey: 'ApplicationsOuId', OutputValue: 'ou-apps' },
];
function role(template: CfnTemplate) {
  return Object.values(template.Resources).find((r) => r.Type === 'AWS::IAM::Role' && r.Properties?.RoleName === 'OrgForgeDeploymentRole')!;
}
function fixture() {
  const stack = new OrgForgeBootstrapStack(new App(), 'OrgForgeBootstrapStack', { config, rootId: 'r-example' });
  const raw = Template.fromStack(stack).toJSON();
  const fresh: CfnTemplate = { ...raw, Resources: raw.Resources };
  const manifest = initialManifest(inventoryFixture().installation, fresh);
  manifest.accounts['foundation/org-infra'].accountId = '222222222222';
  manifest.accounts['foundation/source'].accountId = '333333333333';
  return { fresh, deployed: manifestTemplate(fresh, manifest) };
}

test('pure preservation validates an exact build principal and keeps unrelated narrowing conditions', () => {
  const { fresh, deployed } = fixture();
  const narrowed = JSON.parse(buildDeploymentTrustTemplate(JSON.stringify(deployed), BUILD));
  const trust = role(narrowed).Properties!.AssumeRolePolicyDocument as any;
  trust.Statement[0].Condition.StringEquals['sts:ExternalId'] = 'additional-boundary';
  const preserved = preserveDeploymentTrust(fresh, narrowed);
  expect(role(preserved).Properties!.AssumeRolePolicyDocument).toEqual(trust);
  expect(role(fresh).Properties!.AssumeRolePolicyDocument).not.toEqual(trust);
});

test.each(['missing-role', 'duplicate-role', 'foreign-account', 'wrong-role', 'wildcard', 'extra-allow'])
  ('invalid existing trust refuses native update: %s', (condition) => {
    const { fresh, deployed } = fixture();
    const target = role(deployed);
    target.Properties!.AssumeRolePolicyDocument = { Statement: [{ Effect: 'Allow', Action: 'sts:AssumeRole',
      Principal: { AWS: 'arn:aws:iam::222222222222:root' }, Condition: { StringEquals: { 'aws:PrincipalArn': BUILD } } }] };
    const trust = target.Properties!.AssumeRolePolicyDocument as any;
    if (condition === 'missing-role') for (const [id, r] of Object.entries(deployed.Resources)) if (r === target) delete deployed.Resources[id];
    if (condition === 'duplicate-role') deployed.Resources.Duplicate = structuredClone(target);
    if (condition === 'foreign-account') trust.Statement[0].Condition.StringEquals['aws:PrincipalArn'] = BUILD.replace('222222222222', '999999999999');
    if (condition === 'wrong-role') trust.Statement[0].Condition.StringEquals['aws:PrincipalArn'] = BUILD.replace('OrgForgeDeployBuildRole', 'OtherRole');
    if (condition === 'wildcard') trust.Statement[0].Principal.AWS = '*';
    if (condition === 'extra-allow') trust.Statement.push({ Effect: 'Allow', Action: 'sts:AssumeRole', Principal: { AWS: 'arn:aws:iam::999999999999:root' } });
    expect(() => preserveDeploymentTrust(fresh, deployed)).toThrow(/trust|role|principal|identity/i);
  });

test.each(['delegation', 'source-deploy', 'seed', 'pipeline-deploy'])('later bootstrap failure at %s cannot broaden a previously narrowed root update', async (failedStep) => {
  const dir = mkdtempSync(join(tmpdir(), 'org-forge-trust-rerun-'));
  try {
    const { fresh, deployed } = fixture();
    let live = JSON.parse(buildDeploymentTrustTemplate(JSON.stringify(deployed), BUILD)) as CfnTemplate;
    const originalManifest = structuredClone(live.Metadata!.OrgForgeInventory);
    const submissions: CfnTemplate[] = [];
    writeFileSync(join(dir, 'OrgForgeBootstrapStack.template.json'), JSON.stringify(fresh));
    const cfn = {
      async describeStacks() { return { Stacks: [{ StackName: 'OrgForgeBootstrapStack', StackStatus: 'UPDATE_COMPLETE', EnableTerminationProtection: true, Outputs: outputs }] }; },
      async getTemplate() { return { TemplateBody: JSON.stringify(live) }; },
      async createChangeSet(input: Record<string, unknown>) { submissions.push(JSON.parse(input.TemplateBody as string)); },
      async executeChangeSet() { live = submissions.at(-1)!; }, async waitFor() {},
    };
    await expect((async () => {
      await ensureManagementStack({ cfn, synthDir: dir, run: async () => ({ stdout: '', exitCode: 0 }) },
        { config, rootId: 'r-example', installation: inventoryFixture().installation });
      for (const step of ['delegation', 'source-deploy', 'seed', 'pipeline-deploy']) if (step === failedStep) throw new Error(`failed:${step}`);
    })()).rejects.toThrow(`failed:${failedStep}`);
    expect(submissions).toHaveLength(1);
    const trust = role(submissions[0]).Properties!.AssumeRolePolicyDocument as any;
    expect(trust.Statement).toHaveLength(1);
    expect(trust.Statement[0].Condition.StringEquals['aws:PrincipalArn']).toBe(BUILD);
    expect(trust.Statement[0].Principal.AWS).toBe('arn:aws:iam::222222222222:root');
    expect(JSON.stringify(trust)).not.toContain('111111111111:root');
    expect(submissions[0].Metadata!.OrgForgeInventory).toEqual(originalManifest);
    const applicationsId = (live.Outputs!.ApplicationsOuId as { Value: { Ref: string } }).Value.Ref;
    expect(submissions[0].Resources[applicationsId].Properties!.Tags).toEqual(deployed.Resources[applicationsId].Properties!.Tags);
  } finally { rmSync(dir, { recursive: true }); }
});

test('initial CREATE retains bootstrap-root trust until the explicit handoff', async () => {
  const { fresh } = fixture();
  const dir = mkdtempSync(join(tmpdir(), 'org-forge-trust-initial-'));
  try {
    writeFileSync(join(dir, 'OrgForgeBootstrapStack.template.json'), JSON.stringify(fresh));
    let reads = 0;
    const submitted: CfnTemplate[] = [];
    await ensureManagementStack({ synthDir: dir, run: async () => ({ stdout: '', exitCode: 0 }), cfn: {
      async describeStacks() { return { Stacks: reads++ ? [{ StackName: 'OrgForgeBootstrapStack', StackStatus: 'CREATE_COMPLETE', EnableTerminationProtection: true, Outputs: outputs }] : [] }; },
      async createChangeSet(input) { submitted.push(JSON.parse(input.TemplateBody as string)); }, async executeChangeSet() {}, async waitFor() {},
    } }, { config, rootId: 'r-example', installation: inventoryFixture().installation });
    expect(role(submitted[0]).Properties!.AssumeRolePolicyDocument).toEqual(role(fresh).Properties!.AssumeRolePolicyDocument);
    expect(JSON.stringify(role(submitted[0]))).not.toContain('OrgForgeDeployBuildRole');
  } finally { rmSync(dir, { recursive: true }); }
});

test('late handoff refuses changed native ownership immediately before change-set submission', async () => {
  const { deployed } = fixture();
  let reads = 0;
  const createChangeSet = vi.fn();
  await expect(ensureDeploymentTrust({
    async describeStacks() { return { Stacks: [{ StackName: 'OrgForgeBootstrapStack', StackStatus: 'UPDATE_COMPLETE', EnableTerminationProtection: true, Outputs: outputs }] }; },
    async getTemplate() { return { TemplateBody: JSON.stringify(reads++ ? { ...deployed, Description: 'concurrent ownership' } : deployed) }; },
    createChangeSet, async executeChangeSet() {}, async waitFor() {},
  }, 'OrgForgeBootstrapStack', BUILD)).rejects.toThrow(/changed|concurrent/i);
  expect(createChangeSet).not.toHaveBeenCalled();
});

test.each(['UPDATE_IN_PROGRESS', 'UPDATE_ROLLBACK_COMPLETE'])('handoff refuses non-good native status %s', async (status) => {
  const { deployed } = fixture();
  const createChangeSet = vi.fn();
  await expect(ensureDeploymentTrust({
    async describeStacks() { return { Stacks: [{ StackName: 'OrgForgeBootstrapStack', StackStatus: status, EnableTerminationProtection: true, Outputs: outputs }] }; },
    async getTemplate() { return { TemplateBody: JSON.stringify(deployed) }; },
    createChangeSet, async executeChangeSet() {}, async waitFor() {},
  }, 'OrgForgeBootstrapStack', BUILD)).rejects.toThrow(/native stack|recovery/i);
  expect(createChangeSet).not.toHaveBeenCalled();
});

test('late handoff always rereads native ownership, and an already narrowed role requires no write', async () => {
  const { deployed } = fixture();
  const live = JSON.parse(buildDeploymentTrustTemplate(JSON.stringify(deployed), BUILD));
  const createChangeSet = vi.fn();
  await expect(ensureDeploymentTrust({ async getTemplate() { return { TemplateBody: JSON.stringify(live) }; },
    async describeStacks() { return { Stacks: [{ StackName: 'OrgForgeBootstrapStack', StackStatus: 'UPDATE_COMPLETE', EnableTerminationProtection: true, Outputs: outputs }] }; },
    createChangeSet, async executeChangeSet() {}, async waitFor() {},
  }, 'OrgForgeBootstrapStack', BUILD)).resolves.toBe('unchanged');
  expect(createChangeSet).not.toHaveBeenCalled();
});

test('concurrent native template changes abort before a trust write', async () => {
  const { fresh, deployed } = fixture();
  const dir = mkdtempSync(join(tmpdir(), 'org-forge-trust-race-'));
  try {
    writeFileSync(join(dir, 'OrgForgeBootstrapStack.template.json'), JSON.stringify(fresh));
    let reads = 0;
    const createChangeSet = vi.fn();
    await expect(ensureManagementStack({ synthDir: dir, run: async () => ({ stdout: '', exitCode: 0 }), cfn: {
      async describeStacks() { return { Stacks: [{ StackName: 'OrgForgeBootstrapStack', StackStatus: 'UPDATE_COMPLETE', EnableTerminationProtection: true, Outputs: outputs }] }; },
      async getTemplate() { return { TemplateBody: JSON.stringify(reads++ ? { ...deployed, Description: 'concurrent writer' } : deployed) }; },
      createChangeSet, async executeChangeSet() {}, async waitFor() {},
    } }, { config, rootId: 'r-example', installation: inventoryFixture().installation })).rejects.toThrow(/changed|concurrent/i);
    expect(createChangeSet).not.toHaveBeenCalled();
  } finally { rmSync(dir, { recursive: true }); }
});
