import { expect, test } from 'vitest';
import { organizationPipelineFixture } from './fixtures/pipeline.js';

test('same-account pipeline artifacts use an owned full key ARN, not an alias or cross-account source grant', () => {
  const t = organizationPipelineFixture().template;
  const [keyId, key] = Object.entries(t.findResources('AWS::KMS::Key'))[0];
  const pipeline = Object.values(t.findResources('AWS::CodePipeline::Pipeline'))[0] as any;
  expect(pipeline.Properties.ArtifactStore.EncryptionKey).toEqual({ Type: 'KMS', Id: { 'Fn::GetAtt': [keyId, 'Arn'] } });
  expect(key.DeletionPolicy).toBe('Retain');
  expect(JSON.stringify(t.toJSON())).not.toMatch(/333333333333|OrgForgeGitReadRole|kms:RequestAlias/);
  const statements = Object.values(t.findResources('AWS::IAM::Policy')).flatMap((p: any) => p.Properties.PolicyDocument.Statement);
  const grants = statements.filter((s) => JSON.stringify(s.Action).includes('kms:Decrypt'));
  expect(grants.length).toBeGreaterThan(0);
  for (const grant of grants) expect(grant.Resource).toEqual({ 'Fn::GetAtt': [keyId, 'Arn'] });
});
