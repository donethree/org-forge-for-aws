import { App } from 'aws-cdk-lib';
import { parsePipelineBinding } from '../lib/infrastructure/pipeline-binding.js';
import { OrganizationPipelineStack, organizationArtifactBucketName } from '../lib/infrastructure/organization-pipeline-stack.js';
import { validateOrganizationConfig } from '../lib/config/schema.js';
import { loadOrganizationConfig } from '../lib/config/load-organization-config.js';

const binding = parsePipelineBinding(process.env.ORG_FORGE_PIPELINE_BINDING);
const config = validateOrganizationConfig(await loadOrganizationConfig());
const name = process.env.ORG_FORGE_ORGANIZATION_NAME;
if (!name || config.organizationName !== name || config.homeRegion !== binding.homeRegion) throw new Error('pipeline config disagrees with immutable native organization name/home-region binding');
const app = new App();
new OrganizationPipelineStack(app, 'OrganizationPipelineStack', { binding, organizationName: name,
  artifactBucketName: organizationArtifactBucketName(name), importedAccounts: config.importedAccounts, publishProjectAccess: true });
app.synth();
