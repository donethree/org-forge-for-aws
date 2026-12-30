// @vitest-environment node

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Stack } from 'aws-cdk-lib';
import { MockIntegration } from 'aws-cdk-lib/aws-apigateway';
import { BucketDeployment } from 'aws-cdk-lib/aws-s3-deployment';
import { expect, it } from 'vitest';
import { RestApi } from '../src/core/api/rest-api.js';
import { RuntimeConfig } from '../src/core/runtime-config.js';
import { StaticWebsite } from '../src/core/static-website.js';

it('deploys only the website bundle even if connection config exists', () => {
  const assets = mkdtempSync(join(tmpdir(), 'portal-site-'));
  try {
    writeFileSync(join(assets, 'index.html'), '<h1>Portal unavailable</h1>');
    const stack = new Stack();
    RuntimeConfig.ensure(stack).set('connection', 'example', 'not for clients');

    const website = new StaticWebsite(stack, 'PortalWeb', {
      websiteName: 'PortalWeb',
      websiteFilePath: assets,
      enableWaf: false,
    });

    const deployments = website.node
      .findAll()
      .filter((resource) => resource instanceof BucketDeployment);
    expect(deployments.map((deployment) => deployment.node.id)).toEqual([
      website.bucketDeployment.node.id,
    ]);
  } finally {
    rmSync(assets, { force: true, recursive: true });
  }
});

it('does not register the REST API URL in client connection config', () => {
  const stack = new Stack();
  const config = RuntimeConfig.ensure(stack);

  new RestApi(stack, 'PortalApi', {
    apiName: 'PortalApi',
    enableWaf: false,
    operations: { closed: { path: '/', method: 'GET' } },
    integrations: { closed: { integration: new MockIntegration() } },
  });

  expect(config.get('connection')).toEqual({});
});
