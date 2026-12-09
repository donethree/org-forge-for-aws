import { expect, test, vi } from 'vitest';
import { ListAccountsCommand, ListAccountsForParentCommand, ListOrganizationalUnitsForParentCommand, ListRootsCommand, ListPoliciesForTargetCommand, type OrganizationsClient } from '@aws-sdk/client-organizations';
import { projectStackName } from '../lib/config/names.js';
import { readScpEvidence, resolveScpTargets, type ScpReaders } from '../lib/policies/evidence.js';
import { createScpOrgReaders } from '../lib/policies/organizations-reader.js';
import { scpFixture, applications, payments, manual, source, retained, imported, beta, root } from './fixtures/scp-evidence.js';

test('exact native OUs include retained accounts, not shared source or imports; a repo-only OU can be empty', () => {
  const { config, inventory, live } = scpFixture();
  const targets = resolveScpTargets(config, inventory, live);
  expect(targets.get('project/payments')).toEqual({ key: 'project/payments', id: payments, parentId: applications, accounts: [beta, retained] });
  expect(targets.get('project/manual')?.accounts).toEqual([]);
  expect(targets.get('root')?.accounts).toEqual(['111111111111', source, beta, retained, imported]);
});

test('a verified completed pending project is not eligible for SCPs and does not break other scopes', () => {
  const { config, inventory, live } = scpFixture();
  const name = projectStackName('manual');
  inventory.manifest.stacks[name] = { state: 'pending', accountKeys: [], template: structuredClone(inventory.stacks[name].template) };
  config.projects[1].scps = [];
  expect(resolveScpTargets(config, inventory, live).get('project/manual')).toBeUndefined();
  const pending = inventory.manifest.stacks[name].template!;
  pending.Resources.ProjectOU.Properties!.Name = 'Wrong';
  expect(() => resolveScpTargets(config, inventory, live)).toThrow(/pending.*intent/i);
});

test('compares the hierarchy walk to all organization accounts, including those with only custom SCPs', async () => {
  const { installation } = scpFixture();
  const prefix = `arn:aws:organizations::${installation.managementAccountId}:`;
  const account = (id: string) => ({ Id: id, Arn: `${prefix}account/${installation.organizationId}/${id}` });
  const send = vi.fn(async (command: ListRootsCommand | ListAccountsCommand | ListAccountsForParentCommand | ListOrganizationalUnitsForParentCommand) => {
    if (command instanceof ListRootsCommand) return { Roots: [{ Id: root, Arn: `${prefix}root/${installation.organizationId}/${root}`, PolicyTypes: [{ Type: 'SERVICE_CONTROL_POLICY', Status: 'ENABLED' }] }] };
    if (command instanceof ListAccountsForParentCommand) return { Accounts: [account(installation.managementAccountId)] };
    if (command instanceof ListAccountsCommand) return { Accounts: [account(installation.managementAccountId), account(retained)] };
    return { OrganizationalUnits: [] };
  });
  const org = createScpOrgReaders({ send } as unknown as OrganizationsClient);
  await expect(org.readHierarchy(installation)).rejects.toThrow(/account.*disagree/i);
});

test.each(['replacement', 'wrong parent', 'foreign stack', 'missing physical ID', 'cycle', 'duplicate account'])(
  'rejects invalid native or live evidence (%s)', (kind) => {
    const { config, inventory, live } = scpFixture();
    const stack = inventory.stacks[projectStackName('payments')];
    if (kind === 'replacement') { live.ous[1].id = 'ou-demo-replaced1'; live.accounts = live.accounts.filter((x) => x.parentId !== payments); }
    if (kind === 'wrong parent') live.ous[1].parentId = root;
    if (kind === 'foreign stack') stack.tags['org-forge:installation'] = 'foreign';
    if (kind === 'missing physical ID') delete stack.physicalIds.ProjectOU;
    if (kind === 'cycle') live.ous[0].parentId = payments;
    if (kind === 'duplicate account') live.accounts.push({ id: beta, parentId: manual });
    expect(() => resolveScpTargets(config, inventory, live)).toThrow();
  });

test('inventory includes direct external policies and rejects disagreement with reverse attachment data', async () => {
  const { config, inventory, live } = scpFixture();
  const full = { id: 'p-FullAWSAccess', name: 'FullAWSAccess', awsManaged: true };
  const external = { id: 'p-other', name: 'Manual', awsManaged: false };
  const readers: ScpReaders = { readInventory: async () => inventory, readStack: async (name) => inventory.stacks[name] ?? null,
    readHierarchy: async () => live, listScpPolicies: async () => [external, full],
    listPoliciesForTarget: async (id) => id === payments ? [full, external] : [full],
    listTargetsForPolicy: async (id) => id === external.id ? [payments] : [manual, applications, root, payments],
    describePolicy: async (id) => ({ ...(id === external.id ? external : full), document: { Version: '2012-10-17', Statement: [] } }),
  };
  const evidence = await readScpEvidence(config, readers);
  expect(evidence.direct.get(payments)).toEqual(['p-FullAWSAccess', 'p-other']);
  await expect(readScpEvidence(config, { ...readers, listTargetsForPolicy: async () => [] })).rejects.toThrow(/attachment.*disagree/i);
});

test('the Organizations adapter follows an empty page, and rejects repeated tokens and duplicate entries', async () => {
  const arn = 'arn:aws:organizations::111111111111:root/o-demoorg000/r-demo';
  const send = vi.fn(async (command: ListRootsCommand | ListPoliciesForTargetCommand) => {
    if (command instanceof ListRootsCommand) return command.input.NextToken ? { Roots: [{ Id: root, Arn: arn, PolicyTypes: [{ Type: 'SERVICE_CONTROL_POLICY', Status: 'ENABLED' }] }] } : { NextToken: 'then-root' };
    return { Policies: [], NextToken: 'loop' };
  });
  const { installation } = scpFixture();
  const client = { send } as unknown as OrganizationsClient;
  await expect(createScpOrgReaders(client).listRoot(installation)).resolves.toEqual({ rootId: root, scpEnabled: true });
  await expect(createScpOrgReaders(client).listPoliciesForTarget(root, installation)).rejects.toThrow(/pagination/);
  const data = { Id: 'p-full', Arn: 'arn:aws:organizations::111111111111:policy/o-demoorg000/service_control_policy/p-full',
    Type: 'SERVICE_CONTROL_POLICY', Name: 'Duplicate', AwsManaged: false };
  send.mockResolvedValueOnce({ Policies: [data, data] } as never);
  await expect(createScpOrgReaders(client).listPoliciesForTarget(root, installation)).rejects.toThrow(/duplicate/);
  send.mockResolvedValueOnce({ Policies: [{ Id: 'p-FullAWSAccess', Name: 'FullAWSAccess', Type: 'SERVICE_CONTROL_POLICY', AwsManaged: true,
    Arn: 'arn:aws:organizations::aws:policy/service_control_policy/p-FullAWSAccess' }], NextToken: null } as never);
  await expect(createScpOrgReaders(client).listPoliciesForTarget(root, installation)).resolves.toEqual([
    { id: 'p-FullAWSAccess', name: 'FullAWSAccess', awsManaged: true },
  ]);
});
