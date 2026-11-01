import { afterEach, expect, test, vi } from 'vitest';
import { createCredentialProvider, type CredentialChain } from '../lib/bootstrap/credentials.js';
import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';

afterEach(() => vi.useRealTimers());
const chain: CredentialChain = { base: { kind: 'profile', profile: 'team-sso' }, roles: [
  { roleArn: 'arn:aws:iam::111111111111:role/OrgForgeDeploymentRole', region: 'us-west-2', sessionName: 'management-hop' },
  { roleArn: 'arn:aws:iam::666666666666:role/OrganizationAccountAccessRole', region: 'eu-west-1', sessionName: 'member-hop' },
] };

test('SDK consumers renew an expiring parent and both role hops after an hour, coalescing concurrent refreshes', async () => {
  vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-01T00:00:00Z'));
  const requests: { role: string; parent: string; region: string }[] = [];
  let baseReads = 0; let roleReads = 0;
  const provider = createCredentialProvider(chain, {
    baseProvider: async () => ({ accessKeyId: `base-${++baseReads}`, secretAccessKey: 'base-secret', expiration: new Date(Date.now() + 3600_000) }),
    stsClient(options) { return { async send(command) {
      const parent = await options.credentials();
      requests.push({ role: command.input.RoleArn!, parent: parent.accessKeyId, region: options.region });
      return { $metadata: {}, Credentials: { AccessKeyId: `role-${++roleReads}`, SecretAccessKey: 'role-secret', SessionToken: 'role-token', Expiration: new Date(Date.now() + 3600_000) } };
    } }; },
  });
  const signedRequests: string[] = [];
  const sdkClient = new CloudFormationClient({ region: 'eu-west-1', credentials: provider, requestHandler: {
    async handle(request: { headers: Record<string, string> }) {
      signedRequests.push(request.headers.authorization);
      return { response: { statusCode: 200, headers: { 'content-type': 'text/xml' },
        body: Buffer.from('<DescribeStacksResponse xmlns="http://cloudformation.amazonaws.com/doc/2010-05-15/"><DescribeStacksResult><Stacks/></DescribeStacksResult><ResponseMetadata><RequestId>fixture</RequestId></ResponseMetadata></DescribeStacksResponse>') } };
    },
  } });
  const first = await provider();
  await sdkClient.send(new DescribeStacksCommand({ StackName: 'Fixture' }));
  expect(first.accessKeyId).toBe('role-2'); expect(first.expiration?.toISOString()).toBe('2026-11-01T01:00:00.000Z');
  vi.setSystemTime(new Date('2026-11-01T00:30:00Z'));
  expect(await provider()).toEqual(first);
  vi.setSystemTime(new Date('2026-11-01T01:00:01Z'));
  const renewed = await Promise.all([provider(), provider()]);
  await sdkClient.send(new DescribeStacksCommand({ StackName: 'Fixture' }));
  expect(renewed.map((c) => c.accessKeyId)).toEqual(['role-4', 'role-4']);
  expect(baseReads).toBe(2);
  expect(signedRequests[0]).toContain('Credential=role-2/');
  expect(signedRequests[1]).toContain('Credential=role-4/');
  expect(requests).toEqual([
    { role: chain.roles[0].roleArn, parent: 'base-1', region: 'us-west-2' },
    { role: chain.roles[1].roleArn, parent: 'role-1', region: 'eu-west-1' },
    { role: chain.roles[0].roleArn, parent: 'base-2', region: 'us-west-2' },
    { role: chain.roles[1].roleArn, parent: 'role-3', region: 'eu-west-1' },
  ]);
});

test.each(['profile', 'container'] as const)('an exhausted %s parent identifies the actual credential source without leaking its error body', async (kind) => {
  const provider = createCredentialProvider({ ...chain, base: kind === 'profile' ? chain.base : { kind: 'container' } }, {
    baseProvider: async () => { throw Object.assign(new Error('expired token SECRET-DO-NOT-LOG'), { name: 'ExpiredToken' }); },
  });
  await expect(provider()).rejects.toThrow(kind === 'profile' ? /team-sso/ : /container/i);
  await expect(provider()).rejects.not.toThrow(/SECRET-DO-NOT-LOG|profile management/);
});

test.each(['missing-expiration', 'expired', 'missing-token'] as const)('STS %s cannot become an indefinitely cached static session', async (damage) => {
  const provider = createCredentialProvider(chain, {
    baseProvider: async () => ({ accessKeyId: 'base', secretAccessKey: 'secret' }),
    stsClient: () => ({ async send() { return { $metadata: {}, Credentials: { AccessKeyId: 'role', SecretAccessKey: 'secret',
      SessionToken: damage === 'missing-token' ? undefined : 'token', Expiration: damage === 'missing-expiration' ? undefined : new Date(damage === 'expired' ? 0 : Date.now() + 3600_000) } }; } }),
  });
  await expect(provider()).rejects.toThrow(/incomplete|expir|session/i);
});

test('role propagation retries are bounded and use the declared role/session rather than an account-wide fallback', async () => {
  const requests: unknown[] = [];
  const provider = createCredentialProvider({ ...chain, roles: [chain.roles[0]] }, {
    baseProvider: async () => ({ accessKeyId: 'base', secretAccessKey: 'secret' }), maxAttempts: 3, delayMs: 0,
    stsClient: () => ({ async send(command) { requests.push(command.input); throw Object.assign(new Error('not yet propagated'), { name: 'AccessDeniedException' }); } }),
  });
  await expect(provider()).rejects.toThrow(/propagat|3 attempts/i);
  expect(requests).toEqual(Array.from({ length: 3 }, () => ({ RoleArn: chain.roles[0].roleArn, RoleSessionName: 'management-hop', DurationSeconds: 3600 })));
});

test('invalid chain coordinates are rejected before resolving any credentials', () => {
  expect(() => createCredentialProvider({ ...chain, roles: [{ ...chain.roles[0], roleArn: 'arn:aws:iam::*:role/Administrator' }] })).toThrow(/role|chain|ARN/i);
});

test('a newly propagated role succeeds without caching a static credential result', async () => {
  let calls = 0;
  const provider = createCredentialProvider({ ...chain, roles: [chain.roles[0]] }, {
    baseProvider: async () => ({ accessKeyId: 'base', secretAccessKey: 'secret' }), delayMs: 0,
    stsClient: () => ({ async send() {
      if (++calls === 1) throw Object.assign(new Error('not found'), { name: 'NoSuchEntityException' });
      return { $metadata: {}, Credentials: { AccessKeyId: 'role', SecretAccessKey: 'secret', SessionToken: 'token', Expiration: new Date(Date.now() + 3600_000) } };
    } }),
  });
  expect((await provider()).accessKeyId).toBe('role'); expect(calls).toBe(2);
});

test('a parent returning an already expired identity still names the upstream profile for recovery', async () => {
  const provider = createCredentialProvider(chain, { baseProvider: async () => ({ accessKeyId: 'base', secretAccessKey: 'secret', expiration: new Date(0) }) });
  await expect(provider()).rejects.toThrow(/team-sso/);
});
