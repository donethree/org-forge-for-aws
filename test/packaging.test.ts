import { execSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { expect, test } from 'vitest';

test('template packaging is shippable', () => {
  expect(existsSync('LICENSE'), 'LICENSE exists').toBe(true);
  expect(readFileSync('LICENSE', 'utf8')).toContain('Apache License');
  expect(readFileSync('LICENSE', 'utf8')).toContain('Version 2.0');
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  expect(pkg.license).toBe('Apache-2.0');
  expect(pkg.repository).toBeTruthy();
  expect(pkg.engines?.node).toMatch(/^>=22/);
  const tracked = execSync('git ls-files', { encoding: 'utf8' }).split('\n').filter(Boolean);
  expect(tracked.filter((f) => f.startsWith('docs/superpowers'))).toEqual([]);
  expect(tracked).toContain('README.md');
});
