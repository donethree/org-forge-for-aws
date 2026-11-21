import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

export interface AwsFiles { configFile: string; credentialsFile?: string }
export interface ConfigTransaction {
  original: string;
  candidate(text: string): string;
  commit(text: string, record?: { installationId: string; profiles: string[] }): void;
}
function safe(path: string, directory = false): void {
  if (!existsSync(path)) { try { if (lstatSync(path).isSymbolicLink()) throw new Error(`unsafe symlink: ${path}`); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; } return; }
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) throw new Error(`unsafe symlink: ${path}`);
  if (directory ? !stat.isDirectory() : !stat.isFile()) throw new Error(`unsafe file type: ${path}`);
  if (process.getuid && stat.uid !== process.getuid()) throw new Error(`unsafe file ownership: ${path}`);
  if (stat.mode & 0o022) throw new Error(`unsafe writable AWS configuration path: ${path}`);
}
export function readConfigFile(path: string): string { safe(path); return existsSync(path) ? readFileSync(path, 'utf8') : ''; }

export async function withConfigTransaction<T>(paths: AwsFiles, run: (transaction: ConfigTransaction) => Promise<T>): Promise<T> {
  const config = resolve(paths.configFile); const parent = dirname(config);
  safe(parent, true); if (!existsSync(parent)) mkdirSync(parent, { recursive: true, mode: 0o700 });
  safe(config); const original = readConfigFile(config); const existed = existsSync(config);
  const lock = `${config}.org-forge.lock`; let fd: number;
  try { fd = openSync(lock, 'wx', 0o600); } catch { throw new Error(`AWS config lock is held: ${lock}; inspect the owner before removing it`); }
  const dir = mkdtempSync(join(parent, '.org-forge-')); let committed = false;
  const candidate = (text: string) => { const file = join(dir, 'config'); writeFileSync(file, text, { mode: 0o600 }); return file; };
  try {
    return await run({ original, candidate, commit(text, record) {
      if (committed) throw new Error('configuration transaction already committed');
      safe(config);
      if (existsSync(config) !== existed || readConfigFile(config) !== original) throw new Error('AWS configuration changed concurrently; no changes installed');
      if (text === original) return;
      const file = candidate(text);
      const backup = `${config}.backup-${Date.now()}-${randomUUID()}`;
      if (existed) writeFileSync(backup, original, { mode: 0o600, flag: 'wx' });
      let recordFile: string | undefined; let oldRecord: string | undefined;
      if (record) {
        if (!/^org-forge:\d{12}:o-[a-z0-9]+$/.test(record.installationId)) throw new Error('invalid configuration ownership record');
        const records = join(parent, 'org-forge'); safe(records, true); mkdirSync(records, { recursive: true, mode: 0o700 });
        recordFile = join(records, `${record.installationId.replaceAll(':', '-')}.json`); safe(recordFile);
        oldRecord = existsSync(recordFile) ? readFileSync(recordFile, 'utf8') : undefined;
        writeFileSync(join(dir, 'record'), JSON.stringify(record, null, 2) + '\n', { mode: 0o600 });
      }
      renameSync(file, config);
      try { if (recordFile) renameSync(join(dir, 'record'), recordFile); }
      catch (error) {
        if (existed) renameSync(backup, config); else unlinkSync(config);
        if (recordFile && oldRecord !== undefined) writeFileSync(recordFile, oldRecord, { mode: 0o600 });
        throw error;
      }
      committed = true;
    } });
  } finally { closeSync(fd); unlinkSync(lock); rmSync(dir, { recursive: true, force: true }); }
}
