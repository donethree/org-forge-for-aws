import { expect, test } from 'vitest';
import { CommandFailed, runCommand } from '../lib/bootstrap/run-command.js';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('cwd applies only to the child; the controller never changes its process working directory', async () => {
  const parent = process.cwd(); const dir = mkdtempSync(join(tmpdir(), 'org-forge-command-cwd-'));
  try {
    writeFileSync(join(dir, 'input.txt'), 'private project bytes');
    const result = await runCommand(process.execPath, ['-e', "console.log(process.cwd()); console.log(require('node:fs').readFileSync('input.txt','utf8'))"], { cwd: dir });
    expect(result.stdout).toContain(realpathSync(dir)); expect(result.stdout).toContain('private project bytes'); expect(process.cwd()).toBe(parent);
  } finally { rmSync(dir, { recursive: true }); }
});

test('timeout kills a child that ignores SIGTERM and reports a bounded timeout error', async () => {
  const start = Date.now();
  await expect(runCommand(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setTimeout(() => process.exit(0), 1500)"], { timeoutMs: 150 }))
    .rejects.toThrow(/timed out/i);
  expect(Date.now() - start).toBeLessThan(5000);
}, 6000);

test.each(['stdout', 'stderr'])('large %s output is terminated at the configured byte cap', async (stream) => {
  await expect(runCommand(process.execPath, ['-e', `process.${stream}.write('é'.repeat(4096)); setTimeout(() => {}, 200)`],
    { maxOutputBytes: 4096, timeoutMs: 2000 })).rejects.toThrow(/output|exceed|4096/i);
});

test('a signalled subprocess reports the signal rather than an invented numeric exit status', async () => {
  await expect(runCommand(process.execPath, ['-e', "process.kill(process.pid, 'SIGTERM')"], {})).rejects.toThrow(/SIGTERM/);
});

test('spawn errors remain CommandFailed and explicit/environment credentials are redacted', async () => {
  await expect(runCommand('/nonexistent-org-forge-executable', [], {})).rejects.toBeInstanceOf(CommandFailed);
  const result = await runCommand(process.execPath, ['-e', "console.error(process.env.AWS_SECRET_ACCESS_KEY + ' custom-secret'); process.exit(2)"],
    { env: { ...process.env, AWS_SECRET_ACCESS_KEY: 'source-secret-123' }, redact: [/custom-secret/g] }).catch((error) => error);
  expect(result).toBeInstanceOf(CommandFailed);
  expect(result.message).not.toContain('source-secret-123');
  expect(result.message).not.toContain('custom-secret');
  expect(result.exitCode).toBe(2);
});
