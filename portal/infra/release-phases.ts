import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { App, type Stack } from 'aws-cdk-lib';
import { portalManagementReadRolesTemplate } from '../../lib/portal/management-read-roles.js';
import {
  PORTAL_BASE_TEMPLATES as base,
  PORTAL_CUSTOM_TEMPLATES as custom,
} from '../../lib/portal/release.js';
import { portalDomainStacks } from './domain.js';
import { PortalEdgeStack } from './edge.js';
import { PortalHostingStack } from './hosting.js';
import type { packPortalAssets } from './release-assets.js';
import type { PortalReleaseRequest } from './release-producer.js';

/** One asset-free assembly. CloudFormation stack names stay the same across
 * variants, but each phase has its own construct/artifact ID and output file. */
export function definePortalReleasePhases(
  { orgInfraAccountId: account, homeRegion, portal }: PortalReleaseRequest,
  roots: ReturnType<typeof packPortalAssets>['roots'],
  assemblyDirectory: string,
) {
  const app = new App({
    outdir: assemblyDirectory,
    autoSynth: false,
    analyticsReporting: false,
    treeMetadata: false,
    stackTraces: false,
  });
  const regional = { account, homeRegion, ...roots };
  const edge = {
    account,
    homeRegion,
    allowedCountries: portal.allowedCountries,
  };
  const stacks = new Map<string, Stack>([
    [
      base.regionalClosed,
      new PortalHostingStack(app, 'RegionalClosed', {
        ...regional,
        accessMode: 'closed',
      }),
    ],
    [
      base.regionalBoundClosed,
      new PortalHostingStack(app, 'RegionalBoundClosed', {
        ...regional,
        accessMode: 'closed',
        bindDistribution: true,
      }),
    ],
    [
      base.regionalPayerClosed,
      new PortalHostingStack(app, 'RegionalPayerClosed', {
        ...regional,
        accessMode: 'closed',
        bindDistribution: true,
        stagePayerReader: true,
      }),
    ],
    [
      base.regionalDefault,
      new PortalHostingStack(app, 'RegionalDefault', {
        ...regional,
        accessMode: 'active',
        bindDistribution: true,
      }),
    ],
    [base.edgeDefault, new PortalEdgeStack(app, 'EdgeDefault', edge)],
  ]);
  if (portal.hostname !== undefined) {
    const hostname = portal.hostname;
    const { zone, certificate } = portalDomainStacks(app, {
      account,
      homeRegion,
      hostname,
      includeCertificate: true,
    });
    if (!zone || !certificate)
      throw new Error('Missing custom domain phase templates');
    stacks.set(custom.zone, zone);
    stacks.set(custom.certificate, certificate);
    stacks.set(
      custom.edgeStaged,
      new PortalEdgeStack(app, 'EdgeStaged', {
        ...edge,
        hostname,
        aliasPhase: 'staged',
      }),
    );
    stacks.set(
      custom.edgeActive,
      new PortalEdgeStack(app, 'EdgeActive', {
        ...edge,
        hostname,
        aliasPhase: 'active',
      }),
    );
    stacks.set(
      custom.regionalCustom,
      new PortalHostingStack(app, 'RegionalCustom', {
        ...regional,
        accessMode: 'active',
        bindDistribution: true,
        canonicalHost: hostname,
      }),
    );
  }
  return { app, stacks };
}

/** Never select a phase by stack name or by scanning manifest.json. Multiple
 * phases have the same physical stack name and must not be interchangeable. */
export function readPortalPhaseBytes(
  { stacks }: ReturnType<typeof definePortalReleasePhases>,
  assemblyDirectory: string,
): Map<string, Buffer> {
  const bytes = new Map<string, Buffer>();
  const filenames = new Set<string>();
  for (const [path, stack] of stacks) {
    const file = stack.templateFile;
    if (
      !file.endsWith('.template.json') ||
      file !== basename(file) ||
      filenames.has(file)
    ) {
      throw new Error(`Invalid assembly template for ${path}`);
    }
    filenames.add(file);
    bytes.set(path, readFileSync(join(assemblyDirectory, file)));
  }
  bytes.set(
    base.managementReaders,
    Buffer.from(
      `${JSON.stringify(portalManagementReadRolesTemplate(), null, 2)}\n`,
    ),
  );
  return bytes;
}
