import { expect, test, vi } from 'vitest';
import { formatGeneratedConfig } from '../lib/config/generate.js';
import { manifestTemplate } from '../lib/inventory/manifest.js';
import type { InventoryManifest } from '../lib/inventory/types.js';
import { runPhase2 } from '../lib/pipeline/phase2.js';
import { runProjectAccessFromHandoff } from '../lib/project-access/invocation.js';
import { runApprovedReconcile } from '../lib/project-access/reconcile-build.js';
import { prepareProjectAccessHandoff } from '../lib/project-access/reconcile-handoff.js';
import { nativePhase2Fixture } from './fixtures/native-phase2.js';
import { pipelineBinding } from './fixtures/pipeline.js';
import { retirementFixture } from './fixtures/retirement.js';

test('the first approved Reconcile on clean native state grants a historical project only its active environment and preserves retirement evidence', async () => {
  const f = nativePhase2Fixture(true);
  const retired = retirementFixture();
  const projectOwner = 'OrgForgeProjectPaymentsStack';
  const archivedOwner = 'OrgForgeProjectLedgerStack';
  const archivedId = '888888888888';
  const archivedKey = 'project/ledger/beta';
  const initial = await f.loadNative();
  const payments = initial.accounts['project/payments/beta'];
  const archive = { ...payments, accountId: archivedId, projectKey: 'ledger', key: archivedKey,
    stackName: archivedOwner, accountName: 'ledger-beta', email: 'ledger@example.com' };
  const projectStack = initial.stacks[projectOwner];
  const archiveStack = structuredClone(projectStack);
  archiveStack.stackId = projectStack.stackId.replace(projectOwner, archivedOwner);
  archiveStack.stackName = archivedOwner;
  archiveStack.outputs[archive.outputKey] = archiveStack.physicalIds[archive.logicalId] = archivedId;
  Object.assign(archiveStack.template.Resources[archive.logicalId].Properties!, { AccountName: archive.accountName, Email: archive.email });
  f.native.set(`management/111111111111/us-west-2/${archivedOwner}`, archiveStack);
  f.states[archivedId] = 'CLOSED';
  const archivedTargetKey = `member/${archivedId}/us-west-2/MemberBaselineStack`;
  const archivedTarget = { ...retired.target, key: archivedTargetKey, accountId: archivedId, projectKey: 'ledger' };
  const receipt = { accountKey: archivedKey, state: 'closed' as const, targets: { [archivedTargetKey]: {
    stackId: retired.native.stackId.replace(retired.accountId, archivedId), templateFingerprint: retired.proof[retired.target.key].templateFingerprint,
  } } };
  const recorded: InventoryManifest = { ...initial.manifest,
    stacks: { ...initial.manifest.stacks, [archivedOwner]: { state: 'owned', accountKeys: [archivedKey] } },
    accounts: { ...initial.accounts, [archivedKey]: archive }, targets: [...initial.manifest.targets!, archivedTarget],
    targetStates: { ...initial.manifest.targetStates, [archivedTargetKey]: { state: 'owned' } }, retirements: { [archivedId]: receipt },
  };
  f.root().template = manifestTemplate(f.root().template, { ...recorded, retirements: { [archivedId]: { ...receipt, state: 'pending' } } });
  f.root().template = manifestTemplate(f.root().template, recorded);
  const rootId = f.root().stackId;
  const orgSourceKey = 'member/222222222222/us-west-2/OrganizationSourceStack';
  const orgPipelineKey = 'member/222222222222/us-west-2/OrganizationPipelineStack';
  const controlPlane = [orgSourceKey, orgPipelineKey].map((key) => structuredClone(f.native.get(key)));
  const readTarget = vi.fn(f.deps.deployment.readTarget);
  const readParameter = vi.fn<Parameters<typeof runProjectAccessFromHandoff>[1]['parameter']['read']>().mockResolvedValue(undefined);
  const writer = {
    parameter: { read: readParameter, create: vi.fn(async (value: string) => {
      readParameter.mockResolvedValue({ name: '/org-forge/project-access/v1/binding', type: 'String', version: 1, value });
    }) },
    invoke: vi.fn<Parameters<typeof runProjectAccessFromHandoff>[1]['invoke']>(), write: vi.fn(),
  };
  const run = async (revision: string, created: number) => {
    writer.invoke.mockResolvedValueOnce({ StatusCode: 200, ExecutedVersion: '19', Payload: Buffer.from(JSON.stringify({
      revision, checkedProjects: 1, createdGroups: created, createdSets: created, createdAssignments: created,
    })) });
    await runApprovedReconcile({ ORG_FORGE_ACCESS_REVISION: revision, CODEBUILD_RESOLVED_SOURCE_VERSION: revision }, {
      async foundation(env) {
        const generated = await runPhase2({ ...f.deps, deployment: { ...f.deps.deployment, readTarget },
          publishVerifiedContext: prepareProjectAccessHandoff(env),
        }, { config: f.config, extraManagementStacks: f.extraManagementStacks });
        expect(generated.accountIds).toEqual({ orgInfra: '222222222222', projects: { payments: { beta: '666666666666' } } });
        expect(formatGeneratedConfig(generated)).not.toMatch(/SourceAccountId|foundation\/source/);
      },
      publish: (handoffPath, approvedRevision) => runProjectAccessFromHandoff({ config: f.config, pipelineBinding,
        handoffPath, revision: approvedRevision, functionVersionArn: 'arn:aws:lambda:us-west-2:222222222222:function:OrgForgeProjectAccess:19',
      }, writer),
    });
    const [request] = writer.invoke.mock.calls.at(-1)!;
    expect(JSON.parse(Buffer.from(request.Payload).toString())).toMatchObject({ revision,
      projects: [{ key: 'payments', alias: 'payments', environments: [{ key: 'beta', accountId: '666666666666' }] }],
    });
  };

  await run('a'.repeat(40), 2);
  const afterFirst = await f.loadNative();
  expect(afterFirst.manifest.stacks[projectOwner]).toEqual(initial.manifest.stacks[projectOwner]);
  expect(afterFirst.accounts[payments.key]).toEqual(payments);
  expect(afterFirst.manifest.targets).toContainEqual(archivedTarget);
  expect(afterFirst.manifest.targetStates?.[archivedTargetKey]).toEqual({ state: 'owned' });
  expect(afterFirst.manifest.retirements).toEqual({ [archivedId]: receipt });
  expect(f.root().stackId).toBe(rootId);
  expect([orgSourceKey, orgPipelineKey].map((key) => f.native.get(key))).toEqual(controlPlane);

  f.writes.length = 0;
  await run('b'.repeat(40), 0);
  expect(f.writes.filter((operation) => operation !== 'checkpoint')).toEqual(['verify']);
  expect((await f.loadNative()).manifest).toEqual(afterFirst.manifest);
  expect(readTarget.mock.calls.every(([target]) => target.accountId !== archivedId)).toBe(true);
  expect(writer.parameter.create).toHaveBeenCalledOnce();
  expect(writer.invoke).toHaveBeenCalledTimes(2);
});
