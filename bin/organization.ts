import * as cdk from 'aws-cdk-lib';
import generated from '../config/organization.generated.js';
import config from '../config/organization.config.js';
import { resolveConfig, selectRootId } from '../lib/config/generate.js';
import { OrgForgeBootstrapStack } from '../lib/management/org-forge-bootstrap-stack.js';

const app = new cdk.App();
const resolved = resolveConfig(config, generated, { allowMissingGenerated: true });
// Offline synth uses a placeholder root; real deploys pass the discovered ID.
// Plan-02 deploy paths must run `pnpm org-forge:preflight` first and abort
// pre-change on failure — never deploy a placeholder-root template.
const { rootId, usedPlaceholder } = selectRootId(resolved.generated);
if (usedPlaceholder) {
  console.warn('warning: synthesizing with placeholder root ID (undiscovered organization): deploy forbidden');
}
new OrgForgeBootstrapStack(app, 'OrgForgeBootstrapStack', {
  config: resolved.input,
  rootId,
  terminationProtection: true,
});
app.synth();
