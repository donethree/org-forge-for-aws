import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { expect, test } from 'vitest';
import packageJson from '../package.json' with { type: 'json' };

const require = createRequire(import.meta.url);
const atLeast = (version: string, minimum: number[]) => {
  const parts = version.split('.').map(Number);
  return minimum.every((n, i) => parts[i] === n) || minimum.some((n, i) => parts[i] > n && minimum.slice(0, i).every((p, j) => parts[j] === p));
};
test('installed Vitest and production Zod meet all current patched advisory floors', () => {
  expect(atLeast(require('vitest/package.json').version, [4, 1, 12])).toBe(true);
  expect(atLeast(require('zod/package.json').version, [4, 6, 6])).toBe(true);
});
test('the installed dependency graph contains no vulnerable tinypool version', () => {
  const tree = JSON.parse(execFileSync('pnpm', ['list', '--depth', 'Infinity', '--json'], { encoding: 'utf8', timeout: 30_000, maxBuffer: 20 * 1024 * 1024 }));
  const versions: string[] = [];
  const visit = (value: any) => {
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      if (key === 'tinypool' && (child as any)?.version) versions.push((child as any).version);
      visit(child);
    }
  };
  visit(tree);
  expect(versions.every((v) => atLeast(v, [2, 1, 2]))).toBe(true);
}, 35_000);
test('frozen application installs declare local CDK/tsx and every SDK reader directly', () => {
  expect(packageJson.packageManager).toBe('pnpm@11.10.0'); expect(packageJson.engines.node).toBe('>=22');
  expect(require('aws-cdk/package.json').version).toMatch(/^2\./);
  expect(require('tsx/package.json').version).toMatch(/^4\./);
  for (const service of ['cloudformation', 'codepipeline', 'codebuild', 'codecommit', 'eventbridge', 'kms', 'ecr']) {
    const name = `@aws-sdk/client-${service}`;
    expect(Object.keys(packageJson.dependencies)).toContain(name);
    expect(require(name + '/package.json').version).toMatch(/^3\./);
  }
});
