import { foundationEmail, type OrganizationConfig } from '../config/schema.js';
import { envOutputKey, projectStackName } from '../management/org-forge-project-stack.js';
import { ROOT_INVENTORY_STACK, type AccountIdentity, type ActiveAccount, type CfnTemplate,
  type InventorySnapshot } from './types.js';

export interface ReconciledTopology {
  templates: Record<string, CfnTemplate>;
  identities: AccountIdentity[];
  active: ActiveAccount[];
  newProjectAccessStacks?: ReadonlySet<string>;
}

interface Declaration {
  key: string; kind: 'foundation' | 'project'; projectKey?: string; envKey?: string;
  accountName: string; email: string; enabled: boolean; regions: string[]; stackName: string; outputKey: string;
}

function declarations(config: OrganizationConfig): Declaration[] {
  const result: Declaration[] = [];
  for (const [name, account] of Object.entries(config.foundation)) {
    const key = name === 'orgInfra' ? 'org-infra' : name;
    result.push({ key: `foundation/${key}`, kind: 'foundation', accountName: account.accountName,
      email: foundationEmail(config.accountEmail, account.accountName), enabled: !('enabled' in account) || account.enabled,
      regions: [config.homeRegion], stackName: key === 'org-infra' ? ROOT_INVENTORY_STACK : 'OrgForgeFoundationStack',
      outputKey: `${name === 'orgInfra' ? 'OrgInfra' : name[0].toUpperCase() + name.slice(1)}AccountId` });
  }
  for (const project of config.projects) {
    const envs = [
      ...(project.environments.beta ? [{ env: 'beta' as const, key: 'beta', value: project.environments.beta }] : []),
      ...(project.environments.prod ? [{ env: 'prod' as const, key: 'prod', value: project.environments.prod }] : []),
      ...(project.environments.sandbox ?? []).map((s) => ({ env: 'sandbox' as const, key: s.name, value: s })),
    ];
    for (const { env, key, value } of envs) result.push({
      key: `project/${project.key}/${key}`, kind: 'project', projectKey: project.key, envKey: key,
      accountName: value.accountName, email: value.email, enabled: value.enabled,
      regions: [...new Set([config.homeRegion, ...(value.deployRegions ?? [])])],
      stackName: projectStackName(project.key), outputKey: envOutputKey(env, env === 'sandbox' ? key : undefined),
    });
  }
  return result;
}

export function assertImmutableIdentities(config: OrganizationConfig, inventory: InventorySnapshot): void {
  const installation = inventory.manifest.installation;
  if (config.organizationName !== installation.organizationName || config.homeRegion !== installation.homeRegion) {
    throw new Error('immutable installation identity: organizationName and homeRegion cannot change');
  }
  const oldEmails = new Map(Object.values(inventory.accounts).map((a) => [a.email.toLowerCase(), a.key]));
  for (const declaration of declarations(config)) {
    const existing = inventory.accounts[declaration.key];
    if (existing && (existing.accountName !== declaration.accountName || existing.email !== declaration.email)) {
      throw new Error(`immutable account identity changed: ${declaration.key}`);
    }
    const emailOwner = oldEmails.get(declaration.email.toLowerCase());
    if (emailOwner && emailOwner !== declaration.key) throw new Error(`email belongs to historical identity ${emailOwner}`);
  }
}

export function selectActiveAccounts(config: OrganizationConfig, inventory: InventorySnapshot): ActiveAccount[] {
  assertImmutableIdentities(config, inventory);
  return declarations(config).flatMap((declaration) => {
    const identity = inventory.accounts[declaration.key];
    if (!declaration.enabled || !identity?.accountId) return [];
    if (inventory.manifest.retirements?.[identity.accountId]) throw new Error(`cannot activate ${identity.key}: recorded retirement requires explicit recovery`);
    const state = inventory.accountStates?.[identity.accountId];
    if (state !== 'ACTIVE') throw new Error(`cannot activate ${identity.key}: live account state is ${state ?? 'unknown'}`);
    return [{ key: identity.key, accountId: identity.accountId, regions: declaration.regions,
      ...(identity.projectKey ? { projectKey: identity.projectKey, envKey: identity.envKey } : {}) }];
  });
}

export function nativeProjectOwner(accounts: InventorySnapshot['accounts'], projectKey: string): string | undefined {
  const owners = new Set(Object.values(accounts).filter((a) => a.kind === 'project' && a.projectKey === projectKey).map((a) => a.stackName));
  if (owners.size > 1) throw new Error(`ambiguous native project stack ownership: ${projectKey}`);
  return owners.values().next().value;
}

function references(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(references);
  if (!value || typeof value !== 'object') return [];
  const object = value as Record<string, unknown>;
  const result: string[] = [];
  if (typeof object.Ref === 'string') result.push(object.Ref);
  const getAtt = object['Fn::GetAtt'];
  if (Array.isArray(getAtt) && typeof getAtt[0] === 'string') result.push(getAtt[0]);
  if (typeof getAtt === 'string') result.push(getAtt.split('.')[0]);
  if (typeof object.DependsOn === 'string') result.push(object.DependsOn);
  if (Array.isArray(object.DependsOn)) result.push(...object.DependsOn as string[]);
  return [...result, ...Object.values(object).flatMap(references)].filter((id) => !id.startsWith('AWS::'));
}

function renameBinding(template: CfnTemplate, from: string, to: string): void {
  if (template.Resources[to]) throw new Error(`native identity binding collision: ${from}/${to}`);
  const rewrite = (value: unknown, key = ''): unknown => {
    if (key === 'Ref' && value === from) return to;
    if (key === 'DependsOn') return Array.isArray(value) ? value.map((v) => v === from ? to : v) : value === from ? to : value;
    if (key === 'Fn::GetAtt') {
      if (Array.isArray(value)) return [value[0] === from ? to : value[0], ...value.slice(1)];
      if (typeof value === 'string' && value.startsWith(`${from}.`)) return `${to}${value.slice(from.length)}`;
    }
    if (Array.isArray(value)) return value.map((v) => rewrite(v));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, rewrite(v, k)]));
    return value;
  };
  template.Resources[to] = template.Resources[from];
  delete template.Resources[from];
  const rewritten = rewrite(template) as CfnTemplate;
  Object.assign(template, rewritten);
}

/** Keep only native identity dependencies, not obsolete automation from an old template. */
function preserveAccount(target: CfnTemplate, original: CfnTemplate, identity: AccountIdentity): void {
  const visiting = new Set<string>();
  const copied = new Set<string>();
  const copy = (id: string): void => {
    if (copied.has(id)) return;
    if (visiting.has(id)) throw new Error(`cyclic native identity dependency ${id}`);
    const resource = original.Resources[id];
    if (!resource) {
      const parameters = original.Parameters as Record<string, unknown> | undefined;
      if (parameters?.[id]) {
        const current = (target.Parameters ?? {}) as Record<string, unknown>;
        target.Parameters = { ...current, [id]: structuredClone(parameters[id]) };
        return;
      }
      throw new Error(`missing native identity dependency ${id}`);
    }
    if (!['AWS::Organizations::Account', 'AWS::Organizations::OrganizationalUnit'].includes(resource.Type)) {
      throw new Error(`unsupported identity dependency ${id}: recovery required`);
    }
    if (!target.Resources[id]) {
      const equivalent = Object.entries(target.Resources).find(([, current]) => current.Type === resource.Type && (
        resource.Type === 'AWS::Organizations::Account'
          ? current.Properties?.Email === resource.Properties?.Email
          : current.Properties?.Name === resource.Properties?.Name
      ));
      if (equivalent) renameBinding(target, equivalent[0], id);
    }
    visiting.add(id);
    for (const dependency of references(resource)) copy(dependency);
    // Preserve immutable bindings/properties, but never perpetuate destructive
    // pre-fix rollback/replacement defaults for retained native identity parents.
    target.Resources[id] = { ...structuredClone(resource), DeletionPolicy: 'Retain', UpdateReplacePolicy: 'Retain' };
    visiting.delete(id); copied.add(id);
  };
  copy(identity.logicalId);
  target.Outputs ??= {};
  target.Outputs[identity.outputKey] = structuredClone(original.Outputs?.[identity.outputKey] ?? {
    Value: { 'Fn::GetAtt': [identity.logicalId, 'AccountId'] },
  });
}

function capacity(template: CfnTemplate): void {
  if (Buffer.byteLength(JSON.stringify(template), 'utf8') > 51_200 || Object.keys(template.Resources).length > 500 ||
      Object.keys(template.Outputs ?? {}).length > 200) throw new Error('native topology template capacity limit exceeded');
}

export function reconcileTopology(input: {
  config: OrganizationConfig; inventory: InventorySnapshot; freshTemplates: Record<string, CfnTemplate>;
}): ReconciledTopology {
  const { config, inventory } = input;
  assertImmutableIdentities(config, inventory);
  const templates = structuredClone(input.freshTemplates);
  const identities = structuredClone(inventory.accounts);
  const ownerNames = new Map<string, string>();
  for (const project of config.projects) {
    const desiredName = projectStackName(project.key); const owner = nativeProjectOwner(identities, project.key);
    if (owner && owner !== desiredName) {
      ownerNames.set(desiredName, owner);
      if (templates[desiredName]) {
        if (templates[owner]) throw new Error(`duplicate native project templates: ${project.key}`);
        templates[owner] = templates[desiredName]; delete templates[desiredName];
      }
    }
  }
  for (const identity of Object.values(identities)) {
    if (identity.stackName === ROOT_INVENTORY_STACK) continue;
    const original = inventory.stacks[identity.stackName]?.template;
    if (!original) {
      if (!identity.accountId && inventory.manifest.stacks[identity.stackName]?.state === 'pending') {
        templates[identity.stackName] = structuredClone(inventory.manifest.stacks[identity.stackName].template!);
        continue;
      }
      throw new Error(`missing owned account template ${identity.stackName}`);
    }
    templates[identity.stackName] ??= { Resources: {} };
    // A checkpointed addition to an owned stack is not deployed yet. Its
    // original binding lives in the verified update intent, not the old stack.
    const planned = inventory.manifest.stacks[identity.stackName]?.template;
    const pending = !identity.accountId && !original.Resources[identity.logicalId] ? planned : undefined;
    const resource = pending?.Resources[identity.logicalId];
    if (pending && (resource?.Type !== 'AWS::Organizations::Account' ||
        resource.Properties?.AccountName !== identity.accountName || resource.Properties?.Email !== identity.email)) {
      throw new Error(`pending native account binding disagrees with inventory: ${identity.key}`);
    }
    preserveAccount(templates[identity.stackName], pending ?? original, identity);
  }
  for (const raw of declarations(config)) {
    const declaration = { ...raw, stackName: ownerNames.get(raw.stackName) ?? raw.stackName };
    if (!declaration.enabled) continue;
    let identity = identities[declaration.key];
    if (!identity) {
      const template = templates[declaration.stackName];
      const output = template?.Outputs?.[declaration.outputKey] as { Value?: { 'Fn::GetAtt'?: string[] } } | undefined;
      const [logicalId, attribute] = output?.Value?.['Fn::GetAtt'] ?? [];
      const resource = template?.Resources[logicalId];
      if (resource?.Type !== 'AWS::Organizations::Account' || attribute !== 'AccountId' ||
          resource.Properties?.Email !== declaration.email || resource.Properties?.AccountName !== declaration.accountName) {
        throw new Error(`missing native account binding for enabled declaration ${declaration.key}`);
      }
      identity = { key: declaration.key, kind: declaration.kind, stackName: declaration.stackName,
        logicalId, outputKey: declaration.outputKey, accountName: declaration.accountName, email: declaration.email,
        ...(declaration.projectKey ? { projectKey: declaration.projectKey, envKey: declaration.envKey } : {}) };
      identities[identity.key] = identity;
    }
  }
  for (const [name, template] of Object.entries(templates)) {
    for (const [logicalId, resource] of Object.entries(template.Resources)) {
      if (resource.Type === 'AWS::Organizations::Account' && !Object.values(identities).some((a) => a.stackName === name && a.logicalId === logicalId)) {
        throw new Error(`undeclared native account resource ${name}/${logicalId}`);
      }
    }
    if (Object.keys(template.Resources).length === 0) delete templates[name];
    else capacity(template);
  }
  const newProjectAccessStacks = new Set(config.projects.flatMap(({ key, templateVersion }) => {
    const name = projectStackName(key);
    return templateVersion === '1.0' && templates[name] && !ownerNames.has(name) && !inventory.manifest.stacks[name] && !inventory.stacks[name] ? [name] : [];
  }));
  return { templates, identities: Object.values(identities), active: selectActiveAccounts(config, { ...inventory, accounts: identities }), newProjectAccessStacks };
}
