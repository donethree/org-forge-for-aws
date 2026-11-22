import { expect, test } from 'vitest';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, statSync, appendFileSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mergeProfiles, parseAwsConfig, assertNoCredentialOverrides } from '../bin/support/aws-config.js';
import { withConfigTransaction } from '../bin/support/config-files.js';

const debug = { name: 'source-debug', values: { sso_session: 'forge-debug', sso_account_id: '333333333333', sso_role_name: 'OrgForgeDiagnostics', region: 'us-west-2', output: 'json' } };
const session = { name: 'forge-debug', values: { sso_start_url: 'https://example.awsapps.com/start', sso_region: 'us-east-1', sso_registration_scopes: 'sso:account:access' } };

test('merging preserves unrelated bytes/comments and identical reruns are no-ops', () => {
  const original = '# Personal config\r\n[profile personal]\r\nregion = eu-west-1\r\n# keep this\r\n';
  const merged = mergeProfiles(original, [debug], [session]);
  expect(merged.startsWith(original)).toBe(true);
  expect(parseAwsConfig(merged).section('profile source-debug')).toEqual(debug.values);
  expect(mergeProfiles(merged, [debug], [session])).toBe(merged);
  const changed = mergeProfiles(merged, [{ ...debug, values: { ...debug.values, region: 'eu-west-1' } }], [session]);
  expect(changed.startsWith(original)).toBe(true);
  expect(parseAwsConfig(changed).section('profile source-debug')?.region).toBe('eu-west-1');
});
test.each([
  '[profile same]\nregion = a\n[profile same]\nregion = b\n',
  '[profile same]\nregion = a\nregion = b\n',
])('ambiguous duplicate config fails instead of losing data', (text) => expect(() => parseAwsConfig(text)).toThrow(/duplicate/i));

test('quoted SDK profile names are canonicalized before duplicate/collision checks', () => {
  expect(() => parseAwsConfig('[profile management-debug]\nregion=us-west-2\n[profile "management-debug"]\ncredential_process=must-not-execute\n')).toThrow(/duplicate/i);
});
test.each(['profile', 'sso-session', 'services'])('dotted %s section aliases cannot override the SDK-equivalent section', (prefix) => {
  expect(() => parseAwsConfig(`[${prefix} fixture.debug]\nregion=us-west-2\n[${prefix}.fixture.debug]\ncredential_process=must-not-execute\n`)).toThrow(/duplicate|alias|ambiguous/i);
});
test('existing conventional names cannot be retargeted or mix auth sources', () => {
  const merged = mergeProfiles('', [debug], [session]);
  expect(() => mergeProfiles(merged, [{ ...debug, values: { ...debug.values, sso_account_id: '999999999999' } }], [session])).toThrow(/collision/i);
  expect(() => mergeProfiles(`${merged}\ncredential_process = malicious\n`, [debug], [session])).toThrow(/auth|collision/i);
  expect(() => mergeProfiles(merged, [debug], [{ ...session, values: { ...session.values, sso_start_url: 'https://other.awsapps.com/start' } }])).toThrow(/collision/i);
  expect(() => assertNoCredentialOverrides('[source-debug]\naws_access_key_id = hidden\n', ['source-debug'])).toThrow(/credential/i);
});

test('nested AWS service settings stay separate from profile keys and are preserved byte-for-byte', () => {
  const text = '[profile source-debug]\nsso_session = forge-debug\nsso_account_id = 333333333333\nsso_role_name = OrgForgeDiagnostics\n'
    + 's3 =\n  region = nested-region\n  endpoint_url = https://s3.example.com\n'
    + 'dynamodb =\n  endpoint_url = https://dynamodb.example.com\nregion = us-west-2\noutput = json\n';
  const changed = mergeProfiles(text, [{ ...debug, values: { ...debug.values, region: 'eu-west-1' } }], []);
  expect(changed).toContain('s3 =\n  region = nested-region\n  endpoint_url = https://s3.example.com\ndynamodb =\n  endpoint_url = https://dynamodb.example.com\n');
  expect(parseAwsConfig(changed).section('profile source-debug')?.region).toBe('eu-west-1');
});

async function files(run: (dir: string, configFile: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'forge-config-test-'));
  try { await run(dir, join(dir, 'config')); } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('transaction uses private backup/candidate, atomically replaces config and never writes credentials', async () => files(async (dir, configFile) => {
  const credentialsFile = join(dir, 'credentials'); writeFileSync(configFile, '# original\n'); writeFileSync(credentialsFile, '# untouched\n');
  await withConfigTransaction({ configFile, credentialsFile }, async (tx) => {
    expect(tx.original).toBe('# original\n');
    const path = tx.candidate(mergeProfiles(tx.original, [debug], [session]));
    expect(statSync(path).mode & 0o777).toBe(0o600);
    tx.commit(readFileSync(path, 'utf8'), { installationId: 'org-forge:111111111111:o-example', profiles: ['source-debug'] });
  });
  expect(readFileSync(configFile, 'utf8')).toContain('[profile source-debug]');
  expect(readFileSync(credentialsFile, 'utf8')).toBe('# untouched\n');
  const backup = readdirSync(dir).find((name) => name.includes('.backup-'))!;
  expect(readFileSync(join(dir, backup), 'utf8')).toBe('# original\n');
  expect(statSync(join(dir, backup)).mode & 0o777).toBe(0o600);
}));
test('failed candidate verification preserves config and releases lock', async () => files(async (dir, configFile) => {
  writeFileSync(configFile, '# original\n');
  await expect(withConfigTransaction({ configFile }, async (tx) => { tx.candidate('changed'); throw new Error('role mismatch'); })).rejects.toThrow('role mismatch');
  expect(readFileSync(configFile, 'utf8')).toBe('# original\n');
  await withConfigTransaction({ configFile }, async () => {});
}));
test('concurrent edits, existing locks and symlinks fail without overwriting user changes', async () => files(async (dir, configFile) => {
  writeFileSync(configFile, '# original\n');
  await expect(withConfigTransaction({ configFile }, async (tx) => { appendFileSync(configFile, '# concurrent\n'); tx.commit('changed'); })).rejects.toThrow(/changed|concurrent/i);
  expect(readFileSync(configFile, 'utf8')).toContain('# concurrent');
  writeFileSync(`${configFile}.org-forge.lock`, 'locked');
  await expect(withConfigTransaction({ configFile }, async () => {})).rejects.toThrow(/lock/i);
  const target = join(dir, 'actual'); writeFileSync(target, 'untouched'); const link = join(dir, 'linked'); symlinkSync(target, link);
  await expect(withConfigTransaction({ configFile: link }, async () => {})).rejects.toThrow(/symlink/i);
  expect(readFileSync(target, 'utf8')).toBe('untouched');
}));
