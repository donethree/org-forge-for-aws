import { App, BootstraplessSynthesizer, DefaultStackSynthesizer, FileAssetPackaging, Stage, type Stack } from 'aws-cdk-lib';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { OrgForgeAccessResourcesStack } from '../lib/access/access-stack.js';
import { OrgForgeAccessAssignmentsStack } from '../lib/access/assignment-stack.js';
import { CentralDomainStack } from '../lib/dns/central-domain-stack.js';
import { OrganizationSourceStack } from '../lib/infrastructure/organization-source-stack.js';
import { OrganizationPipelineStack, organizationArtifactBucketName } from '../lib/infrastructure/organization-pipeline-stack.js';
import { MemberBaselineStack } from '../lib/members/member-baseline-stack.js';
import { ProjectFoundationStack } from '../lib/project-delivery/foundation-stack.js';
import { ProjectAuthorBridgeStack } from '../lib/project-delivery/author-bridge-stack.js';
import { AppReposStack } from '../lib/source/app-repos-stack.js';
import { composeMemberStacks } from '../lib/pipeline/member-composition.js';
import { buildDeploymentManifest } from '../lib/pipeline/deployment-manifest.js';
import { deliveryFixture } from './fixtures/delivery.js';
import { nativeContext } from './fixtures/native-context.js';

// Constructor-only checks: even an accidental nested/automatic synthesis must
// fail rather than bypass the no-synthesis verification restriction.
beforeEach(() => {
  vi.spyOn(Stage.prototype, 'synth').mockImplementation(() => { throw new Error('synthesis prohibited in constructor-only tests'); });
});
afterEach(() => vi.restoreAllMocks());

const env = { account: '333333333333', region: 'us-west-2' };
const binding = { version: 1 as const, installationId: 'org-forge:111111111111:o-example',
  managementAccountId: '111111111111', orgInfraAccountId: '222222222222', homeRegion: 'us-west-2', repositoryName: 'organization' as const };
const instanceArn = 'arn:aws:sso:::instance/ssoins-1234567890123456';
const builders: [string, (app: App) => Stack][] = [
  ['member baseline', (app) => new MemberBaselineStack(app, 'Baseline', { env, orgInfraAccountId: '222222222222', initializationMode: 'foundation' })],
  ['project repositories', (app) => new AppReposStack(app, 'Repositories', { env, projects: [{ key: 'payments', repository: 'payments' }] })],
  ['central DNS', (app) => new CentralDomainStack(app, 'DNS', { env, parentDomains: ['example.com'] })],
  ['project foundation', (app) => new ProjectFoundationStack(app, 'Foundation', { contract: deliveryFixture().contract })],
  ['author bridge', (app) => new ProjectAuthorBridgeStack(app, 'Bridge', { contract: deliveryFixture().contract, envKey: 'beta', identityCenterEnabled: true })],
  ['organization source', (app) => new OrganizationSourceStack(app, 'OrganizationSource', { binding })],
  ['access resources', (app) => new OrgForgeAccessResourcesStack(app, 'AccessResources', { env, instanceArn, identityStoreId: 'd-1234567890',
    groups: ['Developers'], permissionSets: { CodeCommitDeveloper: { sessionHours: 8, policies: [] } } })],
  ['access assignments', (app) => new OrgForgeAccessAssignmentsStack(app, 'Assignments', { env, instanceArn,
    groupIds: { OrgAdmins: '12345678-1234-1234-1234-123456789012' },
    permissionSetArns: { OrganizationAdmin: 'arn:aws:sso:::permissionSet/ssoins-1234567890123456/ps-1234567890123456' },
    assignments: [{ group: 'OrgAdmins', permissionSet: 'OrganizationAdmin', targetAccountId: '333333333333' }] })],
];

test.each(builders)('%s defaults to bootstrapless native deployment and rejects new asset dependencies', (_name, build) => {
  const stack = build(new App({ autoSynth: false }));
  expect(stack.synthesizer).toBeInstanceOf(BootstraplessSynthesizer);
  expect(() => stack.synthesizer.addFileAsset({ sourceHash: 'file-hash', fileName: 'unused.txt', packaging: FileAssetPackaging.FILE }))
    .toThrow(/Cannot add assets/);
  expect(() => stack.synthesizer.addDockerImageAsset({ sourceHash: 'image-hash', directoryName: 'unused' }))
    .toThrow(/Cannot add assets/);
});

test('native member composition does not replace asset-free constructor defaults with a bootstrap dependency', () => {
  const f = nativeContext(true);
  const manifest = buildDeploymentManifest({ ...f, previous: [] });
  const stacks = composeMemberStacks(new App({ autoSynth: false }), { config: f.config, generated: f.context.generated, context: f.context,
    targets: manifest.targets.filter((target) => target.purpose !== 'pipeline') });
  expect(stacks.map(({ stackName }) => stackName).sort()).toEqual([
    'AppReposStack', 'OrgForgeAccessMemberAssignmentsStack', 'OrgForgeAccessStack', 'OrganizationSourceStack',
  ]);
  for (const stack of stacks) expect(stack.synthesizer).toBeInstanceOf(BootstraplessSynthesizer);
  expect(new Set(stacks.map((stack) => stack.synthesizer)).size).toBe(stacks.length);
});

test('the self-mutating organization pipeline keeps its normal asset-capable CDK synthesizer', () => {
  const pipeline = new OrganizationPipelineStack(new App({ autoSynth: false }), 'OrganizationPipeline', {
    binding, organizationName: 'example-org', artifactBucketName: organizationArtifactBucketName('example-org'),
  });
  expect(pipeline.synthesizer).toBeInstanceOf(DefaultStackSynthesizer);
  expect(pipeline.synthesizer).not.toBeInstanceOf(BootstraplessSynthesizer);
});
