import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { crc32 } from 'node:zlib';
import { PORTAL_ZIP_PATHS } from '../../lib/portal/release.js';

const outputRoots = {
  authAssetPath: 'dist/auth',
  lambdaAssetPath: 'dist/packages/portal-api/bundle-x86',
  staticAssetPath: 'dist/packages/portal-web/bundle',
};
type AssetRoots = { [K in keyof typeof outputRoots]: string };
type AssetKind = keyof typeof PORTAL_ZIP_PATHS;
type File = { name: string; bytes: Buffer };

const maxBytes = 250 * 1024 * 1024;
const maxEntries = 20_000;
const application = new Set(
  [
    '__init__',
    'main',
    'init',
    'authorizer',
    'origin',
    'authorization',
    'inventory',
    'models',
    'cost',
    'cost_reader',
  ].map((module) => `portal_api/${module}.py`),
);
// Minimum import entrypoints for the pinned API, tracing and SDK runtime.
// This catches incomplete bundles; it is not an audit of all wheel files.
const pythonRuntimeEntrypoints = [
  'aws_lambda_powertools/__init__.py',
  'aws_lambda_powertools/metrics/__init__.py',
  'aws_xray_sdk/core/__init__.py',
  'botocore/__init__.py',
  'botocore/config.py',
  'botocore/exceptions.py',
  'botocore/session.py',
  'fastapi/__init__.py',
  'fastapi/responses.py',
  'fastapi/routing.py',
  'mangum/__init__.py',
  'pydantic/__init__.py',
  'pydantic_core/__init__.py',
  'starlette/__init__.py',
  'starlette/middleware/exceptions.py',
  'typing_extensions.py',
  'uvicorn/__init__.py',
];
const coreExtension =
  'pydantic_core/_pydantic_core.cpython-314-x86_64-linux-gnu.so';
// Import roots (and corresponding .dist-info distributions) of the approved
// uv export. Review this boundary if portal/uv.lock changes its runtime graph.
const pythonPackages = new Set([
  'annotated_doc',
  'annotated_types',
  'anyio',
  'aws_lambda_powertools',
  'aws_xray_sdk',
  'botocore',
  'click',
  'dateutil',
  'fastapi',
  'h11',
  'idna',
  'jmespath',
  'mangum',
  'opentelemetry',
  'opentelemetry_api',
  'portal_api',
  'portal_portal_api',
  'pydantic',
  'pydantic_core',
  'python_dateutil',
  'starlette',
  'typing_extensions',
  'typing_inspection',
  'tzdata',
  'urllib3',
  'uvicorn',
  'wrapt',
  'wrapt-stubs',
]);
const js = /^assets\/index-[A-Za-z0-9_-]+\.js$/;
const css = /^assets\/index-[A-Za-z0-9_-]+\.css$/;

// The Nx/Vite build emits this fixed shell, not arbitrary HTML. Match the
// whole document so comments, extra tags/attributes and a different base URL
// cannot masquerade as the approved entrypoints. Hashes come from the build.
const staticIndexShape = new RegExp(
  [
    /^<!DOCTYPE html>/,
    /<html lang="[a-zA-Z0-9-]+">/,
    /<head>/,
    /<meta charset="utf-8"\s*\/?>/,
    /<title>[^<>]*<\/title>/,
    /<base href="\/"\s*\/?>/,
    /<meta name="viewport" content="[^"<>]*"\s*\/?>/,
    /<link rel="icon" type="image\/x-icon" href="\/favicon\.ico"\s*\/?>/,
    /<script type="module"(?:\s+crossorigin)? src="\/([^"<>]+)"><\/script>/,
    /<link rel="stylesheet"(?:\s+crossorigin)? href="\/([^"<>]+)"\s*\/?>/,
    /<\/head>/,
    /<body>/,
    /<div id="root"><\/div>/,
    /<\/body>/,
    /<\/html>$/,
  ]
    .map((part) => part.source)
    .join('\\s*'),
);

function verifyStaticIndex(files: readonly File[]): void {
  const index = files.find(({ name }) => name === 'index.html')!;
  const match = staticIndexShape.exec(index.bytes.toString('utf8').trim());
  if (!match || !js.test(match[1]) || !css.test(match[2])) {
    throw new Error('Unexpected static index or asset reference');
  }
  if (
    files.length !== 4 ||
    ![match[1], match[2]].every((asset) =>
      files.some(({ name, bytes }) => name === asset && bytes.length > 0),
    )
  ) {
    throw new Error('Static index does not match the packaged assets');
  }
}

function approvedDirectory(root: string, relative: string): string {
  let path = root;
  for (const segment of ['', ...relative.split('/')]) {
    path = join(path, segment);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) throw new Error(`Missing approved asset directory: ${relative}`);
    if (!stat.isDirectory())
      throw new Error(`Unsafe approved asset directory: ${relative}`);
  }
  return path;
}

function classify(
  kind: AssetKind,
  name: string,
  directory: boolean,
): 'pack' | 'omit' | 'reject' {
  if (kind === 'auth')
    return !directory && name === 'index.cjs' ? 'pack' : 'reject';
  if (kind === 'static') {
    return (
      directory
        ? name === 'assets'
        : name === 'index.html' ||
          name === 'favicon.ico' ||
          js.test(name) ||
          css.test(name)
    )
      ? 'pack'
      : 'reject';
  }
  // uv CLI console launchers carry an absolute interpreter shebang; none are
  // Lambda handlers. Index/export bookkeeping and FastAPI's agent docs are not
  // runtime files. Reject unsafe entries even in these excluded subtrees.
  if (
    (!directory && ['.lock', 'requirements.txt'].includes(name)) ||
    (directory && ['bin', 'fastapi/.agents'].includes(name))
  )
    return 'omit';
  if (name === 'run.sh' || name === 'typing_extensions.py')
    return directory ? 'reject' : 'pack';
  if (name.startsWith('portal_api/'))
    return !directory && application.has(name) ? 'pack' : 'reject';
  const top = name.split('/', 1)[0];
  const distInfo = /^([a-z0-9_]+)-[A-Za-z0-9_.+!]+\.dist-info$/.exec(top);
  return (name !== top || directory) && pythonPackages.has(distInfo?.[1] ?? top)
    ? 'pack'
    : 'reject';
}

function isLinuxX86SharedObject(bytes: Buffer): boolean {
  return (
    bytes.length >= 64 &&
    bytes.readUInt32BE(0) === 0x7f454c46 && // ELF
    bytes[4] === 2 &&
    bytes[5] === 1 &&
    bytes[6] === 1 && // 64-bit, little-endian, current version
    bytes.readUInt16LE(16) === 3 &&
    bytes.readUInt16LE(18) === 62
  ); // ET_DYN, EM_X86_64
}

function readTree(root: string, kind: AssetKind): File[] {
  const files: File[] = [];
  const seen = new Set<string>();
  let totalBytes = 0;

  function visit(prefix: string, depth: number, omit: boolean) {
    if (depth > 32) throw new Error(`Unsafe nesting in ${kind} assets`);
    for (const leaf of readdirSync(join(root, prefix))) {
      const name = prefix ? `${prefix}/${leaf}` : leaf;
      const key = name.toLowerCase();
      if (
        (kind !== 'python' || !['.lock', 'fastapi/.agents'].includes(name)) &&
        (!/^[A-Za-z0-9_][A-Za-z0-9_.+-]{0,254}$/.test(leaf) ||
          leaf.endsWith('.') ||
          /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(leaf) ||
          /^(?:__pycache__|credentials|runtime-config\.json)$/i.test(leaf) ||
          /\.(?:pyc|pyo|pfx|p12|key)$/i.test(leaf))
      )
        throw new Error(`Unsafe ${kind} asset path: ${name}`);
      if (seen.has(key) || seen.size >= maxEntries)
        throw new Error(`Unsafe or duplicate ${kind} asset path: ${name}`);
      seen.add(key);
      const path = join(root, name);
      const stat = lstatSync(path);
      if (!(stat.isDirectory() || (stat.isFile() && stat.nlink === 1)))
        throw new Error(`Unsafe ${kind} asset type: ${name}`);
      const policy = omit ? 'omit' : classify(kind, name, stat.isDirectory());
      if (policy === 'reject')
        throw new Error(`Unexpected ${kind} asset: ${name}`);
      if (stat.isDirectory()) visit(name, depth + 1, policy === 'omit');
      else if (policy === 'pack') {
        totalBytes += stat.size;
        if (totalBytes > maxBytes)
          throw new Error(`${kind} assets exceed the ZIP size budget`);
        const fd = openSync(
          path,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );
        try {
          const opened = fstatSync(fd);
          if (
            !opened.isFile() ||
            opened.nlink !== 1 ||
            opened.dev !== stat.dev ||
            opened.ino !== stat.ino ||
            opened.size !== stat.size
          ) {
            throw new Error(`Unsafe change to ${kind} asset: ${name}`);
          }
          const bytes = readFileSync(fd);
          if (bytes.length !== stat.size)
            throw new Error(`Unsafe change to ${kind} asset: ${name}`);
          if (
            kind === 'python' &&
            name.endsWith('.so') &&
            !isLinuxX86SharedObject(bytes)
          ) {
            throw new Error(`Expected a Linux x86-64 shared object: ${name}`);
          }
          files.push({ name, bytes });
        } finally {
          closeSync(fd);
        }
      }
    }
  }
  visit('', 0, false);
  const required =
    kind === 'auth'
      ? ['index.cjs']
      : kind === 'static'
        ? ['index.html', 'favicon.ico']
        : [
            ...application,
            ...pythonRuntimeEntrypoints,
            coreExtension,
            'run.sh',
          ];
  for (const name of required) {
    if (!files.some((file) => file.name === name && file.bytes.length > 0))
      throw new Error(`Missing or empty ${kind} asset: ${name}`);
  }
  if (kind === 'static') verifyStaticIndex(files);
  return files.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** ZIP32 STORE; no clocks, compression versions, host metadata, or extra fields. */
function zip(files: readonly File[]): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  let directorySize = 0;
  for (const { name, bytes } of files) {
    const filename = Buffer.from(name, 'ascii');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(33, 12); // DOS date: 1980-01-01, time: midnight
    local.writeUInt32LE(crc32(bytes), 14);
    local.writeUInt32LE(bytes.length, 18);
    local.writeUInt32LE(bytes.length, 22);
    local.writeUInt16LE(filename.length, 26);

    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(0x0314, 4); // Unix, ZIP version 2.0
    local.copy(entry, 6, 4, 30);
    entry.writeUInt32LE(
      (name === 'run.sh' ? 0o100755 : 0o100644) * 0x10000,
      38,
    );
    entry.writeUInt32LE(offset, 42);
    locals.push(local, filename, bytes);
    central.push(entry, filename);
    offset += local.length + filename.length + bytes.length;
    directorySize += entry.length + filename.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directorySize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...central, end]);
}

/** Consume only completed, quiescent outputs of the three approved build targets. */
export function packPortalAssets(portalRoot: string): {
  roots: AssetRoots;
  files: Map<string, Buffer>;
} {
  const root = resolve(portalRoot);
  const roots = {
    authAssetPath: approvedDirectory(root, outputRoots.authAssetPath),
    lambdaAssetPath: approvedDirectory(root, outputRoots.lambdaAssetPath),
    staticAssetPath: approvedDirectory(root, outputRoots.staticAssetPath),
  };
  return {
    roots,
    files: new Map([
      [PORTAL_ZIP_PATHS.auth, zip(readTree(roots.authAssetPath, 'auth'))],
      [PORTAL_ZIP_PATHS.python, zip(readTree(roots.lambdaAssetPath, 'python'))],
      [PORTAL_ZIP_PATHS.static, zip(readTree(roots.staticAssetPath, 'static'))],
    ]),
  };
}
