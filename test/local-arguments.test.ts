import { expect, test } from 'vitest';
import { parseProfileArgs, parsePipelineArgs } from '../bin/support/arguments.js';

test('setup uses conventional profiles without accepting profile-name arguments', () => {
  expect(parseProfileArgs(['setup', '--org'])).toMatchObject({ command: 'setup', scope: { org: true }, access: 'admin', dryRun: false });
  expect(parseProfileArgs(['setup', '--org-debug'])).toMatchObject({ scope: { org: true }, access: 'debug' });
  expect(parseProfileArgs(['--', 'setup', '--project', 'payments', '--dry-run'])).toMatchObject({ scope: { project: 'payments' }, access: 'admin', dryRun: true });
  expect(parseProfileArgs(['setup', '--project-debug', 'payments', '--yes'])).toMatchObject({ scope: { project: 'payments' }, access: 'debug', yes: true });
  expect(() => parseProfileArgs(['setup', '--org', '--profile', 'management'])).toThrow(/unsupported/i);
});
test.each([
  ['setup'], ['setup', '--org', '--project', 'payments'], ['setup', '--org', '--org'], ['setup', '--project', '../other'],
  ['setup', '--project'], ['setup', '--org', '--unknown'],
  ['setup', '--org', '--org-debug'], ['setup', '--org-debug', '--project', 'payments'], ['setup', '--org-debug', '--org-debug'],
  ['setup', '--project-debug'], ['setup', '--project-debug', '../bad'], ['setup', '--project-debug', 'a'.repeat(41)],
  ['setup', '--org', '--project-debug', 'payments'], ['setup', '--org-debug', '--project-debug', 'payments'],
  ['setup', '--project', 'payments', '--project-debug', 'payments'], ['setup', '--project-debug', 'payments', '--project-debug', 'payments'],
])('ambiguous setup arguments are rejected: %j', (...args) => expect(() => parseProfileArgs(args)).toThrow());
test('pipeline defaults and exact execution/action options require no profile', () => {
  expect(parsePipelineArgs(['logs', '--org'])).toMatchObject({ command: 'logs', scope: { org: true }, limit: 200 });
  expect(parsePipelineArgs(['status', '--project', 'payments', '--pipeline', 'Application', '--execution', '12345678-1234-1234-1234-123456789abc']))
    .toMatchObject({ pipeline: 'Application', scope: { project: 'payments' } });
});
test.each([
  ['logs', '--project', 'payments'], ['logs', '--org', '--limit', '0'], ['logs', '--org', '--limit', '20001'],
  ['status', '--org', '--action', 'Build'], ['logs', '--org', '--profile', 'admin'], ['logs', '--org', '--execution', 'bad'],
  ['status', '--org-debug'],
  ['status', '--project-debug', 'payments', '--pipeline', 'Application'],
])('unsafe pipeline arguments are rejected: %j', (...args) => expect(() => parsePipelineArgs(args)).toThrow());
test('help is parsed without scope/authentication', () => {
  expect(parseProfileArgs(['--help']).help).toBe(true);
  expect(parsePipelineArgs(['logs', '--help']).help).toBe(true);
});
