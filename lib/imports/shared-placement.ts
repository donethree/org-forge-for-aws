import { importOuNameSchema } from './contracts.js';
import { importRootIdSchema, type SharedPlacement } from './inventory.js';

export interface RootOu { Id?: string; Name?: string }

export async function listImportRootOus(readPage: (token?: string) => Promise<{ OrganizationalUnits?: RootOu[]; NextToken?: string }>): Promise<RootOu[]> {
  let token: string | undefined;
  const seen = new Set<string>(), result: RootOu[] = [];
  do {
    const page = await readPage(token);
    if (!Array.isArray(page.OrganizationalUnits)) throw new Error('incomplete Organizations OU evidence');
    result.push(...page.OrganizationalUnits);
    token = page.NextToken;
    if (token && seen.has(token)) throw new Error('incomplete Organizations OU pagination');
    if (token) seen.add(token);
  } while (token);
  return result;
}

export function resolveRootOu(rootId: string, ouName: string, siblings: readonly RootOu[]): string | undefined {
  importRootIdSchema.parse(rootId);
  importOuNameSchema.parse(ouName);
  const ids = new Set<string>(), names = new Set<string>();
  let match: string | undefined;
  for (const { Id, Name } of siblings) {
    if (!Id?.startsWith(`ou-${rootId.slice(2)}-`) || !/^[a-z0-9]{8,32}$/.test(Id.split('-')[2]) || Id.split('-').length !== 3 ||
        Name === undefined || !importOuNameSchema.safeParse(Name).success || ids.has(Id) || names.has(Name)) {
      throw new Error('incomplete or ambiguous Organizations OU evidence');
    }
    ids.add(Id); names.add(Name);
    if (Name === ouName) match = Id;
  }
  return match;
}

export function assertLiveSharedOu(placement: SharedPlacement, siblings: readonly RootOu[]): void {
  if (resolveRootOu(placement.rootId, placement.ouName, siblings) !== placement.ouId) throw new Error('shared import OU is missing, renamed, reparented or replaced');
}
