import * as cdk from 'aws-cdk-lib';
import generated from '../config/organization.generated.js';
import config from '../config/organization.config.js';
import { resolveConfig } from '../lib/config/generate.js';
import { OrgForgeBootstrapStack } from '../lib/management/org-forge-bootstrap-stack.js';

const app = new cdk.App();
const resolved = resolveConfig(config, generated, { allowMissingGenerated: true });
// Offline synth uses a placeholder root; real deploys pass the discovered ID.
const rootId = resolved.generated?.rootId || 'r-placeholder';
new OrgForgeBootstrapStack(app, 'OrgForgeBootstrapStack', {
  config: resolved.input,
  rootId,
  terminationProtection: true,
});
app.synth();
