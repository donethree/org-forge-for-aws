import { z } from 'zod';
import { importedAccountsSchema } from '../../lib/imports/contracts.js';
import { aliasPattern } from '../../lib/project-access/model.cjs';
import { checkScpGuardrails, scpListSchema, scpSecuritySchema } from '../../lib/policies/catalog/contracts.js';
import { auditConfigSchema } from '../../lib/cloudtrail/config.js';
import type { AccountIdentity, ActiveAccount, CfnTemplate, InventoryManifest, InventorySnapshot } from '../../lib/inventory/types.js';

// Helper-side wire formats only. No bootstrap, CDK or deployment implementation
// is loaded; native account resource/output proof remains mandatory.
export const SERVICE_REGIONS: ReadonlySet<string> = new Set([
  'af-south-1', 'ap-east-1', 'ap-east-2', 'ap-northeast-1', 'ap-northeast-2', 'ap-northeast-3', 'ap-south-1', 'ap-south-2',
  'ap-southeast-1', 'ap-southeast-2', 'ap-southeast-3', 'ap-southeast-4', 'ap-southeast-5', 'ap-southeast-6', 'ap-southeast-7',
  'ca-central-1', 'ca-west-1', 'eu-central-1', 'eu-central-2', 'eu-north-1', 'eu-south-1', 'eu-south-2', 'eu-west-1', 'eu-west-2', 'eu-west-3',
  'il-central-1', 'me-central-1', 'me-south-1', 'mx-central-1', 'sa-east-1', 'us-east-1', 'us-east-2', 'us-west-1', 'us-west-2',
]);
const region = z.string().refine((r) => SERVICE_REGIONS.has(r), 'unsupported helper service region');
const slug = z.string().max(40).regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/);
const organizationName = z.string().min(2).max(41).regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/);
const env = z.object({ enabled: z.boolean(), accountName: z.string().min(1), email: z.string().email(), deployRegions: z.array(region).optional() }).passthrough();
const helperConfig = z.object({
  organizationName, homeRegion: region,
  accountEmail: z.object({ domain: z.string().min(1).transform((s) => s.toLowerCase().replace(/\.$/, '')), localPartPrefix: z.string().min(1) }),
  foundation: z.object({ orgInfra: z.object({ accountName: z.string().min(1) }), source: z.object({ accountName: z.string().min(1) }), dns: z.object({ accountName: z.string().min(1), enabled: z.boolean() }) }),
  identity: z.object({ enabled: z.boolean(), permissions: z.object({ diagnostics: z.object({ enabled: z.boolean() }).default({ enabled: false }) }).default({ diagnostics: { enabled: false } }) }).passthrough(),
  security: scpSecuritySchema,
  audit: auditConfigSchema,
  projects: z.array(z.object({ key: slug, accessAlias: z.string().regex(aliasPattern).optional(), repository: z.union([z.string().min(1), z.literal(false)]), scps: scpListSchema('project'), environments: z.object({ beta: env.optional(), prod: env.optional(), sandbox: z.array(env.extend({ name: slug })).optional() }),
    delivery: z.object({ enabled: z.boolean(), branch: z.string().default('main') }).optional(),
    pipelineDiagnostics: z.object({ pipelines: z.array(z.object({ name: z.string().regex(/^[A-Za-z0-9.@_-]{1,100}$/), stackName: z.string().regex(/^[A-Za-z][A-Za-z0-9-]{0,127}$/), region: region.optional(), account: z.union([z.literal('source'), z.object({ environment: slug })]).optional() })) }).optional(),
  }).transform((p) => ({ ...p, delivery: p.delivery ?? { enabled: p.repository !== false, branch: 'main' } }))),
  importedAccounts: importedAccountsSchema.optional(),
}).passthrough().superRefine(checkScpGuardrails);
export type HelperConfig = z.infer<typeof helperConfig>;
export type HelperInventory = InventorySnapshot & { notices?: string[] };
export function parseHelperConfig(input: unknown): HelperConfig {
  const config = helperConfig.parse(input);
  if (new Set(config.projects.map((p) => p.key)).size !== config.projects.length) throw new Error('duplicate project keys');
  if (config.identity.permissions.diagnostics.enabled && !config.identity.enabled) throw new Error('diagnostics requires Identity Center');
  for (const project of config.projects) if (new Set(project.pipelineDiagnostics?.pipelines.map((p) => p.name)).size !== (project.pipelineDiagnostics?.pipelines.length ?? 0)) throw new Error('duplicate registered pipeline names');
  return config;
}

const account = z.string().regex(/^\d{12}$/);
const identity = z.object({ key: z.string(), kind: z.enum(['foundation', 'project']), projectKey: z.string().optional(), envKey: z.string().optional(),
  stackName: z.string().regex(/^[A-Za-z][A-Za-z0-9-]{0,127}$/), logicalId: z.string().regex(/^[A-Za-z][A-Za-z0-9]*$/), outputKey: z.string().regex(/^[A-Za-z][A-Za-z0-9]*$/),
  accountName: z.string(), email: z.string().email(), accountId: account.optional() }).passthrough();
const manifestSchema = z.object({ version: z.literal(1), installation: z.object({ installationId: z.string(), managementAccountId: account,
  organizationId: z.string().regex(/^o-[a-z0-9]+$/), organizationName: z.string(), homeRegion: region }).passthrough(),
  accounts: z.record(z.string(), identity), stacks: z.record(z.string(), z.object({ state: z.enum(['pending', 'owned', 'deleting']), accountKeys: z.array(z.string()), template: z.unknown().optional() }).passthrough()),
  targets: z.array(z.object({ key: z.string(), kind: z.enum(['management', 'member', 'bootstrap']), accountId: account, region, stackName: z.string(),
    purpose: z.string(), action: z.enum(['deploy', 'preserve', 'deactivate', 'delete']), projectKey: z.string().optional(), updateOwner: z.enum(['foundation', 'cdk-self-mutation']) }).passthrough()).optional(),
  targetStates: z.record(z.string(), z.object({ state: z.enum(['pending', 'owned', 'deleting']), template: z.unknown().optional(), previousFingerprint: z.string().optional() }).passthrough()).optional(),
  retirements: z.record(z.string(), z.unknown()).optional(),
}).passthrough();
function assertAccountClassification(item: AccountIdentity, key: string): void {
  const valid = item.kind === 'foundation'
    ? /^foundation\/(org-infra|source|dns)$/.test(key) && item.projectKey === undefined && item.envKey === undefined
    : item.kind === 'project' && !!item.projectKey && !!item.envKey && key === `project/${item.projectKey}/${item.envKey}`;
  if (item.key !== key || !valid) throw new Error('native account key/classification disagrees');
}
export function parseHelperManifest(input: unknown): InventoryManifest {
  const parsed = manifestSchema.parse(input); const installation = parsed.installation;
  if (installation.installationId !== `org-forge:${installation.managementAccountId}:${installation.organizationId}` || parsed.stacks.OrgForgeBootstrapStack) throw new Error('invalid native installation/root registration');
  const ids = new Set([installation.managementAccountId]); const bindings = new Set<string>();
  for (const [key, item] of Object.entries(parsed.accounts)) {
    assertAccountClassification(item, key);
    if (item.accountId) { if (ids.has(item.accountId)) throw new Error('duplicate/management native account ID'); ids.add(item.accountId); }
    for (const binding of [`resource/${item.stackName}/${item.logicalId}`, `output/${item.stackName}/${item.outputKey}`]) {
      if (bindings.has(binding)) throw new Error('duplicate native account binding'); bindings.add(binding);
    }
    if (item.stackName !== 'OrgForgeBootstrapStack' && !parsed.stacks[item.stackName]?.accountKeys.includes(key)) throw new Error('unregistered native account owner');
    if (item.stackName === 'OrgForgeBootstrapStack' && !['foundation/org-infra', 'foundation/source'].includes(key)) throw new Error('invalid root account binding');
  }
  for (const target of parsed.targets ?? []) if (target.key !== `${target.kind}/${target.accountId}/${target.region}/${target.stackName}` || !ids.has(target.accountId)) throw new Error('native target coordinates disagree');
  return parsed as unknown as InventoryManifest;
}
export function isInspectableStackStatus(status: string): boolean {
  return ['CREATE_COMPLETE', 'UPDATE_COMPLETE', 'IMPORT_COMPLETE', 'UPDATE_IN_PROGRESS', 'UPDATE_COMPLETE_CLEANUP_IN_PROGRESS', 'UPDATE_FAILED',
    'UPDATE_ROLLBACK_IN_PROGRESS', 'UPDATE_ROLLBACK_COMPLETE_CLEANUP_IN_PROGRESS', 'UPDATE_ROLLBACK_FAILED', 'UPDATE_ROLLBACK_COMPLETE'].includes(status);
}
export function selectHelperAccounts(config: HelperConfig, inventory: InventorySnapshot, mode: 'setup' | 'inspect' = 'setup'): ActiveAccount[] {
  if (config.organizationName !== inventory.manifest.installation.organizationName || config.homeRegion !== inventory.manifest.installation.homeRegion) throw new Error('immutable installation identity mismatch');
  const declarations = [
    { key: 'foundation/org-infra', accountName: config.foundation.orgInfra.accountName, email: `${config.accountEmail.localPartPrefix}+${config.foundation.orgInfra.accountName}@${config.accountEmail.domain}`, enabled: true, regions: [config.homeRegion] },
    { key: 'foundation/source', accountName: config.foundation.source.accountName, email: `${config.accountEmail.localPartPrefix}+${config.foundation.source.accountName}@${config.accountEmail.domain}`, enabled: true, regions: [config.homeRegion] },
    { key: 'foundation/dns', accountName: config.foundation.dns.accountName, email: `${config.accountEmail.localPartPrefix}+${config.foundation.dns.accountName}@${config.accountEmail.domain}`, enabled: config.foundation.dns.enabled, regions: [config.homeRegion] },
    ...config.projects.flatMap((project) => [
      ...(project.environments.beta ? [{ key: 'beta', value: project.environments.beta }] : []),
      ...(project.environments.prod ? [{ key: 'prod', value: project.environments.prod }] : []),
      ...(project.environments.sandbox ?? []).map((s) => ({ key: s.name, value: s })),
    ].map((env) => ({ key: `project/${project.key}/${env.key}`, accountName: env.value.accountName, email: env.value.email, enabled: env.value.enabled,
      regions: [...new Set([config.homeRegion, ...(env.value.deployRegions ?? [])])] }))),
  ];
  return declarations.flatMap((declaration) => {
    const item: AccountIdentity | undefined = inventory.accounts[declaration.key];
    if (item) assertAccountClassification(item, declaration.key);
    if (item && (item.accountName !== declaration.accountName || item.email !== declaration.email)) throw new Error('immutable native account identity mismatch');
    if (!declaration.enabled || !item?.accountId) return [];
    if (inventory.manifest.retirements?.[item.accountId] || inventory.accountStates?.[item.accountId] !== 'ACTIVE') {
      if (mode === 'inspect') return []; // Never authorize an inactive target; unrelated targets remain inspectable.
      throw new Error(`account ${item.key} is retired or not ACTIVE; state ${inventory.accountStates?.[item.accountId] ?? 'unknown'}`);
    }
    return [{ key: item.key, accountId: item.accountId, regions: declaration.regions, ...(item.projectKey ? { projectKey: item.projectKey, envKey: item.envKey } : {}) }];
  });
}
export function validateAccountResource(template: CfnTemplate, logicalId: string, expected: AccountIdentity): void {
  const resource = template.Resources[logicalId];
  if (resource?.Type !== 'AWS::Organizations::Account' || resource.Properties?.AccountName !== expected.accountName || resource.Properties?.Email !== expected.email) throw new Error('native account resource identity mismatch');
}
