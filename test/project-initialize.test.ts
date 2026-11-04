import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, test } from 'vitest';
import { initializeProject } from '../lib/project-delivery/initialize.js';
import { deliveryAssemblyFixture, deliveryFixture } from './fixtures/delivery.js';

const commit = 'a'.repeat(40);
function fixture(state = 'absent') {
  const root = mkdtempSync(join(tmpdir(), 'org-forge-init-state-')); const directory = join(root, 'checkout');
  const f = { contract: deliveryFixture().contract, state, head: commit, events: [] as string[], failure: '', cleanupCount: 0, deploys: 0, changedHead: false, changedContract: false, unsafeAssembly: false };
  const deps = {
    async readContract(key: string) { expect(key).toBe('payments'); f.events.push('contract'); return structuredClone(f.contract); },
    async inspectInstalled() { f.events.push('inspect'); return { state: f.failure === 'verify' && f.deploys ? 'failed' : f.state } as any; },
    async getBranchHead(q: any) { expect(q).toEqual({ repositoryName: 'payments', branchName: 'main' }); f.events.push('head'); return f.head || null; },
    async checkout(_c: any, sha: string) {
      f.events.push('checkout'); expect(sha).toBe(commit);
      mkdirSync(directory, { recursive: true });
      if (f.failure === 'checkout') { rmSync(directory, { recursive: true }); throw new Error('checkout failed'); }
      writeFileSync(join(directory, 'package.json'), JSON.stringify({ devDependencies: { 'aws-cdk': '2.1145.0', 'aws-cdk-lib': '2.273.0' } }));
      writeFileSync(join(directory, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n'); writeFileSync(join(directory, 'cdk.json'), JSON.stringify({ app: 'synthetic-fixture-not-executed' }));
      return { directory, async cleanup() { f.cleanupCount++; rmSync(directory, { recursive: true }); } };
    },
    async run(command: string, args: string[], opts: any) {
      expect(command).toBe('pnpm'); expect(opts.cwd).toBe(directory);
      const phase = args[0] === 'install' ? 'install' : 'synth'; f.events.push(phase);
      if (phase === 'install') {
        expect(args).toEqual(['install', '--frozen-lockfile']); mkdirSync(join(directory, 'node_modules', '.bin'), { recursive: true }); writeFileSync(join(directory, 'node_modules', '.bin', 'cdk'), 'synthetic installed CLI shim');
      } else {
        expect(args).toContain('synth'); mkdirSync(join(directory, 'cdk.out'), { recursive: true });
        const a = deliveryAssemblyFixture(join(directory, 'cdk.out'), f.contract);
        if (f.unsafeAssembly) { a.support.Resources.Hidden = { Type: 'AWS::Lambda::Function' }; a.save(); }
        if (f.changedHead) f.head = 'b'.repeat(40);
        if (f.changedContract) f.contract.state = 'pending';
      }
      if (f.failure === phase) throw new Error(`${phase} failed`);
      return { stdout: '', exitCode: 0 };
    },
    async deploy(_dir: string, ids: string[]) { f.events.push('deploy'); expect(ids).toEqual(['Support', 'Pipeline']); f.deploys++; f.state = 'installed'; if (f.failure === 'deploy') throw new Error('native success then waiter failed'); },
    async startPipeline(_c: any, sha: string) { f.events.push('start'); expect(sha).toBe(commit); },
  };
  return { f, deps, cleanup() { rmSync(root, { recursive: true }); } };
}

test('inactive, empty source and installed source-push never run dependency or CDK scripts', async () => {
  for (const mode of ['inactive', 'empty', 'installed']) {
    const x = fixture(mode === 'installed' ? 'installed' : 'absent');
    try {
      if (mode === 'inactive') x.f.contract.state = 'inactive'; if (mode === 'empty') x.f.head = '';
      const result = await initializeProject(x.deps, { reason: mode === 'installed' ? 'source-push' : 'foundation-ready', projectKey: 'payments', ...(mode === 'installed' ? { commitId: commit } : {}) });
      expect(result.status).toBe(mode === 'empty' ? 'awaiting-source' : mode === 'installed' ? 'already-installed' : 'inactive');
      expect(x.f.events).not.toContain('install'); expect(x.f.events).not.toContain('checkout');
    } finally { x.cleanup(); }
  }
});

test.each(['foreign', 'failed', 'in-progress', 'unexpected'])('native %s fails for recovery without running project code', async (state) => {
  const x = fixture(state);
  try { await expect(initializeProject(x.deps, { reason: 'foundation-ready', projectKey: 'payments' })).rejects.toThrow(/payments.*inspect|payments.*recover|payments.*retry/i); expect(x.f.events).not.toContain('checkout'); }
  finally { x.cleanup(); }
});

test('absent→pinned checkout→frozen install→real graph validation→last head/contract check→explicit deploy→native installed verification', async () => {
  const x = fixture();
  try {
    expect(await initializeProject(x.deps, { reason: 'source-push', projectKey: 'payments', commitId: commit })).toEqual({ status: 'installed', projectKey: 'payments', commitId: commit });
    expect(x.f.events.indexOf('head')).toBeLessThan(x.f.events.indexOf('install'));
    expect(x.f.events.lastIndexOf('head')).toBeLessThan(x.f.events.indexOf('deploy'));
    expect(x.f.events.at(-1)).toBe('inspect'); expect(x.f.cleanupCount).toBe(1);
  } finally { x.cleanup(); }
});

test('installed foundation-ready starts the actual pipeline at a pinned head without synth/deploy', async () => {
  const x = fixture('installed');
  try { expect(await initializeProject(x.deps, { reason: 'foundation-ready', projectKey: 'payments' })).toEqual({ status: 'pipeline-started', projectKey: 'payments', commitId: commit }); expect(x.f.events).toContain('start'); expect(x.f.events).not.toContain('install'); }
  finally { x.cleanup(); }
});

test.each(['checkout', 'install', 'synth', 'deploy', 'verify'])('%s failure cleans private state and reports project/phase/recovery instead of success', async (failure) => {
  const x = fixture(); x.f.failure = failure;
  try {
    await expect(initializeProject(x.deps, { reason: 'foundation-ready', projectKey: 'payments' })).rejects.toThrow(/payments.*(recover|inspect|rerun|retry)/i);
    if (failure !== 'checkout') expect(x.f.cleanupCount).toBe(1);
    if (failure === 'deploy') { x.f.failure = ''; expect((await initializeProject(x.deps, { reason: 'source-push', projectKey: 'payments', commitId: commit })).status).toBe('already-installed'); expect(x.f.deploys).toBe(1); }
  } finally { x.cleanup(); }
});

test.each(['head', 'contract', 'assembly'])('changed %s after synth cannot reach initial mutation', async (change) => {
  const x = fixture(); x.f.changedHead = change === 'head'; x.f.changedContract = change === 'contract'; x.f.unsafeAssembly = change === 'assembly';
  try {
    const promise = initializeProject(x.deps, { reason: 'source-push', projectKey: 'payments', commitId: commit });
    if (change === 'head') expect((await promise).status).toBe('superseded'); else await expect(promise).rejects.toThrow();
    expect(x.f.deploys).toBe(0); expect(x.f.cleanupCount).toBe(1);
  } finally { x.cleanup(); }
});
