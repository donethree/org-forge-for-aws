import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';

test('scaffold contracts', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  for (const s of ['config:check', 'org-forge:preflight', 'synth', 'test']) {
    expect(pkg.scripts[s]).toBeTruthy();
  }
  expect(pkg.engines.node).toMatch(/^>=22/);
  expect(JSON.parse(readFileSync('tsconfig.json', 'utf8')).compilerOptions.strict).toBe(true);
});
