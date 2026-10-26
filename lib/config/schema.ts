import { z } from 'zod';
import { SUPPORTED_REGIONS } from './supported-regions.js';
import { isExactRolePath } from './iam-role.js';
import { appGitReadRoleName, organizationArtifactBucketName, projectArtifactBucketName, projectBuildRoleName, projectPipelineRoleName } from './names.js';

export function canonicalDomain(value: string): string {
  const domain = value.toLowerCase().replace(/\.$/, '');
  const labels = domain.split('.');
  if (domain.length > 253 || labels.length < 2 || labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) throw new Error('invalid DNS domain');
  return domain;
}
const domainSchema = z.string().transform((value, ctx) => {
  try { return canonicalDomain(value); } catch { ctx.addIssue({ code: 'custom', message: 'invalid DNS domain' }); return z.NEVER; }
});
const regionSchema = z.string().refine((region) => SUPPORTED_REGIONS.has(region), 'unsupported commercial region: update the committed supported-region catalog after validating service support');
const slug = z.string().max(40).regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/, 'expected a letter-led single-hyphen-separated lowercase slug');
const repositorySchema = z.string().min(1).max(100).regex(/^[A-Za-z0-9_.-]+$/).refine((name) =>
  name.toLowerCase() !== 'organization' && !/\.git$/i.test(name) && !/^\.{1,2}$/.test(name), 'reserved or unsupported CodeCommit repository name');
export function budgetCents(amount: number): number {
  const cents = Math.round(amount * 100);
  if (!Number.isFinite(amount) || amount <= 0 || !/^\d+(?:\.\d{1,2})?$/.test(String(amount)) || !Number.isSafeInteger(cents)) throw new Error('budget must be positive, finite, safely representable integer cents with at most two decimal places');
  return cents;
}
const budgetSchema = z.number().refine((value) => { try { budgetCents(value); return true; } catch { return false; } }, 'budget must be finite positive integer cents (at most two decimals, safely representable)');
// Organizations CreateAccount is narrower than a generic name/email string.
const accountNameSchema = z.string().min(1).max(50).regex(/^[\x20-\x7e]+$/, 'account name must contain printable ASCII only');
const accountEmailSchema = z.string().email().min(6).max(64).regex(/^[\x20-\x7e]+$/, 'account email must contain ASCII only');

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
    accountName: accountNameSchema,
    enabled: z.boolean(),
    // Explicit literal per env. The forge never auto-generates addresses:
    // plus-addressing support varies by mail provider (spec §19.1).
    email: accountEmailSchema,
    deployRegions: z.array(regionSchema).refine((regions) => new Set(regions).size === regions.length, 'duplicate deploy region').optional(),
    runtimePullRoleNames: z.array(z.string().refine(isExactRolePath, 'runtime pull role must be an exact IAM role path/name (name <=64, path <=512, no wildcard, policy variable or ARN)'))
      .refine((roles) => new Set(roles.map((role) => role.toLowerCase())).size === roles.length, 'duplicate runtime pull role').optional(),
  })
  .strict();

const sandboxEnvSchema = envSchema.extend({ name: slug.refine((name) => !['beta', 'prod'].includes(name), 'sandbox name beta/prod is reserved') }).strict();

export const ProjectConfig = z
  .object({
    key: slug,
    repository: z.union([repositorySchema, z.literal(false)]),
    environments: z
      .object({
        beta: envSchema.optional(),
        prod: envSchema.optional(),
        sandbox: z.array(sandboxEnvSchema).optional(),
      })
      .strict(),
    pipeline: z.object({ requireProductionApproval: z.boolean() }).strict(),
  })
  .strict().superRefine((project, ctx) => {
    const keys = (project.environments.sandbox ?? []).map((s) => s.name);
    if (new Set(keys).size !== keys.length) ctx.addIssue({ code: 'custom', message: 'duplicate sandbox name' });
  });
export type ProjectConfig = z.infer<typeof ProjectConfig>;

export const AmiShare = z
  .object({
    name: z.string().min(1),
    description: z.string().min(1).optional(),
    amiIds: z.array(z.string().regex(/^ami-[0-9a-f]+$/)).min(1),
    projects: z.array(z.string().min(1)).min(1),
  })
  .strict();
export type AmiShare = z.infer<typeof AmiShare>;

export const OrganizationConfig = z
  .object({
    // Lowercase slug: stack prefixes and org aliases derive from it. Uppercase
    // or separator-heavy values are rejected at the door, not mid-deploy.
    organizationName: z
      .string()
      .min(2).max(41).regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/, 'organizationName must be a 2-41 character letter-led single-hyphen-separated lowercase slug'),
    homeRegion: regionSchema,
    accountEmail: z.object({ domain: domainSchema, localPartPrefix: z.string().min(1) }).strict(),
    foundation: z
      .object({
        orgInfra: z.object({ accountName: accountNameSchema }).strict(),
        source: z.object({ accountName: accountNameSchema }).strict(),
        dns: z.object({ accountName: accountNameSchema, enabled: z.boolean() }).strict(),
        images: z
          .object({ accountName: accountNameSchema, enabled: z.boolean(), amiShares: z.array(AmiShare).default([]) })
          .strict(),
      })
      .strict(),
    identity: z
      .object({
        enabled: z.boolean(),
        identitySource: z.enum(['identity-center-directory']),
        groups: z.array(z.string().min(1)),
        permissionSets: z.record(z.string(),
          z.object({ sessionHours: z.number().int().min(1).max(12), policies: z.array(z.string().min(1)) }).strict(),
        ),
        delegatedAdminAccount: z.string().min(1),
        externalIdp: z.never().optional(),
      })
      .strict(),
    dns: z
      .object({
        parentDomains: z.array(domainSchema).refine((domains) => new Set(domains).size === domains.length, 'duplicate canonical DNS domain'),
        /** Opt-in bare parent zones in the dns account; default off (project CDK owns DNS). */
        createHostedZone: z.boolean().default(false),
      })
      .strict(),
    security: z
      .object({
        scpGuardrails: z.boolean(),
        requireReviewForSCPChanges: z.boolean(),
        costProfile: z.enum(['minimal']),
        extraScps: z.array(z.enum(['deny-gpu-instances', 'deny-unencrypted-s3-uploads'])).default([]),
      })
      .strict(),
    billing: z
      .object({
        alertEmails: z.array(z.string().email()).min(1),
        monthlyThresholdsUsd: z
          .array(budgetSchema).min(1)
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
    if (cfg.identity.enabled) {
      const requiredGroups = ['OrgAdmins', 'Developers', 'ReleaseApprovers'];
      const requiredSets = ['OrganizationAdmin', 'PlatformOperator', 'CodeCommitDeveloper', 'SandboxDeveloper', 'EnvironmentReadOnly', 'ReleaseApprover'];
      if (cfg.identity.groups.length !== requiredGroups.length || requiredGroups.some((g) => !cfg.identity.groups.includes(g))) ctx.addIssue({ code: 'custom', message: 'enabled identity requires exactly OrgAdmins, Developers and ReleaseApprovers groups' });
      if (Object.keys(cfg.identity.permissionSets).length !== requiredSets.length || requiredSets.some((set) => !cfg.identity.permissionSets[set])) ctx.addIssue({ code: 'custom', message: 'enabled identity requires exactly the six supported permission sets' });
    }
    if (cfg.identity.enabled && cfg.identity.delegatedAdminAccount !== cfg.foundation.orgInfra.accountName) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `delegatedAdminAccount must be the org-infra account ('${cfg.foundation.orgInfra.accountName}'): other delegated admins are unsupported`,
      });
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
      const parsed = accountEmailSchema.safeParse(derived);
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
      }
      if (p.environments.prod?.enabled && !p.pipeline.requireProductionApproval) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `project ${p.key}: prod requires approval contract` });
      }
      if (typeof p.repository === 'string') repos.push(p.repository);
    }
    if (new Set(names).size !== names.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'duplicate account name' });
    }
    if (new Set(emails.map((email) => email.toLowerCase())).size !== emails.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'duplicate email' });
    }
    if (new Set(repos).size !== repos.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'duplicate repository' });
    }
    const shareNames = cfg.foundation.images.amiShares.map((s) => s.name);
    if (new Set(shareNames).size !== shareNames.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'duplicate ami share name' });
    }
    for (const share of cfg.foundation.images.amiShares) {
      if (!cfg.foundation.images.enabled) ctx.addIssue({ code: 'custom', message: 'AMI shares require enabled images' });
      for (const key of share.projects) {
        if (!keys.includes(key)) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: `ami share '${share.name}' references unknown project '${key}'` });
        }
        const recipient = cfg.projects.find((p) => p.key === key);
        if (recipient && ![recipient.environments.beta, recipient.environments.prod, ...(recipient.environments.sandbox ?? [])].some((env) => env?.enabled)) ctx.addIssue({ code: 'custom', message: `ami share '${share.name}' has no enabled recipient account for '${key}'` });
      }
    }
    // Check complete generated names before any topology mutation, not just raw
    // project length; environment and region are part of the identity.
    for (const project of cfg.projects) {
      const envs = [ ...(project.environments.beta ? [{ label: 'Beta', ...project.environments.beta }] : []),
        ...(project.environments.prod ? [{ label: 'Prod', ...project.environments.prod }] : []),
        ...(project.environments.sandbox ?? []).map((s) => ({ label: `Sandbox${s.name}`, ...s })) ];
      const roles = [projectPipelineRoleName(project.key), appGitReadRoleName(project.key),
        ...envs.flatMap((env) => (env.deployRegions?.length ? env.deployRegions : [cfg.homeRegion]).map((region) => projectBuildRoleName(project.key, env.label, region)))];
      if (roles.some((name) => !/^[A-Za-z0-9+=,.@_-]{1,64}$/.test(name)) || !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(projectArtifactBucketName(cfg.organizationName, project.key))) ctx.addIssue({ code: 'custom', message: 'derived IAM/S3 name exceeds its service contract' });
    }
    if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(organizationArtifactBucketName(cfg.organizationName))) ctx.addIssue({ code: 'custom', message: 'derived organization bucket violates S3 naming' });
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
