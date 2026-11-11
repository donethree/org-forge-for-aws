import { exec } from 'node:child_process';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fromIni } from '@aws-sdk/credential-providers';
import { afterEach, expect, test, vi } from 'vitest';
import { withAwsCliSession } from '../lib/bootstrap/cli-session.js';
import { createCredentialProvider, type CredentialChain } from '../lib/bootstrap/credentials.js';
import { runCommand } from '../lib/bootstrap/run-command.js';

afterEach(() => vi.unstubAllEnvs());
const execute = promisify(exec);
const sourceKey = 'SYNTHETIC_ENV_ACCESS';
const sourceSecret = 'SYNTHETIC_ENV_SECRET_NOT_REAL';
const sourceToken = 'SYNTHETIC_ENV_TOKEN_NOT_REAL';

test.each([false, true])('Environment profile works through parent and real Git credential helper (nested=%s), without source credential precedence or disk persistence', async (nested) => {
  const root = mkdtempSync(join(tmpdir(), 'org-forge-env-source-'));
  const config = join(root, 'source-config'); const credentials = join(root, 'source-credentials'); const guard = join(root, 'deny-external.cjs');
  const management = 'arn:aws:iam::111111111111:role/Management';
  const upstream = 'arn:aws:iam::111111111111:role/EnvironmentBridge';
  const member = 'arn:aws:iam::222222222222:role/OrganizationAccountAccessRole';
  writeFileSync(config, `[profile management]\nrole_arn = ${management}\n${nested ? 'source_profile = upstream' : 'credential_source = Environment'}\nregion = us-west-2\n` +
    (nested ? `[profile upstream]\nrole_arn = ${upstream}\ncredential_source = Environment\nregion = us-west-2\n` : ''));
  writeFileSync(credentials, '');
  // Loaded before the child SDK: a bad/missing endpoint override must fail,
  // never make a request to an AWS service or metadata endpoint.
  writeFileSync(guard, `for(const scheme of ['http','https']){const m=require('node:'+scheme),request=m.request;m.request=function(input,...rest){const host=typeof input==='string'?new URL(input).hostname:input.hostname||input.host;if(host!=='127.0.0.1')throw Error('External networking forbidden in credential fixture');return request.call(this,input,...rest)}};global.fetch=()=>{throw Error('fetch forbidden in credential fixture')};`);
  const requests: { role: string; authorization: string }[] = [];
  const server = createServer((request, response) => {
    let body = ''; request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      const params = new URLSearchParams(body);
      requests.push({ role: params.get('RoleArn') ?? '', authorization: request.headers.authorization ?? '' });
      response.writeHead(200, { 'content-type': 'text/xml' });
      response.end(`<AssumeRoleResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><AssumeRoleResult><Credentials><AccessKeyId>local-${requests.length}</AccessKeyId><SecretAccessKey>local-dummy-secret</SecretAccessKey><SessionToken>local-dummy-token</SessionToken><Expiration>${new Date(Date.now() + 3600_000).toISOString()}</Expiration></Credentials><AssumedRoleUser><AssumedRoleId>fixture:session</AssumedRoleId><Arn>${member}</Arn></AssumedRoleUser></AssumeRoleResult><ResponseMetadata><RequestId>fixture</RequestId></ResponseMetadata></AssumeRoleResponse>`);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  vi.stubEnv('AWS_ENDPOINT_URL_STS', `http://127.0.0.1:${port}`);
  vi.stubEnv('AWS_IGNORE_CONFIGURED_ENDPOINT_URLS', 'false'); vi.stubEnv('AWS_EC2_METADATA_DISABLED', 'true'); vi.stubEnv('AWS_REGION', 'us-west-2');
  vi.stubEnv('AWS_ACCESS_KEY_ID', sourceKey); vi.stubEnv('AWS_SECRET_ACCESS_KEY', sourceSecret); vi.stubEnv('AWS_SESSION_TOKEN', sourceToken);
  vi.stubEnv('ORG_FORGE_SOURCE_AWS_ACCESS_KEY_ID', 'injected-wrong-source');
  const chain: CredentialChain = { base: { kind: 'profile', profile: 'management', configFile: config, credentialsFile: credentials },
    roles: [{ roleArn: member, region: 'us-west-2', sessionName: 'git-member' }] };
  const parentCalls: { role?: string; source: string }[] = [];
  const originalEnvironment = { ...process.env };
  try {
    const provider = createCredentialProvider(chain, {
      baseProvider: fromIni({ profile: 'management', configFilepath: config, filepath: credentials, async roleAssumer(source, params) {
        parentCalls.push({ role: params.RoleArn, source: source.accessKeyId });
        return { accessKeyId: `parent-${parentCalls.length}`, secretAccessKey: 'parent-dummy-secret', sessionToken: 'parent-dummy-token', expiration: new Date(Date.now() + 3600_000) };
      } }),
      stsClient(options) { return { async send(command) {
        parentCalls.push({ role: command.input.RoleArn, source: (await options.credentials()).accessKeyId });
        return { $metadata: {}, Credentials: { AccessKeyId: 'parent-final-member', SecretAccessKey: 'parent-member-secret', SessionToken: 'parent-member-token', Expiration: new Date(Date.now() + 3600_000) } };
      } }; },
    });
    expect((await provider()).accessKeyId).toBe('parent-final-member');
    expect(parentCalls[0].source).toBe(sourceKey);
    expect(parentCalls.map((r) => r.role)).toEqual(nested ? [upstream, management, member] : [management, member]);
    await withAwsCliSession(chain, async (env) => {
      for (const key of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN']) expect(env[key]).toBeUndefined();
      expect(env.AWS_PROFILE).toBe('org-forge-session');
      const text = readFileSync(env.AWS_CONFIG_FILE!, 'utf8');
      const command = text.split('\n').find((line) => line.startsWith('credential_process = '))!.slice('credential_process = '.length);
      const run = async () => JSON.parse((await execute(command, { env: { ...env, NODE_OPTIONS: `--require ${JSON.stringify(guard)}` }, timeout: 20_000, maxBuffer: 1024 * 1024 })).stdout);
      const first = await run(); const second = await run();
      expect(first).toMatchObject({ Version: 1, AccessKeyId: `local-${nested ? 3 : 2}`, SessionToken: 'local-dummy-token' });
      expect(second.AccessKeyId).toBe(`local-${nested ? 6 : 4}`);
      const hops = nested ? [upstream, management, member] : [management, member];
      expect(requests.map((r) => r.role)).toEqual([...hops, ...hops]);
      expect(requests[0].authorization).toContain(`Credential=${sourceKey}/`);
      expect(requests[hops.length].authorization).toContain(`Credential=${sourceKey}/`);
      const directory = dirname(env.AWS_CONFIG_FILE!);
      for (const name of readdirSync(directory)) {
        const contents = readFileSync(join(directory, name), 'utf8');
        for (const secret of [sourceKey, sourceSecret, sourceToken, 'local-dummy-secret', 'local-dummy-token']) expect(contents).not.toContain(secret);
      }
    });
    expect(process.env).toEqual(originalEnvironment);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    rmSync(root, { recursive: true, force: true });
  }
}, 45_000);

test('bridged upstream secrets are redacted on subprocess errors, while the outer CLI receives no direct credentials', async () => {
  vi.stubEnv('AWS_ACCESS_KEY_ID', sourceKey); vi.stubEnv('AWS_SECRET_ACCESS_KEY', sourceSecret); vi.stubEnv('AWS_SESSION_TOKEN', sourceToken);
  await withAwsCliSession({ base: { kind: 'profile', profile: 'synthetic' }, roles: [] }, async (env) => {
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    const script = `process.stderr.write(process.env.ORG_FORGE_SOURCE_AWS_SECRET_ACCESS_KEY||'missing-bridge');process.exit(1)`;
    await expect(runCommand(process.execPath, ['-e', script], { env })).rejects.toThrow('[redacted]');
    await expect(runCommand(process.execPath, ['-e', script], { env })).rejects.not.toThrow(sourceSecret);
  });
});

test('container CLI sessions do not forward ambient or injected source credentials', async () => {
  vi.stubEnv('AWS_ACCESS_KEY_ID', sourceKey); vi.stubEnv('AWS_SECRET_ACCESS_KEY', sourceSecret);
  vi.stubEnv('ORG_FORGE_SOURCE_AWS_SECRET_ACCESS_KEY', 'injected-secret');
  await withAwsCliSession({ base: { kind: 'container' }, roles: [] }, async (env) => {
    expect(env.AWS_ACCESS_KEY_ID).toBeUndefined(); expect(env.ORG_FORGE_SOURCE_AWS_SECRET_ACCESS_KEY).toBeUndefined();
  });
});
