import { z } from 'zod';

export const EnvDnsMode = z.enum(['none', 'shared', 'delegated']);
export type EnvDnsMode = z.infer<typeof EnvDnsMode>;

/**
 * Foundation account emails are derived from the declared strategy — the
 * single sanctioned exception to "never auto-generate addresses" (project
 * env emails are always explicit literals). Shared with the bootstrap stack
 * so validation and synthesis can never disagree.
 */
export function foundationEmail(accountEmail: { domain: string; localPartPrefix: string }, accountName: string): string {
  return `${accountEmail.localPartPrefix}+${accountName}@${accountEmail.domain}`;
}

const envSchema = z
  .object({
    accountName: z.string().min(1).max(50),
    enabled: z.boolean(),
    // Explicit literal per env. The forge never auto-generates addresses:
    // plus-addressing support varies by mail provider (spec §19.1).
    email: z.string().email(),
    deployRegions: z.array(z.string().min(1)).optional(),
    dns: z
      .object({
        parentDomain: z.string().min(1).optional(),
        mode: EnvDnsMode.default('shared'),
      })
      .strict()
      .optional(),
  })
  .strict();

const sandboxEnvSchema = envSchema.extend({ name: z.string().min(1) }).strict();

export const ProjectConfig = z
  .object({
    key: z.string().regex(/^[a-z0-9-]+$/),
    repository: z.union([z.string().min(1).max(100), z.literal(false)]),
    environments: z
      .object({
        beta: envSchema.optional(),
        prod: envSchema.optional(),
        sandbox: z.array(sandboxEnvSchema).optional(),
      })
      .strict(),
    dns: z
      .object({
        topLevelAlias: z
          .object({ record: z.string().min(1), targetEnv: z.enum(['beta', 'prod']), target: z.string().min(1).optional() })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    pipeline: z.object({ requireProductionApproval: z.boolean() }).strict(),
  })
  .strict();
export type ProjectConfig = z.infer<typeof ProjectConfig>;

export const OrganizationConfig = z
  .object({
    organizationName: z.string().min(1),
    homeRegion: z.string().min(1),
    accountEmail: z.object({ domain: z.string().min(1), localPartPrefix: z.string().min(1) }).strict(),
    foundation: z
      .object({
        orgInfra: z.object({ accountName: z.string().min(1).max(50) }).strict(),
        source: z.object({ accountName: z.string().min(1).max(50) }).strict(),
        dns: z.object({ accountName: z.string().min(1).max(50), enabled: z.boolean() }).strict(),
        images: z.object({ accountName: z.string().min(1).max(50), enabled: z.boolean() }).strict(),
      })
      .strict(),
    identity: z
      .object({
        enabled: z.boolean(),
        identitySource: z.enum(['identity-center-directory']),
        groups: z.array(z.string().min(1)),
        permissionSets: z.record(
          z.object({ sessionHours: z.number().positive(), policies: z.array(z.string().min(1)) }).strict(),
        ),
        delegatedAdminAccount: z.string().min(1),
        externalIdp: z.unknown().optional(),
      })
      .strict(),
    dns: z
      .object({ parentDomains: z.array(z.string().min(1)), autoDelegateProjectZones: z.boolean() })
      .strict(),
    security: z
      .object({
        scpGuardrails: z.boolean(),
        requireReviewForSCPChanges: z.boolean(),
        costProfile: z.enum(['minimal']),
        extraScps: z.array(z.enum(['deny-gpu-instances'])).default([]),
      })
      .strict(),
    billing: z
      .object({
        alertEmails: z.array(z.string().email()).min(1),
        monthlyThresholdsUsd: z
          .array(z.number().positive())
          .default([1, 10, 25])
          .refine((thresholds) => thresholds.every((value, index) => index === 0 || thresholds[index - 1] < value), {
            message: 'monthlyThresholdsUsd must arrive sorted ascending',
          }),
      })
      .strict(),
    projects: z.array(ProjectConfig),
  })
  .strict()
  .superRefine((cfg, ctx) => {
    const keys = cfg.projects.map((p) => p.key);
    if (new Set(keys).size !== keys.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'duplicate project key' });
    }
    const names = [
      cfg.foundation.orgInfra.accountName,
      cfg.foundation.source.accountName,
      cfg.foundation.dns.accountName,
      cfg.foundation.images.accountName,
    ];
    const emails: string[] = [];
    // Derived foundation emails join the uniqueness net (same formula the
    // bootstrap stack uses). dns/images join only when enabled (created).
    const foundationAccounts = [cfg.foundation.orgInfra, cfg.foundation.source];
    if (cfg.foundation.dns.enabled) foundationAccounts.push(cfg.foundation.dns);
    if (cfg.foundation.images.enabled) foundationAccounts.push(cfg.foundation.images);
    for (const account of foundationAccounts) {
      const derived = foundationEmail(cfg.accountEmail, account.accountName);
      const parsed = z.string().email().safeParse(derived);
      if (!parsed.success) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `foundation account '${account.accountName}' derives invalid email '${derived}'` });
      }
      emails.push(derived);
    }
    const repos: string[] = [];
    for (const p of cfg.projects) {
      const envs = [
        ...(p.environments.beta ? [p.environments.beta] : []),
        ...(p.environments.prod ? [p.environments.prod] : []),
        ...(p.environments.sandbox ?? []),
      ];
      for (const e of envs) {
        names.push(e.accountName);
        emails.push(e.email);
        const dnsMode = e.dns?.mode ?? 'shared';
        const parent = e.dns?.parentDomain;
        if (dnsMode === 'delegated' && !parent) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: `project ${p.key}: delegated DNS requires parentDomain` });
        }
        if (parent && !cfg.dns.parentDomains.includes(parent)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `project ${p.key}: parentDomain ${parent} is not configured in dns.parentDomains`,
          });
        }
      }
      if (p.environments.prod?.enabled && !p.pipeline.requireProductionApproval) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `project ${p.key}: prod requires approval contract` });
      }
      if (typeof p.repository === 'string') repos.push(p.repository);
      if (p.dns?.topLevelAlias) {
        const target = p.dns.topLevelAlias.targetEnv === 'prod' ? p.environments.prod : p.environments.beta;
        if (!target?.enabled) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: `project ${p.key}: alias target env is not enabled` });
        }
        const record = p.dns.topLevelAlias.record;
        const inside = cfg.dns.parentDomains.some((d) => record === d || record.endsWith(`.${d}`));
        if (!inside) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: `project ${p.key}: top-level alias ${record} is not inside dns.parentDomains` });
        }
      }
    }
    if (new Set(names).size !== names.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'duplicate account name' });
    }
    if (new Set(emails).size !== emails.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'duplicate email' });
    }
    if (new Set(repos).size !== repos.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'duplicate repository' });
    }
  });
export type OrganizationConfig = z.infer<typeof OrganizationConfig>;
export type OrganizationConfigInput = z.input<typeof OrganizationConfig>;

export function validateOrganizationConfig(unknownConfig: unknown): OrganizationConfig {
  return OrganizationConfig.parse(unknownConfig);
}

export interface StableEnv {
  env: string;
  accountName: string;
}
export interface StableProject {
  key: string;
  envs: StableEnv[];
}

/**
 * Adapter from validated config to the rename-guard shape. Sandbox entries
 * use their `name` as the env key (the schema field is `name`, not `env`).
 */
export function toStableProjects(input: OrganizationConfig): StableProject[] {
  return input.projects.map((p) => ({
    key: p.key,
    envs: [
      ...(p.environments.beta ? [{ env: 'beta', accountName: p.environments.beta.accountName }] : []),
      ...(p.environments.prod ? [{ env: 'prod', accountName: p.environments.prod.accountName }] : []),
      ...(p.environments.sandbox ?? []).map((s) => ({ env: s.name, accountName: s.accountName })),
    ],
  }));
}

/**
 * Renames are migrations, not edits: a removed key plus an added key in one
 * change is treated as a probable rename and rejected so the operator
 * performs remove-then-add as separate, reviewed commits. Account renames
 * are rejected outright (CfnAccount name/email are immutable).
 */
export function assertStableKeys(oldProjects: StableProject[], nextProjects: StableProject[]): void {
  const oldByKey = new Map(oldProjects.map((p) => [p.key, p]));
  const nextByKey = new Map(nextProjects.map((p) => [p.key, p]));
  for (const [key, next] of nextByKey) {
    const old = oldByKey.get(key);
    if (!old) {
      const removed = [...oldByKey.keys()].filter((k) => !nextByKey.has(k));
      if (removed.length > 0) {
        throw new Error(`possible project rename (${removed.join(',')} -> ${key}): treat as migration, not edit`);
      }
      continue;
    }
    const oldEnvs = new Map(old.envs.map((e) => [e.env, e.accountName]));
    for (const e of next.envs) {
      const oldName = oldEnvs.get(e.env);
      if (oldName !== undefined && oldName !== e.accountName) {
        throw new Error(`account rename (${key}/${e.env}): treat as migration, not edit`);
      }
    }
  }
}
