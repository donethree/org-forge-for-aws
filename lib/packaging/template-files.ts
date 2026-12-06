import { execFileSync } from 'node:child_process';
import { chmodSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const roots = new Set(['README.md', 'LICENSE', 'NOTICE', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'tsconfig.json', 'cdk.json', '.gitignore',
  'vitest.config.ts', 'vitest.operator.config.ts']);
const config = new Set(['config/organization.config.example.ts']);
const extensions = /\.(?:[cm]?[jt]sx?|json|ya?ml|md|txt|sh|svg|png|jpe?g)$/i;

/** Fixed path allowlist, not a security scan of arbitrary approved source text. */
export function selectTemplateFiles(tracked: string[]): string[] {
  const selected: string[] = [];
  for (const path of tracked) {
    const parts = path.split('/');
    if (!path || path.startsWith('/') || /[\\\x00-\x1f\x7f]/.test(path) || parts.some((p) => !p || p === '.' || p === '..')) throw new Error('unsafe archive source path');
    if (roots.has(path) || config.has(path)) { selected.push(path); continue; }
    if (parts.some((p, i) => p.startsWith('.') && !(i === 0 && p === '.github') || ['node_modules', 'cdk.out', '__macosx'].includes(p.toLowerCase()))) continue;
    if (path.toLowerCase().startsWith('docs/superpowers/') || !extensions.test(path)) continue;
    if (['bin', 'lib', 'scripts', 'test', 'docs'].includes(parts[0]) && parts.length > 1 || path.startsWith('.github/workflows/') && /\.ya?ml$/.test(path)) selected.push(path);
  }
  return [...new Set(selected)].sort();
}

const generatedPlaceholder = `import type { GeneratedConfig } from '../lib/config/generate.js';

// Disposable discovery projection, never ownership authority. Bootstrap fills these hints.
const generated = {
  managementAccountId: '', organizationId: '', rootId: '', homeRegion: '',
  ouIds: { infrastructure: '', applications: '' }, accountIds: { orgInfra: '', source: '' },
  identityCenter: { instanceArn: '', identityStoreId: '' },
} satisfies GeneratedConfig;
export default generated;
`;

/** Materialize only committed regular blobs; never copy a checkout or follow its links. */
export async function packageTemplate(input: { repository: string; revision: string; output: string }): Promise<{ path: string; files: string[] }> {
  const repository = resolve(input.repository); const output = resolve(input.output);
  if (!output.endsWith('.zip')) throw new Error('template output must be a .zip archive');
  if (existsSync(output)) throw new Error('archive output already exists: choose a new path');
  const git = (...args: string[]) => execFileSync('git', ['--no-pager', '-C', repository, ...args], { timeout: 120_000, maxBuffer: 20 * 1024 * 1024 });
  if (git('status', '--porcelain', '--untracked-files=no').toString('utf8').trim()) throw new Error('dirty tracked tree: commit or preserve your edits before packaging');
  const revision = git('rev-parse', '--verify', '--end-of-options', `${input.revision}^{commit}`).toString('utf8').trim();
  if (!/^[a-f0-9]{40,64}$/.test(revision)) throw new Error('invalid archive revision');
  const entries = git('ls-tree', '-r', '-z', '--full-tree', revision).toString('utf8').split('\0').filter(Boolean).map((line) => {
    const match = /^(\d{6}) (\w+) ([a-f0-9]{40,64})\t([\s\S]+)$/.exec(line);
    if (!match) throw new Error('invalid committed tree entry');
    return { mode: match[1], type: match[2], path: match[4] };
  });
  const selected = selectTemplateFiles(entries.map((entry) => entry.path));
  const byPath = new Map(entries.map((entry) => [entry.path, entry]));
  for (const path of selected) {
    const entry = byPath.get(path)!;
    if (entry.mode === '120000') throw new Error(`selected symlink is unsupported: ${path}`);
    if (entry.type !== 'blob' || !['100644', '100755'].includes(entry.mode)) throw new Error(`unsupported archive entry mode: ${path}`);
  }
  for (const path of ['README.md', 'LICENSE', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', ...config]) if (!selected.includes(path)) throw new Error(`template is missing required safe source: ${path}`);
  const temporary = mkdtempSync(join(tmpdir(), 'org-forge-template-'));
  try {
    const staging = join(temporary, 'source'); mkdirSync(staging, { mode: 0o700 });
    for (const path of selected) {
      const destination = join(staging, path); mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
      writeFileSync(destination, git('show', `${revision}:${path}`)); chmodSync(destination, byPath.get(path)!.mode === '100755' ? 0o755 : 0o644);
    }
    writeFileSync(join(staging, 'config/organization.config.ts'), "export { default } from './organization.config.example.js';\n");
    writeFileSync(join(staging, 'config/organization.generated.ts'), generatedPlaceholder);
    const archive = join(temporary, 'template.zip');
    execFileSync('zip', ['-q', '-X', '-r', archive, '.'], { cwd: staging, timeout: 120_000, maxBuffer: 1024 * 1024 });
    mkdirSync(dirname(output), { recursive: true }); copyFileSync(archive, output, constants.COPYFILE_EXCL);
    return { path: output, files: [...selected, 'config/organization.config.ts', 'config/organization.generated.ts'].sort() };
  } finally { rmSync(temporary, { recursive: true, force: true }); }
}
