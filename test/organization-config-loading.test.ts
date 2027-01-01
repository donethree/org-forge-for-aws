import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, test } from 'vitest';

const repository = fileURLToPath(new URL('../', import.meta.url));
const tsx = import.meta.resolve('tsx');
const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

function checkout() {
  const directory = mkdtempSync(join(tmpdir(), 'org-forge-config-check-'));
  directories.push(directory);
  const root = join(directory, 'checkout');
  for (const path of ['scripts', 'config']) mkdirSync(join(root, path), { recursive: true });
  for (const path of ['package.json', 'tsconfig.json', 'scripts/check-config.ts', 'config/organization.config.example.ts']) {
    copyFileSync(join(repository, path), join(root, path));
  }
  cpSync(join(repository, 'lib'), join(root, 'lib'), { recursive: true });
  symlinkSync(join(repository, 'node_modules'), join(root, 'node_modules'), 'dir');
  const config = join(root, 'config/organization.config.ts');
  const run = (args: string[] = [], cwd = root) => {
    const result = spawnSync(process.execPath, ['--import', tsx, join(root, 'scripts/check-config.ts'), ...args], { encoding: 'utf8', cwd, timeout: 15_000 });
    if (result.error) throw result.error;
    return result;
  };
  return { config, directory, run };
}

const copyInstruction = 'cp config/organization.config.example.ts config/organization.config.ts';

test('a clean starter validates the example explicitly but will not use or create it as the required config', () => {
  const f = checkout();
  const missing = f.run();
  expect(missing.status).toBe(1);
  expect(missing.stderr).toContain(copyInstruction);
  const example = f.run(['--example']);
  expect(example.status, example.stderr).toBe(0);
  expect(example.stdout).toContain('organization config');
  expect(existsSync(f.config)).toBe(false);
});

test('the checker uses the actual config even from a different working directory, not a valid example', () => {
  const f = checkout();
  writeFileSync(f.config, `import example from './organization.config.example.js';\nexport default { ...example, organizationName: 'invalid NAME' };\n`);
  const invalid = f.run([], f.directory);
  expect(invalid.status).toBe(1);
  expect(invalid.stderr).toContain('organizationName');
  const example = f.run(['--example']);
  expect(example.status, example.stderr).toBe(0);
  writeFileSync(f.config, `import example from './organization.config.example.js';\nexport default { ...example, organizationName: 'different-org' };\n`);
  const valid = f.run([], f.directory);
  expect(valid.status, valid.stderr).toBe(0);
});

test('a missing config dependency is reported as such, not as a missing config entrypoint', () => {
  const f = checkout();
  writeFileSync(f.config, `export { default } from './missing-project.js';\n`);
  const result = f.run();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('missing-project');
  expect(result.stderr).not.toContain(copyInstruction);
});

test('an unrecognized checker flag does not switch config selection or pass validation', () => {
  const f = checkout();
  writeFileSync(f.config, `export { default } from './organization.config.example.js';\n`);
  const result = f.run(['--examples']);
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(/usage/i);
});
