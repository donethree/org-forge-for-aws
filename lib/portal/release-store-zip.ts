import { crc32 } from 'node:zlib';
import { PORTAL_ZIP_PATHS } from './release.js';
import { portalStaticCss, portalStaticJs, verifyPortalStaticIndex } from './static-layout.js';

type AssetZipPath = typeof PORTAL_ZIP_PATHS[keyof typeof PORTAL_ZIP_PATHS];

const pythonEntrypoints = [
  'run.sh', 'portal_api/__init__.py', 'portal_api/main.py', 'portal_api/init.py', 'portal_api/cost_reader.py',
  'pydantic_core/_pydantic_core.cpython-314-x86_64-linux-gnu.so',
];
const maxTreeEntries = 20_000;

/** Validate the current writer's canonical ZIP32 STORE layout. Never extract or expose member bytes. */
export function assertPortalStoreZip(path: AssetZipPath, bytes: Uint8Array): void {
  parsePortalStoreZip(path, bytes);
}

/** In-memory only. Call with the bounded copy of the retained static ZIP, never a second reader. */
export function copyPortalStaticMembers(bytes: Uint8Array) {
  const { members, zip } = parsePortalStoreZip(PORTAL_ZIP_PATHS.static, bytes);
  const files = [...members].map(([name, { start, end }]) => ({ name, bytes: zip.subarray(start, end) }));
  const [js, css] = verifyPortalStaticIndex(files);
  return [js, css, 'favicon.ico', 'index.html'].map(name => {
    const { start, end } = members.get(name)!;
    return { name, bytes: Buffer.from(zip.subarray(start, end)) };
  });
}

function parsePortalStoreZip(path: AssetZipPath, bytes: Uint8Array) {
  const zip = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const fail = (): never => { throw new Error(`invalid portal ZIP: ${path}`); };
  const u16 = (offset: number) => zip.readUInt16LE(offset);
  const u32 = (offset: number) => zip.readUInt32LE(offset);
  const end = zip.length - 22;
  if (end < 0 || u32(end) !== 0x06054b50 || u32(end + 4) !== 0 || u16(end + 20) !== 0) fail();
  const count = u16(end + 10);
  const start = u32(end + 16);
  if (count === 0 || count > maxTreeEntries || count !== u16(end + 8) || start + u32(end + 12) !== end) fail();

  let local = 0;
  let central = start;
  let previous = '';
  const directories = new Map<string, string>();
  const seen = new Set<string>();
  const members = new Map<string, { start: number; end: number }>();
  for (let i = 0; i < count; i++) {
    // Bounds before reading any header fields; cursors force contiguous, non-overlapping records.
    if (local + 30 > start || central + 46 > end || u32(local) !== 0x04034b50 || u32(central) !== 0x02014b50 ||
        u16(central + 4) !== 0x0314 || u32(central + 42) !== local ||
        u16(local + 4) !== 20 || u32(local + 6) !== 0 || u16(local + 10) !== 0 || u16(local + 12) !== 33 ||
        u16(local + 28) !== 0 || u32(central + 32) !== 0 || u16(central + 36) !== 0 ||
        !zip.subarray(local + 4, local + 30).equals(zip.subarray(central + 6, central + 32))) fail();

    const nameLength = u16(local + 26);
    const size = u32(local + 18);
    const dataStart = local + 30 + nameLength;
    const dataEnd = dataStart + size;
    const next = central + 46 + nameLength;
    if (!nameLength || nameLength > 33 * 256 - 1 || size !== u32(local + 22) || dataEnd > start || next > end) fail();
    const filename = zip.subarray(local + 30, dataStart);
    if (!filename.equals(zip.subarray(central + 46, next))) fail();
    // latin1 preserves high bytes so they cannot alias an ASCII name.
    const name = filename.toString('latin1');
    const components = name.split('/');
    if (name <= previous || components.length > 33) fail();
    previous = name;
    let prefix = '';
    for (const [index, part] of components.entries()) {
      if (!/^[A-Za-z0-9_][A-Za-z0-9_.+-]{0,254}$/.test(part) || part.endsWith('.') ||
          /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part) ||
          /^(?:__pycache__|credentials|runtime-config\.json)$/i.test(part) || /\.(?:pyc|pyo|pfx|p12|key)$/i.test(part)) fail();
      prefix += (prefix === '' ? '' : '/') + part;
      const folded = prefix.toLowerCase();
      if (seen.has(folded)) fail();
      const existing = directories.get(folded);
      if (index === components.length - 1) {
        if (existing !== undefined) fail();
        seen.add(folded);
      } else {
        if (existing !== undefined && existing !== prefix) fail();
        directories.set(folded, prefix);
      }
      if (seen.size + directories.size > maxTreeEntries) fail();
    }

    const mode = (name === 'run.sh' ? 0o100755 : 0o100644) * 0x10000;
    if (u32(central + 38) !== mode || crc32(zip.subarray(dataStart, dataEnd)) !== u32(local + 14)) fail();
    members.set(name, { start: dataStart, end: dataEnd });
    local = dataEnd;
    central = next;
  }
  if (local !== start || central !== end) fail();

  const nonempty = (name: string) => {
    const member = members.get(name);
    return member !== undefined && member.end > member.start;
  };
  switch (path) {
    case PORTAL_ZIP_PATHS.auth:
      if (members.size !== 1 || !nonempty('index.cjs')) fail();
      break;
    case PORTAL_ZIP_PATHS.static: {
      const names = [...members.keys()];
      if (names.length !== 4 || !nonempty('index.html') || !nonempty('favicon.ico') ||
          !names.some((name) => portalStaticJs.test(name) && nonempty(name)) ||
          !names.some((name) => portalStaticCss.test(name) && nonempty(name))) fail();
      break;
    }
    case PORTAL_ZIP_PATHS.python:
      if (!pythonEntrypoints.every(nonempty)) fail();
      break;
  }
  return { members, zip };
}
