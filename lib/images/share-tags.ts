import type { ShareResource } from './share-plan.js';

export const OWNER_TAG = 'org-forge:sharing-owner';
export const RECIPIENT_PREFIX = 'org-forge:share:';
export type ShareTagState = 'pending-add' | 'active' | 'pending-remove';

export function recipientTag(accountId: string): string {
  if (!/^\d{12}$/.test(accountId)) throw new Error('sharing recipient must be a 12-digit account ID');
  return `${RECIPIENT_PREFIX}${accountId}`;
}

export function managedRecipients(resource: ShareResource, installationTag: string): Record<string, ShareTagState> {
  const owner = resource.tags[OWNER_TAG];
  if (owner !== undefined && owner !== installationTag) throw new Error(`foreign sharing owner for ${resource.id}`);
  const managed: Record<string, ShareTagState> = {};
  for (const [key, state] of Object.entries(resource.tags)) {
    if (!key.startsWith(RECIPIENT_PREFIX)) continue;
    const id = key.slice(RECIPIENT_PREFIX.length);
    recipientTag(id);
    if (!owner || !['pending-add', 'active', 'pending-remove'].includes(state)) {
      throw new Error(`inconsistent sharing journal on ${resource.id}`);
    }
    managed[id] = state as ShareTagState;
  }
  return managed;
}

export function validateTagCapacity(resource: ShareResource, required: Record<string, string>): void {
  for (const [key, value] of Object.entries(required)) {
    if (!key || key.startsWith('aws:') || Array.from(key).length > 127 || Array.from(value).length > 256) {
      throw new Error(`invalid EC2 journal tag for ${resource.id}`);
    }
  }
  const keys = new Set([...Object.keys(resource.tags).filter((key) => !key.startsWith('aws:')), ...Object.keys(required)]);
  if (keys.size > 50) throw new Error(`EC2 user-tag capacity exceeds 50 on ${resource.id}: free tag slots before retrying`);
}
