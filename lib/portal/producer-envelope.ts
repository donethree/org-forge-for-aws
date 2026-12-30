import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const exportNames = {
  release: 'ORG_FORGE_PORTAL_RELEASE_SHA256',
  bindings: 'ORG_FORGE_PORTAL_BINDINGS_SHA256',
} as const;

export type PortalProducerDigestExport<T extends keyof typeof exportNames> = Readonly<{
  name: typeof exportNames[T];
  value: string;
}>;

/** The caller owns a fresh output directory. Hash only the buffer that was successfully written. */
export function writePortalProducerEnvelope<T extends keyof typeof exportNames>(
  kind: T, output: string, bytes: Uint8Array,
): PortalProducerDigestExport<T> {
  writeFileSync(join(output, `${kind}.json`), bytes, { flag: 'wx', mode: kind === 'bindings' ? 0o600 : 0o666 });
  return { name: exportNames[kind], value: createHash('sha256').update(bytes).digest('hex') };
}

/** A fresh child of an existing, trusted parent. Never overwrite or reuse a directory. */
export function writePrivatePortalBindingsEnvelope(output: string, bytes: Uint8Array): PortalProducerDigestExport<'bindings'> {
  try {
    mkdirSync(output, { mode: 0o700 });
    return writePortalProducerEnvelope('bindings', output, bytes);
  } catch {
    throw new Error('portal bindings artifact write failed');
  }
}
