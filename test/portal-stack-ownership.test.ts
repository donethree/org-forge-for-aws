import { DescribeStacksCommand, type DescribeStacksCommandOutput, type Stack } from '@aws-sdk/client-cloudformation';
import { describe, expect, it, vi } from 'vitest';
import {
  PORTAL_STACK_TARGETS, readPortalStackOwnership, type PortalStackClients, type PortalStackPinSnapshot,
} from '../lib/portal/stack-ownership.js';

const expected = {
  installationId: 'org-forge:111111111111:o-exampleorg', managementAccountId: '111111111111',
  orgInfraAccountId: '222222222222', homeRegion: 'eu-west-1',
};
const regionalId = 'arn:aws:cloudformation:eu-west-1:222222222222:stack/OrgForgePortal/12345678-0000-0000-0000-123456789abc';
const edgeId = 'arn:aws:cloudformation:us-east-1:222222222222:stack/OrgForgePortalEdge/edge-opaque-id';
const managementId = 'arn:aws:cloudformation:eu-west-1:111111111111:stack/OrgForgePortalManagementRead/management-id';

function pins(stacks: Partial<PortalStackPinSnapshot['stacks']> = {}): PortalStackPinSnapshot {
  return { version: 1, ...expected, stacks: {
    regional: { state: 'unrecorded' }, edge: { state: 'unrecorded' }, zone: { state: 'unrecorded' },
    certificate: { state: 'unrecorded' }, managementReaders: { state: 'unrecorded' }, ...stacks,
  } };
}

function cfnError(name: string, message: string) {
  return Object.assign(new Error(message), { name });
}

function nativeStack(overrides: Partial<Stack> = {}): Stack {
  return {
    StackName: 'OrgForgePortal', StackId: regionalId, CreationTime: new Date('2026-01-01'), StackStatus: 'CREATE_COMPLETE',
    Tags: [{ Key: 'org-forge:installation', Value: expected.installationId }],
    Outputs: [
      { OutputKey: 'IngressMode', OutputValue: 'closed' },
      { OutputKey: 'LastCanonicalHost', OutputValue: 'claimed.example.test' },
    ],
    ...overrides,
  };
}

type Reply = readonly Stack[] | Error | DescribeStacksCommandOutput;
function client(accountId: string, region: string, replies: Readonly<Record<string, Reply>> = {}) {
  return { accountId, region, client: { send: vi.fn(async (command: DescribeStacksCommand): Promise<DescribeStacksCommandOutput> => {
    expect(command).toBeInstanceOf(DescribeStacksCommand);
    expect(Object.keys(command.input)).toEqual(['StackName']);
    const name = command.input.StackName!;
    const reply = replies[name];
    if (!reply) throw cfnError('ValidationError', `Stack with id ${name} does not exist`);
    if (reply instanceof Error) throw reply;
    return Array.isArray(reply) ? { $metadata: {}, Stacks: [...reply] } : reply as DescribeStacksCommandOutput;
  }) } };
}

function clients(regional?: Reply) {
  return {
    orgInfraHome: client(expected.orgInfraAccountId, expected.homeRegion, regional ? { OrgForgePortal: regional } : {}),
    orgInfraEdge: client(expected.orgInfraAccountId, 'us-east-1'),
    managementHome: client(expected.managementAccountId, expected.homeRegion),
  };
}

function sentNames(route: ReturnType<typeof client>) {
  return route.client.send.mock.calls.map(([command]) => command.input.StackName);
}

const owned = () => pins({ regional: { state: 'owned', stackId: regionalId } });

describe('portal native stack ownership gate', () => {
  it('does not allow consumers of the shared target registry to rewrite any route or name', () => {
    expect(Object.isFrozen(PORTAL_STACK_TARGETS)).toBe(true);
    expect(Object.values(PORTAL_STACK_TARGETS).map((entry) => Reflect.set(entry, 'stackName', entry.stackName)))
      .toEqual([false, false, false, false, false]);
  });

  it('uses exact named DescribeStacks reads in the three pinned scopes, including optional stacks', async () => {
    const scoped = clients();
    const readVerifiedStackPins = vi.fn(async () => pins());
    const evidence = await readPortalStackOwnership(expected, scoped, readVerifiedStackPins);
    expect(readVerifiedStackPins).toHaveBeenCalledExactlyOnceWith(expected);
    expect(sentNames(scoped.orgInfraHome)).toEqual(['OrgForgePortal', 'OrgForgePortalZone']);
    expect(sentNames(scoped.orgInfraEdge)).toEqual(['OrgForgePortalEdge', 'OrgForgePortalCertificate']);
    expect(sentNames(scoped.managementHome)).toEqual(['OrgForgePortalManagementRead']);
    expect(evidence).toEqual({ ...expected, stacks: {
      regional: { state: 'absent', stackName: 'OrgForgePortal', accountId: '222222222222', region: 'eu-west-1' },
      edge: { state: 'absent', stackName: 'OrgForgePortalEdge', accountId: '222222222222', region: 'us-east-1' },
      zone: { state: 'absent', stackName: 'OrgForgePortalZone', accountId: '222222222222', region: 'eu-west-1' },
      certificate: { state: 'absent', stackName: 'OrgForgePortalCertificate', accountId: '222222222222', region: 'us-east-1' },
      managementReaders: { state: 'absent', stackName: 'OrgForgePortalManagementRead', accountId: '111111111111', region: 'eu-west-1' },
    } });
  });

  it('admits a partial install with immutable pinned IDs but returns no closure, history or raw outputs', async () => {
    const scoped = clients([nativeStack()]);
    scoped.orgInfraEdge = client(expected.orgInfraAccountId, 'us-east-1', {
      OrgForgePortalEdge: [nativeStack({ StackName: 'OrgForgePortalEdge', StackId: edgeId, StackStatus: 'UPDATE_COMPLETE' })],
    });
    scoped.managementHome = client(expected.managementAccountId, expected.homeRegion, {
      OrgForgePortalManagementRead: [nativeStack({ StackName: 'OrgForgePortalManagementRead', StackId: managementId })],
    });
    const pinned = pins({ regional: { state: 'owned', stackId: regionalId }, edge: { state: 'owned', stackId: edgeId },
      managementReaders: { state: 'owned', stackId: managementId } });
    const result = await readPortalStackOwnership(expected, scoped, async () => pinned);
    expect(result).toEqual({ ...expected, stacks: {
      regional: { state: 'owned', stackId: regionalId, status: 'CREATE_COMPLETE', stackName: 'OrgForgePortal', accountId: '222222222222', region: 'eu-west-1' },
      edge: { state: 'owned', stackId: edgeId, status: 'UPDATE_COMPLETE', stackName: 'OrgForgePortalEdge', accountId: '222222222222', region: 'us-east-1' },
      zone: { state: 'absent', stackName: 'OrgForgePortalZone', accountId: '222222222222', region: 'eu-west-1' },
      certificate: { state: 'absent', stackName: 'OrgForgePortalCertificate', accountId: '222222222222', region: 'us-east-1' },
      managementReaders: { state: 'owned', stackId: managementId, status: 'CREATE_COMPLETE', stackName: 'OrgForgePortalManagementRead', accountId: '111111111111', region: 'eu-west-1' },
    } });
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.stacks)).toBe(true);
    expect(Object.isFrozen(result.stacks.regional)).toBe(true);
  });

  it('supports a us-east-1 home Region without falling back to management for either org-infra route', async () => {
    const orgInfra = client(expected.orgInfraAccountId, 'us-east-1');
    const management = client(expected.managementAccountId, 'us-east-1');
    await readPortalStackOwnership({ ...expected, homeRegion: 'us-east-1' }, {
      orgInfraHome: orgInfra, orgInfraEdge: orgInfra, managementHome: management,
    }, async () => ({ ...pins(), homeRegion: 'us-east-1' }));
    expect(sentNames(orgInfra)).toEqual(['OrgForgePortal', 'OrgForgePortalEdge', 'OrgForgePortalZone', 'OrgForgePortalCertificate']);
    expect(sentNames(management)).toEqual(['OrgForgePortalManagementRead']);
  });

  it.each([
    ['wrong-account binding', (scoped: PortalStackClients) => ({ ...scoped, orgInfraHome: { ...scoped.orgInfraHome, accountId: '333333333333' } })],
    ['wrong-Region binding', (scoped: PortalStackClients) => ({ ...scoped, orgInfraEdge: { ...scoped.orgInfraEdge, region: 'eu-west-1' } })],
    ['swapped accounts', (scoped: PortalStackClients) => ({ ...scoped, managementHome: scoped.orgInfraHome, orgInfraHome: scoped.managementHome })],
    ['one sender labelled as two differently scoped clients', (scoped: PortalStackClients) => ({ ...scoped, managementHome: { ...scoped.managementHome, client: scoped.orgInfraHome.client } })],
  ])('denies %s before reads', async (_label, change) => {
    const scoped = clients();
    const verify = vi.fn(async () => pins());
    await expect(readPortalStackOwnership(expected, change(scoped), verify)).rejects.toMatchObject({ reason: 'client-scope' });
    expect(verify).not.toHaveBeenCalled();
    expect(sentNames(scoped.orgInfraHome)).toEqual([]);
  });

  it.each([
    { managementAccountId: '333333333333' }, { orgInfraAccountId: expected.managementAccountId },
    { homeRegion: 'us-gov-west-1' }, { homeRegion: 'zz-unknown-1' }, { installationId: 'invalid' },
  ])('denies foreign or malformed expected installation coordinates: %j', async (change) => {
    await expect(readPortalStackOwnership({ ...expected, ...change }, clients(), async () => pins()))
      .rejects.toMatchObject({ reason: 'installation-coordinates' });
  });

  it.each([
    ['claimed receipt object', owned()],
    ['closed binding candidate', { version: 1, mode: 'closed', ownedStacks: {}, ...expected }],
  ])('does not take a %s as verification', async (_label, assertion) => {
    const scoped = clients([nativeStack()]);
    await expect(readPortalStackOwnership(expected, scoped, assertion as never)).rejects.toMatchObject({ reason: 'receipt-unavailable' });
    expect(sentNames(scoped.orgInfraHome)).toEqual([]);
  });

  it.each([
    ['closed candidate', { version: 1, mode: 'closed', ownedStacks: {}, ...expected }],
    ['omitted slots', { ...pins(), stacks: { regional: { state: 'owned', stackId: regionalId } } }],
    ['extra scope', { ...pins(), stacks: { ...pins().stacks, source: { state: 'unrecorded' } } }],
    ['claimed unrecorded with an ID', { ...pins(), stacks: { ...pins().stacks, regional: { state: 'unrecorded', stackId: regionalId } } }],
    ['other installation', { ...owned(), installationId: 'org-forge:111111111111:o-otherorg' }],
    ['other member account', { ...owned(), orgInfraAccountId: '333333333333' }],
    ['other management account', { ...owned(), managementAccountId: '333333333333' }],
    ['other home Region', { ...owned(), homeRegion: 'us-east-1' }],
    ['pin from the wrong target', pins({ regional: { state: 'owned', stackId: edgeId } })],
  ])('rejects invalid receipt verifier response (%s) before native reads', async (_label, receipt) => {
    const scoped = clients([nativeStack()]);
    await expect(readPortalStackOwnership(expected, scoped, async () => receipt as PortalStackPinSnapshot))
      .rejects.toMatchObject({ reason: 'receipt-invalid' });
    expect(sentNames(scoped.orgInfraHome)).toEqual([]);
  });

  it('does not leak verifier diagnostics or read native stacks when verification fails', async () => {
    const scoped = clients();
    await expect(readPortalStackOwnership(expected, scoped, async () => { throw new Error('sensitive token/receipt'); }))
      .rejects.toMatchObject({ reason: 'receipt-unavailable', message: 'portal stack ownership: receipt-unavailable' });
    expect(sentNames(scoped.orgInfraHome)).toEqual([]);
  });

  it.each([undefined, regionalId])('blocks verified pending creation (stack ID %s) even if not yet visible', async (stackId) => {
    await expect(readPortalStackOwnership(expected, clients(), async () => pins({ regional: { state: 'pending', stackId } })))
      .rejects.toMatchObject({ reason: 'pending-receipt', target: 'regional' });
  });

  it.each(['certificate', 'managementReaders'] as const)('blocks all three native readers on a pending trailing %s slot', async (target) => {
    const scoped = clients([nativeStack()]);
    await expect(readPortalStackOwnership(expected, scoped, async () => pins({ [target]: { state: 'pending' } })))
      .rejects.toMatchObject({ reason: 'pending-receipt', target });
    for (const route of Object.values(scoped)) expect(route.client.send).not.toHaveBeenCalled();
  });

  it('requires recovery rather than treating a missing pinned stack as a fresh create', async () => {
    await expect(readPortalStackOwnership(expected, clients(), async () => owned()))
      .rejects.toMatchObject({ reason: 'missing-owned-stack', target: 'regional' });
  });

  it('does not adopt a matching name, coordinates and installation tag without a verified pin', async () => {
    await expect(readPortalStackOwnership(expected, clients([nativeStack()]), async () => pins()))
      .rejects.toMatchObject({ reason: 'unrecorded-stack', target: 'regional' });
  });

  it.each([
    ['name', { StackName: 'OrgForgePortalOther' }],
    ['replaced ID', { StackId: regionalId.replace('123456789abc', '123456789def') }],
    ['ARN account', { StackId: regionalId.replace('222222222222', '333333333333') }],
    ['ARN Region', { StackId: regionalId.replace('eu-west-1', 'us-east-1') }],
    ['ARN partition', { StackId: regionalId.replace('arn:aws:', 'arn:aws-cn:') }],
    ['ARN service', { StackId: regionalId.replace('cloudformation', 's3') }],
    ['ARN stack path', { StackId: regionalId.replace('stack/OrgForgePortal/', 'stack/OrgForgePortalOther/') }],
    ['extra ARN path', { StackId: `${regionalId}/other` }],
    ['empty ARN ID', { StackId: regionalId.slice(0, regionalId.lastIndexOf('/') + 1) }],
    ['missing stack ID', { StackId: undefined }],
  ])('denies a mismatch in native %s', async (_label, change) => {
    await expect(readPortalStackOwnership(expected, clients([nativeStack(change)]), async () => owned()))
      .rejects.toMatchObject({ reason: 'stack-identity', target: 'regional' });
  });

  it.each([
    undefined, [], [{ Key: 'org-forge:installation', Value: 'org-forge:111111111111:o-foreign' }],
    [{ Key: 'org-forge:installation', Value: expected.installationId }, { Key: 'org-forge:installation', Value: expected.installationId }],
  ])('denies missing, foreign or ambiguous native installation tags (%j)', async (Tags) => {
    await expect(readPortalStackOwnership(expected, clients([nativeStack({ Tags })]), async () => owned()))
      .rejects.toMatchObject({ reason: 'installation-tag', target: 'regional' });
  });

  it.each(['REVIEW_IN_PROGRESS', 'CREATE_IN_PROGRESS', 'UPDATE_IN_PROGRESS', 'UPDATE_COMPLETE_CLEANUP_IN_PROGRESS',
    'UPDATE_ROLLBACK_COMPLETE', 'DELETE_COMPLETE', 'ROLLBACK_COMPLETE', 'IMPORT_COMPLETE', undefined])
  ('does not admit a native %s stack or mark it absent', async (StackStatus) => {
    await expect(readPortalStackOwnership(expected, clients([nativeStack({ StackStatus: StackStatus as Stack['StackStatus'] })]), async () => owned()))
      .rejects.toMatchObject({ reason: 'unsettled-stack', target: 'regional' });
  });

  it('distinguishes an unrecorded, not-yet-tagged CREATE review from native absence', async () => {
    await expect(readPortalStackOwnership(expected, clients([nativeStack({ StackStatus: 'REVIEW_IN_PROGRESS', Tags: undefined })]), async () => pins()))
      .rejects.toMatchObject({ reason: 'unsettled-stack', target: 'regional' });
  });

  it.each([
    cfnError('AccessDenied', 'Stack with id OrgForgePortal does not exist'),
    cfnError('ValidationError', 'Stack with id OrgForgePortalEdge does not exist'),
    cfnError('ValidationError', 'Role does not exist'),
    cfnError('ValidationError', 'Stack with id OrgForgePortal does not exist (secret context)'),
    cfnError('Throttling', 'private context'),
  ])('never turns an inexact missing response or read denial into absence (%s)', async (error) => {
    await expect(readPortalStackOwnership(expected, clients(error), async () => pins()))
      .rejects.toMatchObject({ reason: 'stack-unreadable', target: 'regional', message: 'portal stack ownership regional: stack-unreadable' });
  });

  it.each([[], [nativeStack(), nativeStack()], { $metadata: {} }, { $metadata: {}, Stacks: [nativeStack()], NextToken: 'unexpected' }])
  ('does not admit empty, ambiguous, or paginated named DescribeStacks replies', async (response) => {
    await expect(readPortalStackOwnership(expected, clients(response), async () => owned()))
      .rejects.toMatchObject({ reason: 'stack-unreadable', target: 'regional' });
  });

  it('fails the whole read even when only the retained-domain target is unreadable', async () => {
    const scoped = clients();
    scoped.orgInfraEdge = client(expected.orgInfraAccountId, 'us-east-1', { OrgForgePortalCertificate: cfnError('AccessDenied', 'private context') });
    await expect(readPortalStackOwnership(expected, scoped, async () => pins()))
      .rejects.toMatchObject({ reason: 'stack-unreadable', target: 'certificate' });
  });
});
