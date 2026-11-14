import { beforeAll, expect, test } from 'vitest';
import { verifyDeployment } from '../lib/pipeline/readiness.js';
import { runPhase2 } from '../lib/pipeline/phase2.js';
import { buildDeploymentManifest, type DeploymentTarget } from '../lib/pipeline/deployment-manifest.js';
import { generatedFromInventory } from '../lib/config/live-context.js';
import { selectActiveAccounts } from '../lib/inventory/reconcile.js';
import { nativePhase2Fixture } from './fixtures/native-phase2.js';

let fixture: ReturnType<typeof nativePhase2Fixture>;
let manifest: ReturnType<typeof buildDeploymentManifest>;
beforeAll(async () => {
  fixture = nativePhase2Fixture(true);
  await runPhase2(fixture.deps, { config: fixture.config, extraManagementStacks: fixture.extraManagementStacks });
  const inventory = await fixture.loadNative();
  const context = { version: 1 as const, inventory, active: selectActiveAccounts(fixture.config, inventory), generated: generatedFromInventory({ config: fixture.config, inventory, identityCenter: fixture.context.generated.identityCenter }) };
  manifest = buildDeploymentManifest({ config: fixture.config, context, previous: inventory.manifest.targets ?? [] });
});
function deps() {
  return { async readStack(t: DeploymentTarget) { return structuredClone(fixture.native.get(t.key) ?? null); },
    async inspectControlPlane(input: typeof manifest) { return input.targets.filter((t) => t.kind === 'member').map((t) => ({ key: t.key, ok: true, detail: 'read-only service fixture matches' })); } };
}
test('successful complete native structure includes explicit unverified live acceptance, including healthy zero-output targets', async () => {
  const result = await verifyDeployment(deps(), manifest);
  expect(result.checks.filter((c) => c.status === 'failed')).toEqual([]);
  expect(result.ok).toBe(true); expect(result.layer).toBe('deployed-structure');
  expect(result.unverified.join(' ')).toMatch(/first install/i);
  expect(result.unverified.join(' ')).toMatch(/KMS/i);
  expect(result.unverified.join(' ')).not.toMatch(/ECR/i);
});
test.each(['OrgForgeBillingStack', 'OrganizationSourceStack', 'OrgForgeAccessMemberAssignmentsStack'])('missing %s is failed, never not-applicable', async (name) => {
  const d = deps(); const result = await verifyDeployment({ ...d, async readStack(t) { return t.stackName === name ? null : d.readStack(t); } }, manifest);
  expect(result.ok).toBe(false); expect(result.checks.some((c) => c.targetKey.endsWith('/' + name) && c.status === 'failed')).toBe(true);
});
test('denied target reads and missing enabled assignment-manifest records fail closed', async () => {
  const result = await verifyDeployment({ ...deps(), async readStack() { throw new Error('AccessDenied'); } }, manifest);
  expect(result.ok).toBe(false); expect(result.checks.some((c) => c.detail.includes('AccessDenied'))).toBe(true);
  const missing = { ...manifest, targets: manifest.targets.filter((t) => t.stackName !== 'OrgForgeAccessAssignmentsStack') };
  expect((await verifyDeployment(deps(), missing)).ok).toBe(false);
});
test('an expected DNS target cannot be omitted just because it has no outputs or was not found', async () => {
  const image: DeploymentTarget = { key: 'member/444444444444/us-west-2/CentralDomainStack', kind: 'member', accountId: '444444444444', region: 'us-west-2', stackName: 'CentralDomainStack', purpose: 'dns', action: 'deploy', updateOwner: 'foundation' };
  const result = await verifyDeployment(deps(), { ...manifest, targets: [...manifest.targets, image] });
  expect(result.ok).toBe(false); expect(result.checks.some((c) => c.targetKey === image.key && c.status === 'failed')).toBe(true);
});
test('identical names and regional toolkits are read once for every coordinate, not merged by name', async () => {
  const read: string[] = []; const d = deps();
  const result = await verifyDeployment({ ...d, async readStack(t) { read.push(t.key); return d.readStack(t); } }, manifest);
  expect(result.ok).toBe(true);
  expect(read).toContain('bootstrap/222222222222/us-west-2/CDKToolkit');
  expect(read).toContain('member/666666666666/us-west-2/MemberBaselineStack');
  expect(read.length).toBe(new Set(read).size);
});
test('silently omitted service inspection is not structural verification', async () => {
  const result = await verifyDeployment({ ...deps(), async inspectControlPlane() { return []; } }, manifest);
  expect(result.ok).toBe(false); expect(result.checks.some((c) => /inspect|service/i.test(c.detail) && c.status === 'failed')).toBe(true);
});
test.each(['source-artifact', 'build-mode', 'artifact-key', 'receiving-target', 'foreign-build', 'foreign-pipeline-role', 'source-repository', 'reconcile-source', 'self-source'])('native %s contract damage fails even if the service repeats the bad definition', async (damage) => {
  const d = deps();
  const result = await verifyDeployment({ ...d, async readStack(t) {
    const native = await d.readStack(t);
    if (native && t.stackName === 'OrganizationSourceStack' && damage === 'source-repository') {
      for (const resource of Object.values(native.template.Resources)) if (resource.Type === 'AWS::CodeCommit::Repository') resource.Properties!.RepositoryName = 'foreign';
    }
    if (native && t.stackName === 'OrganizationPipelineStack') {
      for (const resource of Object.values(native.template.Resources)) {
        const p = resource.Properties as any;
        if (resource.Type === 'AWS::CodePipeline::Pipeline') {
          const actions = p.Stages.flatMap((s: any) => s.Actions);
          if (damage === 'reconcile-source') actions.find((a: any) => /Reconcile/.test(a.Name)).InputArtifacts = p.Stages[1].Actions[0].OutputArtifacts;
          if (damage === 'self-source') actions.find((a: any) => /SelfMutat/.test(a.Name)).InputArtifacts = p.Stages[0].Actions[0].OutputArtifacts;
          if (damage === 'source-artifact') p.Stages[0].Actions[0].OutputArtifacts = [{ Name: 'WrongOutput' }];
          if (damage === 'artifact-key') p.ArtifactStore.EncryptionKey = { Type: 'KMS', Id: 'arn:aws:kms:us-west-2:222222222222:alias/not-a-key' };
          if (damage === 'foreign-build') p.Stages[1].Actions[0].Configuration.ProjectName = 'ForeignProject';
          if (damage === 'foreign-pipeline-role') p.RoleArn = 'arn:aws:iam::999999999999:role/ForeignPipeline';
        }
        if (resource.Type === 'AWS::CodeBuild::Project' && damage === 'build-mode') p.Source.Type = 'CODECOMMIT';
        if (resource.Type === 'AWS::Events::Rule' && damage === 'receiving-target') p.Targets[0].Arn = 'arn:aws:codepipeline:us-west-2:999999999999:Foreign';
      }
    }
    return native;
  } }, manifest);
  expect(result.ok).toBe(false);
});
