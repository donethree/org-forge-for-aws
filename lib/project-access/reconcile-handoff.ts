import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { z } from 'zod';
import { parseLiveContext, type LiveContext } from '../config/live-context.js';

const revisionSchema = z.string().regex(/^[a-f0-9]{40}$/);
const schema = z.strictObject({ version: z.literal(1), revision: revisionSchema, context: z.unknown() });

function requirePrivateDirectory(path: string) {
  const dir = isAbsolute(path) ? lstatSync(dirname(path), { throwIfNoEntry: false }) : undefined;
  if (!dir?.isDirectory() || (dir.mode & 0o777) !== 0o700 || dir.uid !== process.getuid?.()) {
    throw new Error('project access handoff requires an absolute path in a private directory owned by the build');
  }
}

/** The build owns a fresh temporary directory and removes it when the build exits. */
export function prepareProjectAccessHandoff(env: NodeJS.ProcessEnv) {
  const path = env.ORG_FORGE_ACCESS_HANDOFF;
  const revision = env.ORG_FORGE_ACCESS_REVISION;
  if (path === undefined && revision === undefined) return undefined;
  if (!path) throw new Error('project access handoff path is required');
  if (!revisionSchema.safeParse(revision).success) throw new Error('project access handoff requires the approved source revision');
  requirePrivateDirectory(path);
  if (lstatSync(path, { throwIfNoEntry: false })) throw new Error('project access handoff already exists; use a fresh build directory');
  return async (context: LiveContext) => {
    try {
      const verified = parseLiveContext(context);
      requirePrivateDirectory(path);
      writeFileSync(path, JSON.stringify({ version: 1, revision, context: verified }), { mode: 0o600, flag: 'wx' });
    } catch { throw new Error('could not publish the final verified project access handoff'); }
  };
}

/** Read only from the same build's private directory after the producer exits successfully. */
export function readProjectAccessHandoff(path: string, expectedRevision: string): LiveContext {
  try {
    requirePrivateDirectory(path);
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const file = fstatSync(fd);
      if (!file.isFile() || file.nlink !== 1 || file.uid !== process.getuid?.() || (file.mode & 0o777) !== 0o600) {
        throw new Error('handoff is not a private regular file');
      }
      const payload = schema.parse(JSON.parse(readFileSync(fd, 'utf8')));
      if (payload.revision !== expectedRevision) throw new Error('source revision differs');
      return parseLiveContext(payload.context);
    } finally { closeSync(fd); }
  } catch { throw new Error('missing, invalid or mismatched final project access handoff'); }
}
