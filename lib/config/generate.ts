import { z } from 'zod';
import { validateOrganizationConfig, type OrganizationConfig } from './schema.js';

const idString = z.string();

export const GeneratedConfig = z
  .object({
    managementAccountId: idString,
    organizationId: idString,
    rootId: idString,
    // Empty string means undiscovered (placeholder); assertComplete gates it.
    homeRegion: idString,
    ouIds: z.object({ infrastructure: idString, applications: idString }).strict(),
    accountIds: z
      .object({
        orgInfra: idString,
        source: idString,
        dns: idString.optional(),
        images: idString.optional(),
        projects: z.record(z.record(idString)).optional(),
      })
      .strict(),
    identityCenter: z.object({ instanceArn: idString, identityStoreId: idString }).strict(),
  })
  .strict();
export type GeneratedConfig = z.infer<typeof GeneratedConfig>;

export interface ResolveOpts {
  allowMissingGenerated: boolean;
  callerAccountId?: string;
}

export interface ResolvedConfig {
  input: OrganizationConfig;
  generated: GeneratedConfig | null;
}

export function parseGeneratedConfig(unknownGenerated: unknown): GeneratedConfig {
  return GeneratedConfig.parse(unknownGenerated);
}

export const PLACEHOLDER_ROOT_ID = 'r-placeholder';

/**
 * Offline synth may proceed on the placeholder root, but loudly: a
 * present-but-incomplete generated file must never silently degrade.
 * Deploy paths (plan 02) must run preflight first and abort pre-change.
 */
export function selectRootId(generated: GeneratedConfig | null): { rootId: string; usedPlaceholder: boolean } {
  const rootId = generated?.rootId || '';
  if (rootId === '') return { rootId: PLACEHOLDER_ROOT_ID, usedPlaceholder: true };
  return { rootId, usedPlaceholder: false };
}

function assertComplete(generated: GeneratedConfig): void {
  const required = [
    generated.managementAccountId,
    generated.organizationId,
    generated.rootId,
    generated.homeRegion,
    generated.ouIds.infrastructure,
    generated.ouIds.applications,
    generated.accountIds.orgInfra,
    generated.accountIds.source,
  ];
  if (required.some((id) => id === '')) {
    throw new Error('incomplete generated configuration: regenerate from AWS before downstream synth');
  }
}

/**
 * Fail-closed resolve. Never invents AWS IDs: with no generated file only
 * the bootstrap path (`allowMissingGenerated: true`) may proceed, and a
 * caller mismatch against the recorded management account always throws.
 */
export function resolveConfig(
  unknownInput: unknown,
  unknownGenerated: unknown,
  opts: ResolveOpts,
): ResolvedConfig {
  const input = validateOrganizationConfig(unknownInput);
  if (unknownGenerated === null || unknownGenerated === undefined) {
    if (!opts.allowMissingGenerated) {
      throw new Error('generated configuration is required after bootstrap: run discovery first');
    }
    return { input, generated: null };
  }
  const generated = parseGeneratedConfig(unknownGenerated);
  if (opts.callerAccountId !== undefined && opts.callerAccountId !== generated.managementAccountId) {
    throw new Error(
      `caller account mismatch: sts caller ${opts.callerAccountId} is not the recorded management account`,
    );
  }
  if (!opts.allowMissingGenerated) {
    assertComplete(generated);
  }
  return { input, generated };
}
