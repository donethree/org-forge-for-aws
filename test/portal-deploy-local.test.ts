import { execFileSync } from 'node:child_process';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPortalLocalDeployReaders } from '../lib/portal/deploy-local.js';

describe('portal local Deploy artifact scopes', () => {
  let work: string;
  let roots: Parameters<typeof createPortalLocalDeployReaders>[0];
  let buildRoot: string;

  beforeEach(async () => {
    // Keep exact-path fixtures away from potentially oversized system temp ancestors.
    const fixtureParent = await fs.realpath(fileURLToPath(new URL('../node_modules/', import.meta.url)));
    work = await fs.mkdtemp(join(fixtureParent, '.portal-local-'));
    buildRoot = join(work, 'Build');
    roots = {
      build: { rootPath: buildRoot, readScopeId: 'pinned-build' },
      bindings: { rootPath: join(work, 'Bindings'), readScopeId: 'pinned-bindings' },
      primarySourceRoot: join(work, 'Source'),
    };
    await Promise.all([buildRoot, roots.bindings.rootPath, roots.primarySourceRoot!].map((root) => fs.mkdir(root)));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(work, { recursive: true, force: true });
  });

  it('uses only the exact paths for the selected registry, and returns independent copies', async () => {
    await fs.mkdir(join(buildRoot, 'templates'));
    for (const path of ['release.json', 'bindings.json', 'templates/zone.json', 'templates/extra.json']) {
      await fs.writeFile(join(buildRoot, path), 'build');
    }
    for (const path of ['bindings.json', 'release.json']) await fs.writeFile(join(roots.bindings.rootPath, path), 'bound');
    const normal = await createPortalLocalDeployReaders(roots, false);
    expect(normal.build.metadata).toEqual({ kind: 'build', immutableId: 'pinned-build' });
    expect(normal.bindings.metadata).toEqual({ kind: 'bindings', immutableId: 'pinned-bindings' });
    expect(Object.isFrozen(normal.build.metadata)).toBe(true);
    (await normal.build.readFile('release.json', 5))!.fill(0);
    expect(await normal.build.readFile('release.json', 5)).toEqual(new Uint8Array(Buffer.from('build')));
    expect(await normal.bindings.readFile('bindings.json', 5)).toEqual(new Uint8Array(Buffer.from('bound')));
    for (const path of ['bindings.json', 'templates/zone.json', 'templates/extra.json', './release.json', 'RELEASE.JSON',
      'templates/../release.json', 'templates//zone.json', 'templates\\zone.json', join(buildRoot, 'release.json')]) {
      await expect(normal.build.readFile(path, 16_384)).rejects.toThrow(/^unreadable local portal artifact$/);
    }
    await expect(normal.bindings.readFile('release.json', 5)).rejects.toThrow(/^unreadable local portal artifact$/);
    const custom = await createPortalLocalDeployReaders(roots, true);
    expect(await custom.build.readFile('templates/zone.json', 5)).toEqual(new Uint8Array(Buffer.from('build')));
  });

  it.each(['same root', 'ancestor root', 'bindings ancestor', 'primary source root', 'primary source ancestor', 'primary source descendant',
    'trailing slash', 'dot-segment', 'double separator', 'wrong case', 'relative', 'filesystem root', 'root symlink', 'ancestor symlink',
    'missing root', 'plain file', 'duplicate scope IDs', 'malformed scope ID', 'invalid custom decision', 'null primary source'])(
    'denies %s at setup', async (mode) => {
      const alias = join(work, 'alias');
      let custom = false;
      switch (mode) {
        case 'same root': roots.bindings.rootPath = buildRoot; break;
        case 'ancestor root': roots.bindings.rootPath = join(buildRoot, 'inner'); await fs.mkdir(roots.bindings.rootPath); break;
        case 'bindings ancestor': roots.bindings.rootPath = work; roots.primarySourceRoot = undefined; break;
        case 'primary source root': roots.primarySourceRoot = roots.bindings.rootPath; break;
        case 'primary source ancestor': roots.primarySourceRoot = work; break;
        case 'primary source descendant': roots.primarySourceRoot = join(buildRoot, 'inner'); await fs.mkdir(roots.primarySourceRoot); break;
        case 'trailing slash': roots.build.rootPath += '/'; break;
        case 'dot-segment': roots.build.rootPath = `${work}/Source/../Build`; break;
        case 'double separator': roots.build.rootPath = `${work}//Build`; break;
        case 'wrong case': roots.build.rootPath = join(work, 'build'); break;
        case 'relative': roots.build.rootPath = 'Build'; break;
        case 'filesystem root': roots.build.rootPath = '/'; break;
        case 'root symlink': await fs.symlink(buildRoot, alias); roots.build.rootPath = alias; break;
        case 'ancestor symlink': await fs.symlink(work, alias); roots.build.rootPath = join(alias, 'Build'); break;
        case 'missing root': roots.build.rootPath = alias; break;
        case 'plain file': await fs.writeFile(alias, 'file'); roots.build.rootPath = alias; break;
        case 'duplicate scope IDs': roots.bindings.readScopeId = roots.build.readScopeId; break;
        case 'malformed scope ID': roots.build.readScopeId = 'null'; break;
        case 'invalid custom decision': custom = 'false' as unknown as boolean; break;
        case 'null primary source': roots.primarySourceRoot = null as unknown as string; break;
      }
      await expect(createPortalLocalDeployReaders(roots, custom)).rejects.toThrow(/^invalid local portal artifact scopes$/);
    },
  );

  it.for([['case', 'Ancestor', 'ancestor'], ['Unicode normalization', 'Caf\u00e9', 'Cafe\u0301']])(
    'denies a %s alias above the root even if native realpath echoes it', async ([_mode, first, second], { skip }) => {
      const parent = join(work, 'lookup');
      await fs.mkdir(join(parent, first, 'Release'), { recursive: true });
      const [onDisk] = await fs.readdir(parent);
      expect([first, second]).toContain(onDisk);
      const aliasedRoot = join(parent, onDisk === first ? second : first, 'Release');
      // Use real filesystem lookup and directory entries. Skip when this volume does not alias these names.
      try { expect((await fs.lstat(aliasedRoot)).isDirectory()).toBe(true); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return skip();
        throw error;
      }
      const realpath = fs.realpath;
      // Model libc echoing this spelling rather than returning the name listed by the parent.
      vi.spyOn(fs, 'realpath').mockImplementation(((...args: Parameters<typeof realpath>) =>
        args[0] === aliasedRoot ? Promise.resolve(aliasedRoot) : realpath(...args)) as typeof realpath);
      roots.build.rootPath = aliasedRoot;
      await expect(createPortalLocalDeployReaders(roots, false)).rejects.toThrow(/^invalid local portal artifact scopes$/);
    },
  );

  it.each(['symlink file', 'symlink directory', 'wrong-case file', 'wrong-case directory', 'hardlink', 'directory', 'FIFO', 'missing']) (
    'never reads an allowed-looking path backed by a %s', async (mode) => {
      const template = 'templates/regional-closed.json';
      const peer = join(roots.bindings.rootPath, 'template');
      await fs.writeFile(peer, 'foreign data');
      const path = mode.includes('directory') && mode !== 'directory' ? template : 'release.json';
      const member = join(buildRoot, path);
      switch (mode) {
        case 'symlink file': await fs.symlink(peer, member); break;
        case 'symlink directory': await fs.writeFile(join(dirname(peer), basename(template)), 'foreign data');
          await fs.symlink(dirname(peer), dirname(member)); break;
        case 'wrong-case file': await fs.writeFile(join(buildRoot, 'Release.json'), 'alias'); break;
        case 'wrong-case directory': await fs.mkdir(join(buildRoot, 'Templates'));
          await fs.writeFile(join(buildRoot, 'Templates', basename(template)), 'alias'); break;
        case 'hardlink': await fs.link(peer, member); break;
        case 'directory': await fs.mkdir(member); break;
        case 'FIFO': execFileSync('mkfifo', [member]); break;
        case 'missing': await fs.writeFile(join(roots.primarySourceRoot!, path), 'source'); break;
      }
      const { build } = await createPortalLocalDeployReaders(roots, false);
      await expect(build.readFile(path, 16_384)).rejects.toThrow(/^unreadable local portal artifact$/);
    },
  );

  it('enforces the requested limit and the registry ceiling before any FD read, including for sparse files', async () => {
    const path = join(buildRoot, 'release.json');
    await fs.writeFile(path, 'five!');
    const { build } = await createPortalLocalDeployReaders(roots, false);
    const open = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      const handle = await realOpen(...args);
      vi.spyOn(handle, 'read').mockRejectedValue(new Error('should not read'));
      return handle;
    });
    for (const limit of [0, NaN, Infinity, 3.5, 4, -1, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(build.readFile('release.json', limit)).rejects.toThrow(/^unreadable local portal artifact$/);
    }
    await fs.truncate(path, 16_385);
    await expect(build.readFile('release.json', 64 * 1024 * 1024)).rejects.toThrow(/^unreadable local portal artifact$/);
    await fs.truncate(path, 0);
    await expect(build.readFile('release.json', 16_384)).rejects.toThrow(/^unreadable local portal artifact$/);
    for (const { value } of open.mock.results) expect((await value).read).not.toHaveBeenCalled();
  });

  it('accepts exact limits without an extra byte read', async () => {
    const bytes = new Uint8Array(16_384).fill(42);
    await fs.writeFile(join(buildRoot, 'release.json'), bytes);
    const { build } = await createPortalLocalDeployReaders(roots, false);
    const { handles } = interceptFdRead();
    expect(await build.readFile('release.json', bytes.length)).toEqual(bytes);
    expect(handles).toHaveLength(1);
    expect(handles[0].read).toHaveBeenCalledExactlyOnceWith(expect.any(Uint8Array), 0, bytes.length, 0);
    expect(handles[0].fd).toBe(-1);
  });

  it.each(['short read', 'growth', 'same-size rewrite', 'replacement', 'ancestor move'])('denies %s during a read and closes the descriptor', async (fault) => {
    const path = join(buildRoot, 'release.json');
    await fs.writeFile(path, 'valid bytes');
    await fs.utimes(path, 1, 1);
    const { build } = await createPortalLocalDeployReaders(roots, false);
    const { handles } = interceptFdRead(async () => {
      switch (fault) {
        case 'growth': await fs.appendFile(path, 'more'); break;
        case 'same-size rewrite': await fs.writeFile(path, 'other bytes'); await fs.utimes(path, 1, 1); break;
        case 'replacement': await fs.rename(path, `${path}.before`); await fs.writeFile(path, 'valid bytes'); break;
        case 'ancestor move': await fs.rename(buildRoot, `${buildRoot}-old`); await fs.mkdir(buildRoot); break;
      }
    }, fault === 'short read');
    await expect(build.readFile('release.json', 16_384)).rejects.toThrow(/^unreadable local portal artifact$/);
    expect(handles).toHaveLength(1);
    expect(handles[0].fd).toBe(-1);
  });

  it('does not adopt a new root installed after the caller creates the readers', async () => {
    await fs.writeFile(join(buildRoot, 'release.json'), 'original');
    const { build } = await createPortalLocalDeployReaders(roots, false);
    await fs.rename(buildRoot, `${buildRoot}-old`);
    await fs.mkdir(buildRoot);
    await fs.writeFile(join(buildRoot, 'release.json'), 'alternate');
    await expect(build.readFile('release.json', 16_384)).rejects.toThrow(/^unreadable local portal artifact$/);
  });

  it('rejects a same-size inode substitution between the pathname check and open, without reading it', async () => {
    const path = join(buildRoot, 'release.json');
    await fs.writeFile(path, 'original');
    const { build } = await createPortalLocalDeployReaders(roots, false);
    const open = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      await fs.rename(path, `${path}.old`);
      await fs.writeFile(path, 'replaced');
      const handle = await realOpen(...args);
      vi.spyOn(handle, 'read');
      return handle;
    });
    await expect(build.readFile('release.json', 16_384)).rejects.toThrow(/^unreadable local portal artifact$/);
    expect(open.mock.results).toHaveLength(1);
    const fd = await open.mock.results[0].value;
    expect(fd.read).not.toHaveBeenCalled();
    expect(fd.fd).toBe(-1);
  });
});

const realOpen = fs.open;
function interceptFdRead(duringRead = async () => {}, short = false) {
  const handles: Awaited<ReturnType<typeof fs.open>>[] = [];
  vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
    const handle = await realOpen(...args);
    handles.push(handle);
    const read = handle.read.bind(handle);
    vi.spyOn(handle, 'read').mockImplementation((async (buffer: Uint8Array, offset: number, length: number, position: number) => {
      const result = await read(buffer, offset, short ? length - 1 : length, position);
      await duringRead();
      return result;
    }) as typeof handle.read);
    return handle;
  });
  return { handles };
}
