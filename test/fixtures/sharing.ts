import type { ShareResource } from '../../lib/images/share-plan.js';

export const SHARING_OWNER = '1234567890abcdef';
export const IMAGES_ACCOUNT = '555555555555';
export const CONSUMER_A = '666666666666';
export const CONSUMER_B = '777777777777';

export function sharingResources(): ShareResource[] {
  return [
    { kind: 'image', id: 'ami-a', ownerAccountId: IMAGES_ACCOUNT, encrypted: false, tags: {}, grants: [], snapshotIds: ['snap-a'] },
    { kind: 'image', id: 'ami-b', ownerAccountId: IMAGES_ACCOUNT, encrypted: false, tags: {}, grants: [], snapshotIds: ['snap-a'] },
    { kind: 'snapshot', id: 'snap-a', ownerAccountId: IMAGES_ACCOUNT, encrypted: false, tags: {}, grants: [] },
  ];
}
