import type { OwnedStackSnapshot } from '../inventory/types.js';
import type { DeploymentManifest, DeploymentTarget } from './deployment-manifest.js';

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
  for (const resource of resources) {
    if (resource.Type === 'AWS::CodeBuild::Project') {
      const p = resource.Properties as any;
      if (p?.Source?.Type !== 'CODEPIPELINE' || p?.Artifacts?.Type !== 'CODEPIPELINE') throw new Error('CodeBuild must use CODEPIPELINE source/artifacts');
    }
    if (resource.Type === 'AWS::CodePipeline::Pipeline') {
      const p = props(resource); const source = p.Stages?.find((s: any) => s.Name === 'Source')?.Actions;
      if (!Array.isArray(source) || source.length !== 1 || source[0].ActionTypeId?.Provider !== 'CodeCommit' ||
          source[0].Configuration?.BranchName !== 'main' || ![false, 'false'].includes(source[0].Configuration?.PollForSourceChanges) ||
          source[0].OutputArtifacts?.length !== 1 || !source[0].OutputArtifacts[0].Name) throw new Error('pipeline source revision/artifact wiring is invalid');
      const sourceTarget = manifest.targets.find((t) => t.stackName === 'OrganizationSourceStack' && t.kind === 'member');
      const sourceNative = sourceTarget && snapshots.get(sourceTarget.key);
      const ownedRoles = resources.filter((r) => r.Type === 'AWS::IAM::Role').map((r) => `arn:aws:iam::${target.accountId}:role/${props(r).RoleName}`);
      if (!sourceTarget || !sourceNative || sourceTarget.accountId !== target.accountId || sourceTarget.region !== target.region ||
          source[0].RoleArn && !ownedRoles.includes(source[0].RoleArn) ||
          !Object.values(sourceNative.template.Resources).some((r) => r.Type === 'AWS::CodeCommit::Repository' && r.Properties?.RepositoryName === source[0].Configuration.RepositoryName)) throw new Error('pipeline source is not its colocated manifest-owned repository/role');
      const builds = p.Stages.flatMap((s: any) => s.Actions).filter((a: any) => a.ActionTypeId?.Provider === 'CodeBuild');
      const available = new Set<string>();
      for (const stage of p.Stages) for (const action of [...stage.Actions].sort((a: any, b: any) => (a.RunOrder ?? 1) - (b.RunOrder ?? 1))) {
        if ((action.InputArtifacts ?? []).some((a: any) => !available.has(a.Name))) throw new Error('pipeline input does not come from its current source/synth artifact graph');
        for (const artifact of action.OutputArtifacts ?? []) { if (available.has(artifact.Name)) throw new Error('duplicate pipeline output artifact'); available.add(artifact.Name); }
      }
      if (!builds.length || builds.some((a: any) => !a.InputArtifacts?.length) || !builds.some((a: any) => /SelfMutat/i.test(a.Name))) throw new Error('pipeline lacks source-backed self-mutation builds');
      const synth = builds.find((a: any) => a.Name === 'Synth');
      const reconcile = builds.find((a: any) => a.Name === 'Reconcile');
      const mutation = builds.find((a: any) => /SelfMutat/i.test(a.Name));
      if (!synth || !reconcile || !mutation || synth.OutputArtifacts?.length !== 1 ||
          canonicalJson(synth.InputArtifacts) !== canonicalJson(source[0].OutputArtifacts) ||
          canonicalJson(reconcile.InputArtifacts) !== canonicalJson(source[0].OutputArtifacts) ||
          canonicalJson(mutation.InputArtifacts) !== canonicalJson(synth.OutputArtifacts)) throw new Error('synth/reconciliation must consume the original revision and self-mutation its synthesized assembly');
      const buildNames = Object.entries(native.template.Resources).filter(([, r]) => r.Type === 'AWS::CodeBuild::Project').map(([id]) => native.physicalIds[id]);
      if (builds.some((a: any) => !buildNames.includes(a.Configuration?.ProjectName))) throw new Error('pipeline references a build project outside its native ownership');
      const expectedRole = 'OrgForgePipelineRole';
      if (p.RoleArn !== `arn:aws:iam::${target.accountId}:role/${expectedRole}` || !resources.some((r) => r.Type === 'AWS::IAM::Role' && r.Properties?.RoleName === expectedRole)) throw new Error('pipeline execution role is outside its manifest ownership');
      const bucket = p.ArtifactStore?.Location; const keyArn = p.ArtifactStore?.EncryptionKey?.Id;
      if (p.ArtifactStore?.Type !== 'S3' || !bucket || !resources.some((r) => r.Type === 'AWS::S3::Bucket' && props(r).BucketName === bucket)) {
        throw new Error('pipeline artifact store must use its owned S3 bucket');
      }
      if (p.ArtifactStore.EncryptionKey !== undefined) {
        // Existing installations can still have an owned customer key during migration.
        const prefix = `arn:aws:kms:${target.region}:${target.accountId}:key/`;
        const ownedKey = Object.entries(native.template.Resources).some(([id, r]) => r.Type === 'AWS::KMS::Key' &&
          (native.physicalIds[id] === keyArn || `${prefix}${native.physicalIds[id]}` === keyArn));
        if (p.ArtifactStore.EncryptionKey?.Type !== 'KMS' || !String(keyArn).startsWith(prefix) || !ownedKey ||
            !resources.some((r) => r.Type === 'AWS::KMS::Alias' && props(r).AliasName === `alias/${bucket}` && (props(r).TargetKeyId === keyArn || String(keyArn).endsWith('/' + props(r).TargetKeyId)))) {
          throw new Error('explicit pipeline artifact encryption must use its owned key ARN and matching bucket alias');
        }
      } else if (p.Stages.flatMap((s: any) => s.Actions).some((a: any) => a.RoleArn && !String(a.RoleArn).startsWith(`arn:aws:iam::${target.accountId}:role/`))) {
        throw new Error('AWS-managed artifact encryption requires same-account pipeline actions');
      }
      if (!target.projectKey && (p.PipelineType !== 'V2' || p.ExecutionMode !== 'QUEUED')) throw new Error('organization pipeline must serialize V2 QUEUED executions');
    }
    if (resource.Type === 'AWS::Events::Rule') {
      const p = props(resource); const destinations = p.Targets ?? [];
      if (!destinations.length) throw new Error('event forwarding/receiving rule has no target');
      for (const destination of destinations) {
        const pipelineArns = resources.filter((r) => r.Type === 'AWS::CodePipeline::Pipeline').map((r) => `arn:aws:codepipeline:${target.region}:${target.accountId}:${props(r).Name}`);
        if (p.EventBusName && p.EventBusName !== 'default' || !pipelineArns.includes(destination.Arn)) throw new Error('local source event target disagrees with manifest coordinates');
      }
    }
  }
}
