import type { OwnedStackSnapshot } from '../inventory/types.js';
import type { DeploymentManifest, DeploymentTarget } from './deployment-manifest.js';
import { appGitReadRoleName, projectPipelineRoleName } from '../config/names.js';

export function canonicalJson(value: unknown): string {
  const sort = (v: any): any => Array.isArray(v) ? v.map(sort) : v && typeof v === 'object'
    ? Object.fromEntries(Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => [k, sort(v[k])])) : v;
  return JSON.stringify(sort(value));
}

/** Resolve only supported native tokens, never guess an unresolved ownership ARN. */
export function resolveNativeValue(value: any, target: DeploymentTarget, native: OwnedStackSnapshot): any {
  const resolve = (v: any): any => {
    if (Array.isArray(v)) return v.map(resolve);
    if (!v || typeof v !== 'object') return v;
    if (v.Ref) {
      const pseudo: Record<string, string> = { 'AWS::AccountId': target.accountId, 'AWS::Region': target.region, 'AWS::Partition': 'aws', 'AWS::URLSuffix': 'amazonaws.com' };
      const result = pseudo[v.Ref] ?? native.physicalIds[v.Ref];
      if (!result) throw new Error(`unresolved native reference ${v.Ref}`); return result;
    }
    if (v['Fn::Join']) return resolve(v['Fn::Join'][1]).join(v['Fn::Join'][0]);
    if (v['Fn::GetAtt']) {
      const [id, attr] = Array.isArray(v['Fn::GetAtt']) ? v['Fn::GetAtt'] : v['Fn::GetAtt'].split('.');
      const resource = native.template.Resources[id]; const physical = native.physicalIds[id];
      if (!resource || !physical) throw new Error(`unresolved native attribute ${id}.${attr}`);
      if (attr === 'Arn') {
        if (physical.startsWith('arn:')) return physical;
        const base = `arn:aws:`; const location = `${target.region}:${target.accountId}:`;
        const types: Record<string, string> = { 'AWS::IAM::Role': `${base}iam::${target.accountId}:role/${physical}`,
          'AWS::KMS::Key': `${base}kms:${location}key/${physical}`, 'AWS::S3::Bucket': `${base}s3:::${physical}`,
          'AWS::CodeBuild::Project': `${base}codebuild:${location}project/${physical}`, 'AWS::Events::EventBus': `${base}events:${location}event-bus/${physical}`,
          'AWS::CodeCommit::Repository': `${base}codecommit:${location}${physical}` };
        if (types[resource.Type]) return types[resource.Type];
      }
      throw new Error(`unsupported native attribute ${id}.${attr}`);
    }
    if (v['Fn::Sub']) {
      const [text, variables] = typeof v['Fn::Sub'] === 'string' ? [v['Fn::Sub'], {}] : v['Fn::Sub'];
      return text.replace(/\$\{([^}]+)\}/g, (_: string, name: string) => variables[name] !== undefined ? resolve(variables[name])
        : name.includes('.') ? resolve({ 'Fn::GetAtt': name.split('.') }) : resolve({ Ref: name }));
    }
    if (Object.keys(v).some((key) => key.startsWith('Fn::'))) throw new Error('unsupported unresolved native token in control-plane structure');
    return Object.fromEntries(Object.entries(v).map(([key, child]) => [key, resolve(child)]));
  };
  return resolve(value);
}

export const INSPECTED_RESOURCE_TYPES = new Set(['AWS::CodePipeline::Pipeline', 'AWS::CodeBuild::Project', 'AWS::Events::Rule', 'AWS::KMS::Key', 'AWS::CodeCommit::Repository', 'AWS::ECR::Repository']);

export function verifyNativeContracts(target: DeploymentTarget, native: OwnedStackSnapshot, manifest: DeploymentManifest, snapshots: Map<string, OwnedStackSnapshot>): void {
  const resources = Object.values(native.template.Resources);
  if (target.purpose === 'assignments' && resources.some((r) => !['AWS::SSO::Assignment', 'AWS::CDK::Metadata'].includes(r.Type))) throw new Error('assignment-only ownership contains reusable resources');
  if (target.purpose === 'identity-resources') {
    const sets = resources.filter((r) => r.Type === 'AWS::SSO::PermissionSet');
    if (target.kind === 'member' && sets.some((r) => r.Properties?.Name === 'OrganizationAdmin')) throw new Error('delegated stack duplicates the management-owned permission set');
    if (target.kind === 'management' && !sets.some((r) => r.Properties?.Name === 'OrganizationAdmin')) throw new Error('management-owned OrganizationAdmin set is missing');
  }
  if (target.kind !== 'member') return;
  const props = (r: any) => resolveNativeValue(r.Properties ?? {}, target, native);
  const infra = manifest.targets.find((t) => t.stackName === 'OrganizationPipelineStack' && t.kind === 'member');
  for (const resource of resources) {
    if (resource.Type === 'AWS::CodeBuild::Project') {
      const p = resource.Properties as any;
      if (p?.Source?.Type !== 'CODEPIPELINE' || p?.Artifacts?.Type !== 'CODEPIPELINE') throw new Error('CodeBuild must use CODEPIPELINE source/artifacts');
    }
    if (resource.Type === 'AWS::CodePipeline::Pipeline') {
      const p = props(resource); const source = p.Stages?.find((s: any) => s.Name === 'Source')?.Actions;
      if (!Array.isArray(source) || source.length !== 1 || source[0].ActionTypeId?.Provider !== 'CodeCommit' ||
          source[0].Configuration?.BranchName !== 'main' || source[0].Configuration?.PollForSourceChanges !== 'false' ||
          canonicalJson(source[0].OutputArtifacts) !== canonicalJson([{ Name: 'SourceOutput' }])) throw new Error('pipeline source revision/artifact wiring is invalid');
      const sourceTarget = manifest.targets.find((t) => t.stackName === (target.projectKey ? 'AppReposStack' : 'SourceInfrastructureStack') && t.kind === 'member');
      const sourceNative = sourceTarget && snapshots.get(sourceTarget.key);
      const readRoleName = target.projectKey ? appGitReadRoleName(target.projectKey) : 'OrgForgeGitReadRole';
      if (!sourceTarget || !sourceNative || source[0].RoleArn !== `arn:aws:iam::${sourceTarget.accountId}:role/${readRoleName}` ||
          !Object.values(sourceNative.template.Resources).some((r) => r.Type === 'AWS::IAM::Role' && r.Properties?.RoleName === readRoleName) ||
          !Object.values(sourceNative.template.Resources).some((r) => r.Type === 'AWS::CodeCommit::Repository' && r.Properties?.RepositoryName === source[0].Configuration.RepositoryName)) throw new Error('pipeline source is not its manifest-owned repository/read role');
      const builds = p.Stages.flatMap((s: any) => s.Actions).filter((a: any) => a.ActionTypeId?.Provider === 'CodeBuild');
      if (!builds.length || builds.some((a: any) => canonicalJson(a.InputArtifacts) !== canonicalJson([{ Name: 'SourceOutput' }]))) throw new Error('pipeline builds do not consume the current SourceOutput artifact');
      const buildNames = Object.entries(native.template.Resources).filter(([, r]) => r.Type === 'AWS::CodeBuild::Project').map(([id]) => native.physicalIds[id]);
      if (builds.some((a: any) => !buildNames.includes(a.Configuration?.ProjectName))) throw new Error('pipeline references a build project outside its native ownership');
      const expectedRole = target.projectKey ? projectPipelineRoleName(target.projectKey) : 'OrgForgePipelineRole';
      if (p.RoleArn !== `arn:aws:iam::${target.accountId}:role/${expectedRole}` || !resources.some((r) => r.Type === 'AWS::IAM::Role' && r.Properties?.RoleName === expectedRole)) throw new Error('pipeline execution role is outside its manifest ownership');
      if (target.action === 'deploy') {
        const role = Object.values(sourceNative.template.Resources).find((r) => r.Type === 'AWS::IAM::Role' && r.Properties?.RoleName === readRoleName)!;
        const policy = resolveNativeValue(role.Properties?.AssumeRolePolicyDocument, sourceTarget, sourceNative);
        const list = (value: any) => Array.isArray(value) ? value : [value];
        const allows = list(policy?.Statement).filter((s) => s?.Effect === 'Allow');
        if (allows.length !== 1 || canonicalJson(list(allows[0].Principal?.AWS)) !== canonicalJson([`arn:aws:iam::${target.accountId}:root`]) ||
            canonicalJson(list(allows[0].Condition?.StringEquals?.['aws:PrincipalArn'])) !== canonicalJson([p.RoleArn])) throw new Error('source read-role trust lacks the exact owning pipeline principal fence');
      }
      const bucket = p.ArtifactStore?.Location; const keyArn = p.ArtifactStore?.EncryptionKey?.Id;
      if (p.ArtifactStore?.Type !== 'S3' || p.ArtifactStore?.EncryptionKey?.Type !== 'KMS' || !String(keyArn).startsWith(`arn:aws:kms:${target.region}:${target.accountId}:key/`) ||
          !resources.some((r) => r.Type === 'AWS::KMS::Alias' && props(r).AliasName === `alias/${bucket}` && (props(r).TargetKeyId === keyArn || String(keyArn).endsWith('/' + props(r).TargetKeyId)))) throw new Error('pipeline artifact store must use its owned key ARN and matching bucket alias');
      if (!target.projectKey && (p.PipelineType !== 'V2' || p.ExecutionMode !== 'QUEUED')) throw new Error('organization pipeline must serialize V2 QUEUED executions');
    }
    if (resource.Type === 'AWS::Events::Rule') {
      const p = props(resource); const destinations = p.Targets ?? [];
      if (!destinations.length) throw new Error('event forwarding/receiving rule has no target');
      for (const destination of destinations) {
        const bus = infra && `arn:aws:events:${infra.region}:${infra.accountId}:event-bus/org-forge-org-bus`;
        const pipelineArns = resources.filter((r) => r.Type === 'AWS::CodePipeline::Pipeline').map((r) => `arn:aws:codepipeline:${target.region}:${target.accountId}:${props(r).Name}`);
        if (target.purpose === 'source' ? destination.Arn !== bus : !pipelineArns.includes(destination.Arn)) throw new Error('event forwarding/receiving target disagrees with manifest coordinates');
      }
    }
  }
}
