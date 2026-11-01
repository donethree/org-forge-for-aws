import { execSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, test } from 'vitest';
import { withAwsCliSession } from '../lib/bootstrap/cli-session.js';

test('credential-process refreshes the original profile instead of recursively resolving the temporary CLI profile', async () => {
  const root = mkdtempSync(join(tmpdir(), "org-forge-cli-'quoted'-"));
  const config = join(root, 'original-config'); const credentials = join(root, 'original-credentials');
  const count = join(root, 'count'); const helper = join(root, 'profile.cjs');
  writeFileSync(credentials, ''); writeFileSync(count, '0');
  writeFileSync(helper, `const fs=require('node:fs');const p=${JSON.stringify(count)};const n=Number(fs.readFileSync(p))+1;fs.writeFileSync(p,String(n));console.log(JSON.stringify({Version:1,AccessKeyId:'fixture-'+n,SecretAccessKey:'dummy-secret',SessionToken:'dummy-token',Expiration:new Date(Date.now()+3600000).toISOString()}));`);
  const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  const original = `[profile original-sso]\ncredential_process = ${quote(process.execPath)} ${quote(helper)}\n`;
  writeFileSync(config, original);
  let temporary = '';
  const parentProfile = process.env.AWS_PROFILE;
  try {
    await withAwsCliSession({ base: { kind: 'profile', profile: 'original-sso', configFile: config, credentialsFile: credentials }, roles: [] }, async (env) => {
      temporary = dirname(env.AWS_CONFIG_FILE!);
      expect(env.AWS_ACCESS_KEY_ID).toBeUndefined(); expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined(); expect(env.AWS_SESSION_TOKEN).toBeUndefined();
      expect(env.AWS_PROFILE).toBe('org-forge-session');
      expect(statSync(env.AWS_CONFIG_FILE!).mode & 0o777).toBe(0o600);
      const text = readFileSync(env.AWS_CONFIG_FILE!, 'utf8');
      expect(text).not.toMatch(/dummy-secret|dummy-token|aws_access_key_id/i);
      const command = text.split('\n').find((line) => line.startsWith('credential_process = '))!.slice('credential_process = '.length);
      const run = () => JSON.parse(execSync(command, { env, encoding: 'utf8', timeout: 20_000 }));
      expect(run()).toMatchObject({ Version: 1, AccessKeyId: 'fixture-1', SessionToken: 'dummy-token', Expiration: expect.stringMatching(/Z$/) });
      expect(run().AccessKeyId).toBe('fixture-2');
      expect(readFileSync(join(temporary, 'chain.json'), 'utf8')).not.toMatch(/dummy-secret|dummy-token/);
    });
    expect(existsSync(temporary)).toBe(false);
    expect(readFileSync(config, 'utf8')).toBe(original);
    expect(process.env.AWS_PROFILE).toBe(parentProfile);
  } finally { rmSync(root, { recursive: true }); }
}, 45_000);

test('temporary nonsecret configuration is removed when an AWS subprocess callback fails', async () => {
  let dir = '';
  await expect(withAwsCliSession({ base: { kind: 'container' }, roles: [] }, async (env) => {
    dir = dirname(env.AWS_CONFIG_FILE!); expect(existsSync(dir)).toBe(true); throw new Error('child failed');
  })).rejects.toThrow('child failed');
  expect(existsSync(dir)).toBe(false);
});
