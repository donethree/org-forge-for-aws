import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test } from 'vitest';
import { packageTemplate, selectTemplateFiles } from '../lib/packaging/template-files.js';

const forbidden = ['.git/config', '.superpowers/private.md', 'docs/superpowers/plan.md', 'docs/SUPERPOWERS/private.md', 'cdk.out/private.json', 'node_modules/private.json', '.env', '.DS_Store', '__MACOSX/private.txt',
  'config/organization.config.ts', 'config/organization.generated.ts', 'config/projects/private.project.ts', 'config/projects/example.project.ts', 'docs/.aws/credentials', 'docs/private.key'];
test('selection excludes state, local configuration, credentials, dependencies and platform metadata even if tracked', () => {
  const safe = ['README.md', 'LICENSE', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'vitest.config.ts', 'vitest.operator.config.ts',
    'lib/index.ts', 'config/organization.config.example.ts'];
  expect(selectTemplateFiles([...safe, ...forbidden]).sort()).toEqual(safe.sort());
  expect(() => selectTemplateFiles(['docs/../../private.ts'])).toThrow(/path/i);
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'org-forge-package-')); const repository = join(root, 'repo'); mkdirSync(repository);
  const git = (...args: string[]) => execFileSync('git', ['-C', repository, ...args], { encoding: 'utf8', timeout: 30_000 });
  git('init', '-b', 'main'); git('config', 'user.name', 'Archive Fixture'); git('config', 'user.email', 'fixture@example.com');
  const put = (path: string, body: string) => { mkdirSync(dirname(join(repository, path)), { recursive: true }); writeFileSync(join(repository, path), body); };
  put('package.json', JSON.stringify({ name: 'template-fixture', private: true, type: 'module', license: 'Apache-2.0' })); put('pnpm-lock.yaml', 'lockfileVersion: "9.0"\n');
  for (const path of ['README.md', 'LICENSE', 'pnpm-workspace.yaml', 'config/organization.config.example.ts']) { mkdirSync(dirname(join(repository, path)), { recursive: true }); copyFileSync(path, join(repository, path)); }
  put('lib/index.ts', 'export const safe = true;\n');
  for (const path of forbidden.filter((p) => !p.startsWith('.git/'))) put(path, '987654321098 PRIVATE-ACCOUNT@private.example\n');
  git('add', '-f', '.'); git('commit', '-qm', 'fixture with private local state');
  return { root, repository, git, put, output: join(root, "template 'quoted'.zip") };
}
test('a real archive contains committed safe blobs and replacement config, never original account IDs/private email', async () => {
  const f = fixture();
  try {
    const result = await packageTemplate({ repository: f.repository, revision: 'HEAD', output: f.output });
    const entries = execFileSync('unzip', ['-Z1', result.path], { encoding: 'utf8' }).split('\n').filter((p) => p && !p.endsWith('/'));
    for (const path of forbidden) if (!path.startsWith('config/organization.')) expect(entries).not.toContain(path);
    expect(entries.sort()).toEqual(result.files.sort());
    const extracted = join(f.root, 'extracted'); mkdirSync(extracted); execFileSync('unzip', ['-q', result.path, '-d', extracted]);
    for (const path of ['LICENSE', 'README.md', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'config/organization.config.ts', 'config/organization.generated.ts', 'config/organization.config.example.ts']) expect(existsSync(join(extracted, path))).toBe(true);
    expect(readFileSync(join(extracted, 'LICENSE'), 'utf8')).toContain('Apache License');
    for (const path of result.files) {
      const body = readFileSync(join(extracted, path), 'utf8'); expect(body).not.toContain('987654321098'); expect(body).not.toContain('PRIVATE-ACCOUNT@private.example');
    }
    expect(readFileSync(join(extracted, 'config/organization.config.ts'), 'utf8')).toContain('organization.config.example');
    expect(readFileSync(join(extracted, 'config/organization.generated.ts'), 'utf8')).toContain("managementAccountId: ''");
    const imports = ['organization.config.ts', 'organization.generated.ts'].map((name) => `import(${JSON.stringify(pathToFileURL(join(extracted, 'config', name)).href)})`).join(',');
    const loaded = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
      `const [c,g]=await Promise.all([${imports}]);console.log(JSON.stringify({organizationName:c.default.organizationName,foundation:c.default.foundation,projects:c.default.projects,managementAccountId:g.default.managementAccountId,accountIds:g.default.accountIds}));`],
    { encoding: 'utf8', timeout: 30_000 });
    expect(JSON.parse(loaded)).toEqual({ organizationName: 'example-org',
      foundation: { orgInfra: { accountName: 'org-infra' }, dns: { accountName: 'dns', enabled: true } },
      projects: [], managementAccountId: '', accountIds: { orgInfra: '' } });
    expect(readdirSync(f.root).sort()).toEqual(['extracted', 'repo', "template 'quoted'.zip"].sort());
    await expect(packageTemplate({ repository: f.repository, revision: 'HEAD', output: f.output })).rejects.toThrow(/exist/i);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
}, 40_000);
test('dirty tracked trees and a selected symlink are refused without an archive or dereferencing outside files', async () => {
  const f = fixture();
  try {
    f.put('README.md', 'dirty tracked edit');
    await expect(packageTemplate({ repository: f.repository, revision: 'HEAD', output: f.output })).rejects.toThrow(/dirty|tracked/i);
    expect(existsSync(f.output)).toBe(false);
    f.git('add', 'README.md'); f.git('commit', '-qm', 'updated README');
    const outside = join(f.root, 'outside-secret.md'); writeFileSync(outside, 'must not dereference');
    symlinkSync(outside, join(f.repository, 'docs', 'outside-link.md')); f.git('add', 'docs/outside-link.md'); f.git('commit', '-qm', 'malicious selected symlink');
    await expect(packageTemplate({ repository: f.repository, revision: 'HEAD', output: f.output })).rejects.toThrow(/symlink/i);
    expect(existsSync(f.output)).toBe(false); expect(readFileSync(outside, 'utf8')).toBe('must not dereference');
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});
