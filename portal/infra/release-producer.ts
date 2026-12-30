import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { CONTEXT_ENV, CONTEXT_OVERFLOW_LOCATION_ENV } from 'aws-cdk-lib/cx-api';
import { portalConfigSchema } from '../../lib/config/portal.js';
import type {
  PortalReleaseCoordinates,
  PortalReleaseManifest,
} from '../../lib/portal/contracts.js';
import {
  type PortalProducerDigestExport,
  writePortalProducerEnvelope,
} from '../../lib/portal/producer-envelope.js';
import {
  PORTAL_BASE_TEMPLATES,
  PORTAL_CUSTOM_TEMPLATES,
  PORTAL_ZIP_PATHS,
  portalReleaseCoordinatesSchema,
  portalReleaseRevisionSchema,
  portalReleaseTemplatePaths,
} from '../../lib/portal/release.js';
import { requirePortalCoordinates } from './domain.js';
import { packPortalAssets } from './release-assets.js';
import {
  definePortalReleasePhases,
  readPortalPhaseBytes,
} from './release-phases.js';

const requestSchema = portalReleaseCoordinatesSchema.extend({
  portal: portalConfigSchema,
});
export type PortalReleaseRequest = PortalReleaseCoordinates & {
  portal: Extract<
    ReturnType<typeof portalConfigSchema.parse>,
    { enabled: true }
  >;
};

export function parsePortalReleaseRequest(
  input: unknown,
  approvedRevision: string,
  sourceRevision: string,
): PortalReleaseRequest {
  if (
    !portalReleaseRevisionSchema.safeParse(sourceRevision).success ||
    approvedRevision !== sourceRevision
  ) {
    throw new Error(
      'Expected matching full lowercase approved and source revisions',
    );
  }
  const request = requestSchema.safeParse(input);
  if (!request.success)
    throw new Error('Invalid portal release coordinates or configuration');
  const { portal, ...coordinates } = request.data;
  if (!portal.enabled)
    throw new Error('Portal release requires enabled portal configuration');
  if (
    coordinates.installationId.split(':')[1] === coordinates.orgInfraAccountId
  ) {
    throw new Error(
      'Management and org-infra release coordinates must be distinct',
    );
  }
  requirePortalCoordinates(
    coordinates.orgInfraAccountId,
    coordinates.homeRegion,
  );
  return { ...coordinates, revision: sourceRevision, portal };
}

function requireExactBytes(
  files: ReadonlyMap<string, Buffer>,
  required: readonly string[],
) {
  if (
    files.size !== required.length ||
    required.some((path) => !files.get(path)?.length)
  ) {
    throw new Error('Missing, empty or unexpected portal release artifact');
  }
}

/** Output is a fresh directory; release.json is written only after all artifact bytes. */
export function writePortalRelease(
  {
    installationId,
    orgInfraAccountId,
    homeRegion,
    revision,
    portal,
  }: PortalReleaseRequest,
  output: string,
  templateBytes: ReadonlyMap<string, Buffer>,
  zipBytes: ReadonlyMap<string, Buffer>,
): {
  manifest: PortalReleaseManifest;
  digestExport: PortalProducerDigestExport<'release'>;
} {
  const templates = {
    ...PORTAL_BASE_TEMPLATES,
    ...(portal.hostname !== undefined
      ? { custom: PORTAL_CUSTOM_TEMPLATES }
      : {}),
  };
  requireExactBytes(templateBytes, portalReleaseTemplatePaths(templates));
  requireExactBytes(zipBytes, Object.values(PORTAL_ZIP_PATHS));
  const files = new Map([...templateBytes, ...zipBytes]);
  const paths = [...files.keys()].sort();
  const manifest: PortalReleaseManifest = {
    version: 1,
    installationId,
    orgInfraAccountId,
    homeRegion,
    revision,
    templates,
    artifacts: paths.map((path) => ({
      path,
      sha256: createHash('sha256').update(files.get(path)!).digest('hex'),
    })),
  };
  mkdirSync(output);
  for (const dir of ['templates', 'assets']) mkdirSync(join(output, dir));
  for (const path of paths)
    writeFileSync(join(output, path), files.get(path)!, { flag: 'wx' });
  const digestExport = writePortalProducerEnvelope(
    'release',
    output,
    Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8'),
  );
  return { manifest, digestExport };
}

const portalWorkspace = fileURLToPath(new URL('../', import.meta.url));

export function runPortalReleaseCli(
  args: string[],
  portalRoot = portalWorkspace,
): PortalProducerDigestExport<'release'> {
  const { values, tokens } = parseArgs({
    args,
    strict: true,
    tokens: true,
    options: {
      input: { type: 'string' },
      'approved-revision': { type: 'string' },
      'source-revision': { type: 'string' },
      'out-dir': { type: 'string' },
    },
  });
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== 'option') continue;
    if (seen.has(token.name))
      throw new Error(`Duplicate option: --${token.name}`);
    seen.add(token.name);
  }
  const {
    input,
    'approved-revision': approved,
    'source-revision': source,
    'out-dir': outDir,
  } = values;
  if (!input || !outDir || !approved || !source) {
    throw new Error(
      'Usage: release-producer.ts --input <json> --approved-revision <commit> --source-revision <commit> --out-dir <new-directory>',
    );
  }
  const json = readFileSync(input, 'utf8');
  let payload: unknown;
  try {
    payload = JSON.parse(json);
  } catch {
    throw new Error('Invalid JSON in portal release input');
  }
  const request = parsePortalReleaseRequest(payload, approved, source);
  // A standalone build must not inherit feature flags or cached lookups from a CDK CLI invocation.
  if (
    process.env[CONTEXT_ENV] !== undefined ||
    process.env[CONTEXT_OVERFLOW_LOCATION_ENV] !== undefined
  ) {
    throw new Error('Unexpected CDK CLI context in portal release producer');
  }
  const { roots, files } = packPortalAssets(portalRoot);
  const requestedOutput = resolve(outDir);
  const output = join(
    realpathSync(dirname(requestedOutput)),
    basename(requestedOutput),
  );
  if (
    Object.values(roots)
      .map((path) => realpathSync(path))
      .some((path) => output === path || output.startsWith(path + sep))
  ) {
    throw new Error('Release output cannot overlap approved asset roots');
  }
  const scratch = mkdtempSync(join(tmpdir(), 'org-forge-portal-assembly-'));
  try {
    const phases = definePortalReleasePhases(request, roots, scratch);
    const assembly = phases.app.synth();
    return writePortalRelease(
      request,
      output,
      readPortalPhaseBytes(phases, assembly.directory),
      files,
    ).digestExport;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    runPortalReleaseCli(process.argv.slice(2));
  } catch (error) {
    console.error(
      error instanceof Error ? error.message : 'Portal release build failed',
    );
    process.exitCode = 1;
  }
}
