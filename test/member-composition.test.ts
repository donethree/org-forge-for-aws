import { expect, test } from 'vitest';
import { synthesizeMemberTemplates, synthesizeManagementAssignments } from '../lib/pipeline/member-composition.js';
import { buildDeploymentManifest } from '../lib/pipeline/deployment-manifest.js';
import { groupOutputKey } from '../lib/access/permission-set-outputs.js';
import { nativeContext } from './fixtures/native-context.js';
import { deliveryFixture } from './fixtures/delivery.js';
import { deliveryNames } from '../lib/project-delivery/names.js';
import { trustAllows } from './fixtures/authorization.js';
import { App } from 'aws-cdk-lib';
import { CentralDomainStack } from '../lib/dns/central-domain-stack.js';
import { deployTemplate } from '../lib/pipeline/deploy-topology.js';
import type { CfnClient, StackSummary } from '../lib/bootstrap/ensure-management-stack.js';
import type { CfnTemplate } from '../lib/inventory/types.js';

test('native member composition uses the shared manifest, with account/region-specific baselines and no empty submissions', () => {
  const f = nativeContext(); const manifest = buildDeploymentManifest({ ...f, previous: [] });
  const templates = synthesizeMemberTemplates({ ...f, manifest });
  const baseline = templates['member/666666666666/us-west-2/MemberBaselineStack'];
  expect(JSON.stringify(baseline)).toContain('role/OrgForgeDeployBuildRole');
  expect(Object.keys(templates).some((key) => key.includes('ProjectPipeline'))).toBe(false);
  expect(Object.values(templates).every((t) => Object.keys(t.Resources).length > 0)).toBe(true);
  const accountOnly = nativeContext(false, false);
  const accountManifest = buildDeploymentManifest({ ...accountOnly, previous: [] });
  const accountTemplates = synthesizeMemberTemplates({ ...accountOnly, manifest: accountManifest });
  expect(Object.keys(accountTemplates).some((key) => key.endsWith('/AppReposStack') || key.endsWith('/OrgForgeProjectPipelinePayments'))).toBe(false);
  expect(JSON.stringify(accountTemplates['member/666666666666/us-west-2/MemberBaselineStack'])).toContain('role/OrgForgeDeployBuildRole');
});

test('beta and prod author bridges synthesize as retained member roles trusting their account admins', () => {
  const f = deliveryFixture();
  const manifest = buildDeploymentManifest({ config: f.config, context: f.context, previous: [] });
  const templates = synthesizeMemberTemplates({ config: f.config, context: f.context, manifest });
  const n = deliveryNames(f.contract.installationId, f.contract.projectKey);
  for (const envKey of ['beta', 'prod']) {
    const member = f.contract.members[envKey];
    const template = templates[`member/${member.accountId}/us-west-2/${n.stackPrefix}AuthorBridge`];
    expect(template).toBeTruthy();
    const role: any = Object.values(template!.Resources).find((r: any) => r.Type === 'AWS::IAM::Role');
    expect(role.Properties.RoleName).toBe(n.authorBridgeRoleName);
    expect(role.DeletionPolicy).toBe('Retain');
    expect(trustAllows(role.Properties.AssumeRolePolicyDocument, `arn:aws:iam::${member.accountId}:role/OrganizationAccountAccessRole`)).toBe(true);
    const policies = Object.values(template!.Resources).filter((r: any) => r.Type === 'AWS::IAM::Policy');
    expect(JSON.stringify(policies)).toContain(`arn:aws:iam::${f.contract.source.accountId}:role/${n.authorRoleName}`);
  }
  expect(Object.keys(templates).filter((k) => k.includes('AuthorBridge')).length).toBe(2);
});

test('management assignments are synthesized only from live decoded group IDs and named owned set ARNs', () => {
  const f = nativeContext(true);
  const template = synthesizeManagementAssignments({ ...f, groupOutputs: { [groupOutputKey('OrgAdmins')]: '12345678-1234-1234-1234-123456789012' } })!;
  expect(Object.values(template.Resources).every((r) => r.Type === 'AWS::SSO::Assignment')).toBe(true);
  expect(JSON.stringify(template)).toContain('ps-1234567890123456');
  expect(() => synthesizeManagementAssignments({ ...f, groupOutputs: {} })).toThrow(/group/i);
  delete f.context.generated.identityCenter.permissionSetArns;
  expect(() => synthesizeManagementAssignments({ ...f, groupOutputs: { [groupOutputKey('OrgAdmins')]: 'g-native' } })).toThrow(/ARN|OrganizationAdmin/);
});

// This file runs synthesis. Under no-synthesis restrictions, run the separate
// native-stack-synthesizer.test.ts constructor checks, not this output contract.
test('all asset-free native member templates create without toolkit SSM parameters or asset publication', async () => {
  const f = nativeContext(true);
  const manifest = buildDeploymentManifest({ ...f, previous: [] });
  const templates = synthesizeMemberTemplates({ ...f, manifest });
  const cases = manifest.targets.filter((target) => target.kind === 'member' && target.purpose !== 'pipeline')
    .map((target) => ({ accountId: target.accountId, region: target.region, stackName: target.stackName, template: templates[target.key] }));
  // The default fixture has no DNS account; cover its optional native constructor
  // too, without pretending that a disabled DNS target belongs to the manifest.
  const dnsApp = new App({ autoSynth: false, context: { '@aws-cdk/core:versionReporting': false } });
  const dns = new CentralDomainStack(dnsApp, 'CentralDomainStack', { env: { account: '444444444444', region: 'us-west-2' }, parentDomains: ['example.com'] });
  cases.push({ accountId: '444444444444', region: 'us-west-2', stackName: dns.stackName,
    template: dnsApp.synth().getStackArtifact(dns.artifactId).template as CfnTemplate });
  expect(cases).toHaveLength(8);
  for (const { accountId, region, stackName, template } of cases) {
    const text = JSON.stringify(template);
    // An IAM permission mentioning the bootstrap SSM path does not resolve it.
    // Check declarations/rules here; the CFN fake below checks SSM resolution.
    expect(template.Parameters ?? {}, stackName).not.toHaveProperty('BootstrapVersion');
    expect(text, stackName).not.toContain('aws:asset');
    expect(text, stackName).not.toContain('cdk:asset');
    expect(template.Rules, stackName).toBeUndefined();
    let created: StackSummary | undefined;
    const cfn: CfnClient = {
      async describeStacks() { return { Stacks: created ? [created] : [] }; },
      async createChangeSet(input) {
        const submitted = JSON.parse(String(input.TemplateBody)) as { Parameters?: Record<string, { Type: string; Default?: string }> };
        // CloudFormation resolves SSM-supplied parameter types even when no
        // application assets exist. This fresh account has no SSM parameters.
        for (const parameter of Object.values(submitted.Parameters ?? {})) {
          if (parameter.Type.startsWith('AWS::SSM::Parameter::Value<')) {
            throw Object.assign(new Error(`Parameters: [${parameter.Default}] cannot be found.`), { name: 'ValidationError' });
          }
        }
        expect(input.ChangeSetType).toBe('CREATE');
        return {};
      },
      async executeChangeSet() {
        created = { StackName: stackName, StackId: `arn:aws:cloudformation:${region}:${accountId}:stack/${stackName}/native`, StackStatus: 'CREATE_COMPLETE',
          Tags: [{ Key: 'org-forge:installation', Value: manifest.installationId }], Outputs: [] };
        return {};
      },
      async waitFor() { return {}; },
    };
    const ownership = { installationId: manifest.installationId, accountId, region, expectedStackId: null };
    await expect(deployTemplate(cfn, { stackName, ownership, templateBody: JSON.stringify({ ...template,
      Parameters: { BootstrapVersion: { Type: 'AWS::SSM::Parameter::Value<String>', Default: '/cdk-bootstrap/hnb659fds/version' } } }) }))
      .rejects.toThrow('/cdk-bootstrap/hnb659fds/version');
    expect(created).toBeUndefined();
    await deployTemplate(cfn, { stackName, ownership, templateBody: text });
    expect(created?.StackStatus).toBe('CREATE_COMPLETE');
  }
});
