import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { writePortalProducerEnvelope } from '../lib/portal/producer-envelope.js';

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, writeFileSync: vi.fn(fs.writeFileSync) };
});

it.each(['release', 'bindings'] as const)('does not return a %s digest after a partial envelope write', async (kind) => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  const output = mkdtempSync(join(tmpdir(), 'portal-envelope-test-'));
  const bytes = Buffer.from('{"synthetic":true}\n');
  const partial = bytes.subarray(0, 5);
  try {
    vi.mocked(writeFileSync).mockImplementationOnce((path, _bytes, options) => {
      actual.writeFileSync(path, partial, options);
      throw new Error('simulated write interruption');
    });
    expect(() => writePortalProducerEnvelope(kind, output, bytes)).toThrow('simulated write interruption');
    expect(readFileSync(join(output, `${kind}.json`))).toEqual(partial);
  } finally {
    rmSync(output, { force: true, recursive: true });
  }
});
