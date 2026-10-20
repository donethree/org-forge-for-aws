import { executeSharingPlan, type ManagedSharingDeps } from './share-journal.js';
import { planShares } from './share-plan.js';

export type ShareAmisDeps = ManagedSharingDeps;
export interface AmiShareInput {
  name: string;
  amiIds: string[];
  accountIds: string[];
}

/** Only explicitly journaled tuples are owned; never sweep unmarked grants. */
export async function syncAmiShares(
  deps: ShareAmisDeps,
  input: { installationTag: string; imagesAccountId: string; shares: AmiShareInput[] },
): Promise<Record<string, 'synced'>> {
  const ids = [...new Set(input.shares.flatMap((share) => share.amiIds))];
  const requested = ids.length ? await deps.describeRequested(ids) : [];
  const managed = await deps.discoverManaged();
  const plan = planShares({ ...input, resources: [...requested, ...managed] });
  await executeSharingPlan(deps.writer, plan);
  return Object.fromEntries(input.shares.map((share) => [share.name, 'synced' as const]));
}
