import type { GeneratedConfig } from '../lib/config/generate.js';

// Disposable discovery projection, never ownership authority. Bootstrap may seed
// these hints; CODE_ZIP runs reconstruct ownership from native CloudFormation.
// Empty strings mean undiscovered. Never hand-edit physical account IDs.
const generated = {
  managementAccountId: '',
  organizationId: '',
  rootId: '',
  homeRegion: '',
  ouIds: { infrastructure: '', applications: '' },
  accountIds: { orgInfra: '', source: '' },
  identityCenter: { instanceArn: '', identityStoreId: '' },
} satisfies GeneratedConfig;

export default generated;
