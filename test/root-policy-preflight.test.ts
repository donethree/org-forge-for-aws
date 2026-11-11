import { expect, test } from 'vitest';
import { createPreflightClients } from '../lib/bootstrap/preflight.js';

function clients(pages: Record<string, { Roots?: { Id: string; PolicyTypes?: { Type: string; Status: string }[] }[]; NextToken?: string }>) {
  const tokens: (string | undefined)[] = [];
  const fake = class {
    async send(command: any) {
      if (command.constructor.name !== 'ListRootsCommand') throw new Error('unexpected command');
      tokens.push(command.input.NextToken);
      return pages[command.input.NextToken ?? 'first'] ?? {};
    }
  };
  return { tokens, clients: createPreflightClients({ region: 'us-west-2', profile: 'fixture', credentials: () => ({}),
    constructors: { sts: fake, orgs: fake, sso: fake } }) };
}

test('root discovery reads past an empty first page and preserves actual root policy status', async () => {
  const f = clients({ first: { Roots: [], NextToken: 'second' }, second: { Roots: [{ Id: 'r-native', PolicyTypes: [{ Type: 'SERVICE_CONTROL_POLICY', Status: 'PENDING_ENABLE' }] }] } });
  await expect(f.clients.orgs.listRoots()).resolves.toEqual({ RootId: 'r-native', PolicyTypes: [{ Type: 'SERVICE_CONTROL_POLICY', Status: 'PENDING_ENABLE' }] });
  expect(f.tokens).toEqual([undefined, 'second']);
});

test('root discovery rejects repeated pagination instead of silently assuming SCP enablement', async () => {
  const f = clients({ first: { Roots: [], NextToken: 'repeat' }, repeat: { Roots: [], NextToken: 'repeat' } });
  await expect(f.clients.orgs.listRoots()).rejects.toThrow(/pagination|token/i);
});

test('multiple native roots cannot be silently reduced to the first root policy status', async () => {
  const f = clients({ first: { Roots: [{ Id: 'r-first', PolicyTypes: [{ Type: 'SERVICE_CONTROL_POLICY', Status: 'ENABLED' }] }], NextToken: 'second' },
    second: { Roots: [{ Id: 'r-other' }] } });
  await expect(f.clients.orgs.listRoots()).rejects.toThrow(/root|ambiguous/i);
});
