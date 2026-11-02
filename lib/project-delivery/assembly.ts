import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parseDeliveryContract } from './contract.js';
import { deliveryNames } from './names.js';
import type { ProjectDeliveryContract } from './types.js';

/** Parse deployment data only. Never load a CDK app, executable asset, hook or
 * non-selected application-stage assembly while checking the source graph. */
export function validateDeliveryAssembly(input: { assemblyDirectory: string; contract: ProjectDeliveryContract }): { stackIds: string[]; pipelineName: string } {
  const c = parseDeliveryContract(input.contract); const n = deliveryNames(c.installationId, c.projectKey);
  if (lstatSync(input.assemblyDirectory).isSymbolicLink()) throw new Error('assembly root cannot be a symlink');
  const root = realpathSync(input.assemblyDirectory);
  const local = (name: unknown, want: 'file' | 'directory' | 'either' = 'file'): string => {
    if (typeof name !== 'string' || !name || isAbsolute(name) || /[\\:\0]/.test(name)) throw new Error('assembly path must be a contained relative file/directory');
    const path = resolve(root, name); const rel = relative(root, path);
    if (rel === '..' || rel.startsWith('..' + sep)) throw new Error('assembly path escapes its root');
    let current = root;
    for (const part of rel.split(sep).filter(Boolean)) { current = join(current, part); if (lstatSync(current).isSymbolicLink()) throw new Error('assembly symlink is forbidden'); }
    const stat = lstatSync(path);
    if (want === 'file' && !stat.isFile() || want === 'directory' && !stat.isDirectory() || !stat.isFile() && !stat.isDirectory()) throw new Error('assembly entry is not a regular file/directory');
    return path;
  };
  const checkTree = (path: string, depth = 0): void => {
    if (depth > 100) throw new Error('assembly asset nesting exceeds safe limits');
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isFile() && !stat.isDirectory()) throw new Error('asset contains a symlink or non-regular file');
    if (stat.isDirectory()) for (const name of readdirSync(path)) checkTree(join(path, name), depth + 1);
  };
  const json = (name: unknown): any => {
    const path = local(name); if (lstatSync(path).size > 1_048_576) throw new Error('assembly JSON exceeds safe CloudFormation template/data capacity');
    const value = JSON.parse(readFileSync(path, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('assembly JSON object is required');
    return value;
  };
  const manifest = json('manifest.json'); const artifacts = manifest.artifacts;
  if (!artifacts || typeof artifacts !== 'object' || Array.isArray(artifacts)) throw new Error('assembly artifacts are required');
  const candidates = Object.entries(artifacts).filter(([id, a]: any) => a.type === 'aws:cloudformation:stack' && (a.properties?.stackName ?? id) === c.pipeline.stackName);
  if (candidates.length !== 1) throw new Error('assembly must contain exactly one designated source pipeline stack');
  const mainId = candidates[0][0]; const seen = new Set<string>(); const visiting = new Set<string>(); const stackIds: string[] = []; const assets: string[] = [];
  const stacks = new Map<string, { region: string; name: string; template: any }>();
  const pseudo = (text: string, region: string, stackName = '') => text.replace(/\$\{([^}]+)\}/g, (_, key) => {
    const values: Record<string, string> = { 'AWS::Partition': 'aws', 'AWS::AccountId': c.source.accountId, 'AWS::Region': region, 'AWS::URLSuffix': 'amazonaws.com', 'AWS::StackName': stackName };
    if (values[key] === undefined) throw new Error(`unknown structural assembly placeholder ${key}`); return values[key];
  });
  const visit = (id: string): void => {
    if (visiting.has(id)) throw new Error('assembly dependency cycle'); if (seen.has(id)) return;
    const a = artifacts[id]; if (!a) throw new Error(`missing assembly dependency ${id}`);
    visiting.add(id);
    if (!Array.isArray(a.dependencies ?? []) || !Array.isArray(a.properties?.additionalDependencies ?? [])) throw new Error('assembly dependency list is invalid');
    for (const dependency of new Set([...(a.dependencies ?? []), ...(a.properties?.additionalDependencies ?? [])])) { if (typeof dependency !== 'string') throw new Error('assembly dependency ID is invalid'); visit(dependency); }
    if (a.type === 'aws:cloudformation:stack') {
      const match = /^aws:\/\/(\d{12})\/([a-z0-9-]+)$/.exec(a.environment ?? ''); const p = a.properties; const name = p?.stackName ?? id;
      if (!match || match[1] !== c.source.accountId || !c.source.regions.includes(match[2]) || !p || typeof name !== 'string' || !/^[A-Za-z][A-Za-z0-9-]{0,127}$/.test(name) ||
          !name.startsWith(c.pipeline.stackPrefix) || [c.source.foundationStackName, n.initializerStackName].includes(name)) throw new Error('selected stack is outside its source account/region/stack namespace');
      const region = match[2]; const toolkit = c.bootstrap[region];
      if (id === mainId && region !== c.source.homeRegion) throw new Error('main pipeline must be in the bound source home region');
      if (pseudo(p.assumeRoleArn ?? '', region) !== toolkit.deployRoleArn || pseudo(p.cloudFormationExecutionRoleArn ?? '', region) !== toolkit.cfnExecutionRoleArn ||
          p.assumeRoleExternalId || p.requiresBootstrapStackVersion !== undefined && (!Number.isInteger(p.requiresBootstrapStackVersion) || p.requiresBootstrapStackVersion > 32) ||
          p.bootstrapStackVersionSsmParameter !== undefined && p.bootstrapStackVersionSsmParameter !== `/cdk-bootstrap/${toolkit.qualifier}/version`) throw new Error('selected stack bootstrap deployment/execution identity mismatch');
      if (p.lookupRole && (pseudo(p.lookupRole.arn ?? '', region) !== toolkit.lookupRoleArn || p.lookupRole.assumeRoleExternalId ||
          p.lookupRole.requiresBootstrapStackVersion !== undefined && p.lookupRole.requiresBootstrapStackVersion > 32 ||
          p.lookupRole.bootstrapStackVersionSsmParameter !== undefined && p.lookupRole.bootstrapStackVersionSsmParameter !== `/cdk-bootstrap/${toolkit.qualifier}/version`)) throw new Error('selected stack lookup role is outside its project source toolkit');
      if (a.additionalMetadataFile !== undefined) json(a.additionalMetadataFile);
      const template = json(p.templateFile);
      if (!template.Resources || typeof template.Resources !== 'object' || Array.isArray(template.Resources)) throw new Error('selected stack requires resource data');
      stacks.set(id, { region, name, template }); stackIds.push(id);
    } else if (a.type === 'cdk:asset-manifest') assets.push(id);
    else throw new Error(`unsupported selected assembly artifact ${a.type}; member stages are not initialization dependencies`);
    visiting.delete(id); seen.add(id);
  };
  visit(mainId);
  const stackNames = new Set<string>();
  for (const s of stacks.values()) { if (stackNames.has(s.name)) throw new Error('duplicate selected physical stack name'); stackNames.add(s.name); }
  const exports = new Map<string, { value: any; stack: string }>();
  for (const [id, s] of stacks) for (const output of Object.values(s.template.Outputs ?? {}) as any[]) {
    if (output.Export?.Name !== undefined) {
      const name = typeof output.Export.Name === 'string' ? pseudo(output.Export.Name, s.region, s.name) : undefined;
      if (!name || exports.has(name)) throw new Error('unsupported or duplicate selected stack export');
      exports.set(name, { value: output.Value, stack: id });
    }
  }
  const scalar = (value: any, stack: string, depth = 0): any => {
    if (depth > 50) throw new Error('cyclic/overdeep assembly structural expression');
    const s = stacks.get(stack)!;
    if (typeof value === 'string') return pseudo(value, s.region, s.name);
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('concrete structural assembly value required');
    if (value['Fn::Join']) return value['Fn::Join'][1].map((v: any) => scalar(v, stack, depth + 1)).join(value['Fn::Join'][0]);
    if (value['Fn::Sub']) {
      const [text, vars] = typeof value['Fn::Sub'] === 'string' ? [value['Fn::Sub'], {}] : value['Fn::Sub'];
      return text.replace(/\$\{([^}]+)\}/g, (_: string, key: string) => vars[key] !== undefined ? scalar(vars[key], stack, depth + 1)
        : key.includes('.') && !key.startsWith('AWS::') ? scalar({ 'Fn::GetAtt': key.split('.') }, stack, depth + 1) : scalar({ Ref: key }, stack, depth + 1));
    }
    if (value['Fn::ImportValue']) {
      const name = scalar(value['Fn::ImportValue'], stack, depth + 1); const found = exports.get(name);
      if (!found) throw new Error('structural import is not owned by the selected source support graph');
      return scalar(found.value, found.stack, depth + 1);
    }
    const reference = value.Ref ?? (Array.isArray(value['Fn::GetAtt']) ? value['Fn::GetAtt'][0] : value['Fn::GetAtt']?.split('.')[0]);
    if (!reference) throw new Error('unsupported structural assembly expression');
    if (reference.startsWith('AWS::')) return pseudo(`\${${reference}}`, s.region, s.name);
    const resource = s.template.Resources[reference]; if (!resource) throw new Error('structural reference is outside its selected stack');
    const p = resource.Properties ?? {};
    const attr = value.Ref ? undefined : Array.isArray(value['Fn::GetAtt']) ? value['Fn::GetAtt'][1] : value['Fn::GetAtt'].split('.')[1];
    const name = resource.Type === 'AWS::IAM::Role' ? p.RoleName ?? `${s.name}-${reference}-native`.slice(0, 64)
      : resource.Type === 'AWS::S3::Bucket' ? p.BucketName ?? `${s.name}-${reference}-native`.toLowerCase().slice(0, 63) : p.Name;
    if (!attr) return scalar(name, stack, depth + 1);
    if (attr !== 'Arn') throw new Error('unsupported structural attribute');
    if (resource.Type === 'AWS::IAM::Role') return `arn:aws:iam::${c.source.accountId}:role/${scalar(name, stack, depth + 1)}`;
    if (resource.Type === 'AWS::S3::Bucket') return `arn:aws:s3:::${scalar(name, stack, depth + 1)}`;
    // Namespace proof for this owned GetAtt only; never a submitted key ID.
    if (resource.Type === 'AWS::KMS::Key') return `arn:aws:kms:${s.region}:${c.source.accountId}:key/${s.name}-${reference}`;
    if (resource.Type === 'AWS::CodeBuild::Project') return `arn:aws:codebuild:${s.region}:${c.source.accountId}:project/${scalar(name ?? `${s.name}-${reference}-native`, stack, depth + 1)}`;
    if (resource.Type === 'AWS::CodePipeline::Pipeline') return `arn:aws:codepipeline:${s.region}:${c.source.accountId}:${scalar(name, stack, depth + 1)}`;
    throw new Error('unsupported structural ARN reference');
  };
  const declaredRoles = new Set<string>();
  for (const [id, s] of stacks) for (const [logicalId, resource] of Object.entries(s.template.Resources) as [string, any][]) {
    if (resource.Type === 'AWS::IAM::Role') {
      if (resource.Condition !== undefined) throw new Error('conditional source IAM role declarations cannot prove bounded service-role ownership');
      declaredRoles.add(scalar({ 'Fn::GetAtt': [logicalId, 'Arn'] }, id));
    }
  }
  const ownRole = (value: any, id: string) => {
    const arn = String(scalar(value, id));
    if (!arn.startsWith(`arn:aws:iam::${c.source.accountId}:role/${c.pipeline.stackPrefix}`) || !declaredRoles.has(arn)) throw new Error('source service role must be declared/bounded in the selected project graph, not an unowned namespaced import');
  };
  const nameIn = (value: any, id: string, prefix: string) => { if (value !== undefined && !String(scalar(value, id)).startsWith(prefix)) throw new Error('resource physical name is outside its project namespace'); };
  const tags = (p: any, id: string) => {
    const values = new Map((p.Tags ?? []).map((t: any) => [t.Key, scalar(t.Value, id)]));
    if (values.get('org-forge:installation') !== c.installationId || values.get('org-forge:project') !== c.projectKey) throw new Error('source IAM/KMS ownership tags are required');
  };
  let pipelines = 0;
  const allowed = new Set(['AWS::CodePipeline::Pipeline', 'AWS::CodeBuild::Project', 'AWS::Events::Rule', 'AWS::S3::Bucket', 'AWS::S3::BucketPolicy', 'AWS::KMS::Key', 'AWS::KMS::Alias', 'AWS::IAM::Role', 'AWS::IAM::Policy', 'AWS::IAM::ManagedPolicy', 'AWS::Logs::LogGroup', 'AWS::CDK::Metadata']);
  for (const [id, s] of stacks) {
    for (const parameter of Object.values(s.template.Parameters ?? {}) as any[]) if (String(parameter.Type).startsWith('AWS::SSM::Parameter::Value') && parameter.Default !== `/cdk-bootstrap/${c.bootstrap[s.region].qualifier}/version`) throw new Error('foreign/default toolkit SSM lookup is not allowed');
    for (const r of Object.values(s.template.Resources) as any[]) {
      if (!allowed.has(r.Type)) throw new Error(`unsupported source delivery resource ${r.Type}`);
      const p = r.Properties ?? {};
      if (r.Type === 'AWS::IAM::Role') { nameIn(p.RoleName, id, c.pipeline.stackPrefix); if (p.Path && p.Path !== '/' || scalar(p.PermissionsBoundary, id) !== c.boundaryArn) throw new Error('generated source role must have the immutable project boundary/root path'); tags(p, id); }
      if (['AWS::IAM::Policy', 'AWS::IAM::ManagedPolicy'].includes(r.Type)) {
        if (p.Users?.length || p.Groups?.length) throw new Error('source policies cannot attach to IAM users/groups');
        for (const role of p.Roles ?? []) nameIn(role, id, c.pipeline.stackPrefix);
        nameIn(p.ManagedPolicyName, id, c.pipeline.stackPrefix);
      }
      if (r.Type === 'AWS::S3::Bucket') nameIn(p.BucketName, id, c.pipeline.stackPrefix.toLowerCase());
      if (r.Type === 'AWS::S3::BucketPolicy') nameIn(p.Bucket, id, c.pipeline.stackPrefix.toLowerCase());
      if (r.Type === 'AWS::KMS::Key') tags(p, id);
      if (r.Type === 'AWS::KMS::Alias') nameIn(p.AliasName, id, `alias/${c.pipeline.stackPrefix.toLowerCase()}`);
      if (r.Type === 'AWS::Logs::LogGroup' && (!p.LogGroupName || !String(scalar(p.LogGroupName, id)).startsWith(`/aws/codebuild/${c.pipeline.stackPrefix}`))) throw new Error('source log group requires its project CodeBuild log namespace');
      if (r.Type === 'AWS::CodeBuild::Project') { nameIn(p.Name, id, c.pipeline.stackPrefix); ownRole(p.ServiceRole, id); if (p.Source?.Type !== 'CODEPIPELINE' || p.Artifacts?.Type !== 'CODEPIPELINE') throw new Error('source delivery builds must use current CodePipeline artifacts'); }
      if (r.Type === 'AWS::Events::Rule') { nameIn(p.Name, id, c.pipeline.stackPrefix); if (p.EventBusName && p.EventBusName !== 'default') throw new Error('only local default-bus delivery rules are supported');
        for (const target of p.Targets ?? []) { const arn = String(scalar(target.Arn, id)); if (!arn.startsWith(`arn:aws:codepipeline:${s.region}:${c.source.accountId}:${c.pipeline.stackPrefix}`) && !arn.startsWith(`arn:aws:codebuild:${s.region}:${c.source.accountId}:project/${c.pipeline.stackPrefix}`)) throw new Error('event target is outside project source delivery'); if (target.RoleArn) ownRole(target.RoleArn, id); }
      }
      if (r.Type === 'AWS::CodePipeline::Pipeline') {
        pipelines++; if (id !== mainId || scalar(p.Name, id) !== c.pipeline.name) throw new Error('only the designated main source pipeline may be initialized'); ownRole(p.RoleArn, id);
        const stores = p.ArtifactStores ?? (p.ArtifactStore ? [{ Region: s.region, ArtifactStore: p.ArtifactStore }] : []);
        if (!Array.isArray(stores) || !stores.length) throw new Error('pipeline requires its project artifact store');
        for (const store of stores) {
          if (!c.source.regions.includes(store.Region) || store.ArtifactStore?.Type !== 'S3') throw new Error('artifact store region/type is outside source delivery');
          nameIn(store.ArtifactStore.Location, id, c.pipeline.stackPrefix.toLowerCase());
          if (store.ArtifactStore.EncryptionKey) {
            const key = store.ArtifactStore.EncryptionKey;
            if (key.Type !== 'KMS' || !String(scalar(key.Id, id)).startsWith(`arn:aws:kms:${store.Region}:${c.source.accountId}:key/`)) throw new Error('pipeline artifact key is outside its source region/account');
          }
        }
        const source = (p.Stages ?? []).flatMap((stage: any) => stage.Actions ?? []).filter((a: any) => a.ActionTypeId?.Category === 'Source');
        if (source.length !== 1 || source[0].ActionTypeId.Provider !== 'CodeCommit' || scalar(source[0].Configuration?.RepositoryName, id) !== c.repository.name || scalar(source[0].Configuration?.BranchName, id) !== c.repository.branch ||
            source[0].Region && source[0].Region !== c.source.homeRegion) throw new Error('pipeline source is not the bound repository/protected branch');
        if (source[0].RoleArn) ownRole(source[0].RoleArn, id);
      }
    }
  }
  if (pipelines !== 1) throw new Error('selected delivery graph requires exactly one pipeline');
  const publishedFiles: { path: string; region: string; bucket: string; key: string; packaging: string }[] = [];
  for (const id of assets) {
    const a = json(artifacts[id].properties?.file);
    for (const [kind, entries] of [['file', a.files ?? {}], ['docker', a.dockerImages ?? {}]] as const) for (const asset of Object.values(entries) as any[]) {
      const source = asset.source;
      if (!source || source.executable || source.command || source.commands) throw new Error('executable assembly assets are not allowed');
      const path = local(kind === 'file' ? source.path : source.directory, kind === 'docker' ? 'directory' : 'either'); checkTree(path);
      if (kind === 'file' && !['file', 'zip'].includes(source.packaging)) throw new Error('unknown file asset packaging');
      if (kind === 'docker' && source.dockerFile) local(relative(root, resolve(path, source.dockerFile)));
      if (kind === 'docker') {
        for (const context of Object.values(source.dockerBuildContexts ?? {})) { const contained = local(relative(root, resolve(path, String(context))), 'directory'); checkTree(contained); }
        if (source.dockerBuildSecrets !== undefined || source.dockerBuildSsh !== undefined || source.dockerOutputs !== undefined ||
            (source.cacheFrom ?? []).some((cache: any) => cache.type !== 'registry') || source.cacheTo && source.cacheTo.type !== 'registry') throw new Error('Docker host secrets/SSH/output/local-cache hooks are not supported by the contained initialization asset profile');
      }
      if (!asset.destinations || !Object.keys(asset.destinations).length) throw new Error('asset requires explicit source publishing destinations');
      for (const dest of Object.values(asset.destinations) as any[]) {
        const region = pseudo(dest.region ?? c.source.homeRegion, c.source.homeRegion); const t = c.bootstrap[region];
        if (!t || dest.assumeRoleExternalId || pseudo(dest.assumeRoleArn ?? '', region) !== (kind === 'file' ? t.fileRoleArn : t.imageRoleArn) ||
            kind === 'file' && pseudo(dest.bucketName ?? '', region) !== t.bucketName || kind === 'docker' && pseudo(dest.repositoryName ?? '', region) !== t.imageRepositoryName) throw new Error('asset publishing destination is outside the exact project source toolkit');
        if (kind === 'file') publishedFiles.push({ path, region, bucket: t.bucketName, key: dest.objectKey, packaging: source.packaging });
      }
    }
  }
  for (const [id, stack] of stacks) {
    const properties = artifacts[id].properties;
    if (properties.stackTemplateAssetObjectUrl !== undefined) {
      const url = new URL(pseudo(properties.stackTemplateAssetObjectUrl, stack.region));
      if (url.username || url.password || url.search || url.hash || url.port) throw new Error('template asset URL must not contain credentials/overrides');
      let bucket: string; let key: string;
      if (url.protocol === 's3:') { bucket = url.hostname; key = decodeURIComponent(url.pathname.slice(1)); }
      else if (url.protocol === 'https:') {
        const host = /^([a-z0-9-]+)\.s3(?:\.[a-z0-9-]+)?\.amazonaws\.com$/.exec(url.hostname);
        if (host) { bucket = host[1]; key = decodeURIComponent(url.pathname.slice(1)); }
        else if (/^s3(?:\.[a-z0-9-]+)?\.amazonaws\.com$/.test(url.hostname)) { const parts = url.pathname.slice(1).split('/'); bucket = parts.shift()!; key = decodeURIComponent(parts.join('/')); }
        else throw new Error('template asset URL is not an approved S3 publishing location');
      } else throw new Error('unsupported template asset URL');
      if (!publishedFiles.some((file) => file.path === local(properties.templateFile) && file.packaging === 'file' && file.region === stack.region && file.bucket === bucket && file.key === key)) throw new Error('template asset URL does not publish the validated selected template file');
    }
  }
  return { stackIds, pipelineName: c.pipeline.name };
}
