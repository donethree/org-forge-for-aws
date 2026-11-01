import { fromContainerMetadata, fromIni } from '@aws-sdk/credential-providers';
import { AssumeRoleCommand, STSClient, type AssumeRoleCommandOutput } from '@aws-sdk/client-sts';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { exactRoleAccount } from '../config/iam-role.js';
import { SUPPORTED_REGIONS } from '../config/supported-regions.js';

export interface AwsCredentialIdentity {
  accessKeyId: string; secretAccessKey: string; sessionToken?: string; expiration?: Date;
}
export type AwsCredentialIdentityProvider = () => Promise<AwsCredentialIdentity>;
export interface CredentialChain {
  base: { kind: 'profile'; profile: string; configFile?: string; credentialsFile?: string } | { kind: 'container' };
  roles: { roleArn: string; region: string; sessionName: string }[];
}

const pathSchema = z.string().min(1).refine((s) => !s.includes('\0'), 'invalid credential-source path');
const chainSchema = z.object({
  base: z.discriminatedUnion('kind', [z.object({ kind: z.literal('profile'), profile: z.string().min(1).max(1024),
    configFile: pathSchema.optional(), credentialsFile: pathSchema.optional() }).strict(), z.object({ kind: z.literal('container') }).strict()]),
  roles: z.array(z.object({ roleArn: z.string().refine((arn) => !!exactRoleAccount(arn), 'expected exact IAM role ARN'),
    region: z.string().refine((r) => SUPPORTED_REGIONS.has(r), 'unsupported role region'),
    sessionName: z.string().min(2).max(64).regex(/^[\w+=,.@-]+$/) }).strict()).max(8),
}).strict();

/** Freeze references to the original auth source before temporary CLI selectors are introduced. */
export function normalizeCredentialChain(input: unknown): CredentialChain {
  const chain = chainSchema.parse(input);
  if (chain.base.kind === 'profile') chain.base = { ...chain.base,
    configFile: resolve(chain.base.configFile ?? process.env.AWS_CONFIG_FILE ?? join(homedir(), '.aws/config')),
    credentialsFile: resolve(chain.base.credentialsFile ?? process.env.AWS_SHARED_CREDENTIALS_FILE ?? join(homedir(), '.aws/credentials')) };
  return chain;
}

interface ProviderDeps {
  baseProvider?: AwsCredentialIdentityProvider;
  stsClient?: (options: { region: string; credentials: AwsCredentialIdentityProvider }) => { send(command: AssumeRoleCommand): Promise<AssumeRoleCommandOutput> };
  maxAttempts?: number;
  delayMs?: number;
}
class CredentialSourceError extends Error {}
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

function refreshing(load: AwsCredentialIdentityProvider, source: string): AwsCredentialIdentityProvider {
  let cached: AwsCredentialIdentity | undefined; let pending: Promise<AwsCredentialIdentity> | undefined;
  return () => {
    if (cached && (!cached.expiration || cached.expiration.getTime() > Date.now() + 300_000)) return Promise.resolve(cached);
    if (!pending) pending = load().then((value) => {
      if (!value.accessKeyId || !value.secretAccessKey || value.expiration && (!Number.isFinite(value.expiration.getTime()) || value.expiration.getTime() <= Date.now())) {
        throw new CredentialSourceError(`${source} returned an incomplete or expired session; refresh the upstream authentication and retry`);
      }
      cached = value; return value;
    }).finally(() => { pending = undefined; });
    return pending;
  };
}

/** SDK clients/waiters retain these providers; each role hop renews against its refreshing parent. */
export function createCredentialProvider(input: CredentialChain, deps: ProviderDeps = {}): AwsCredentialIdentityProvider {
  const chain = normalizeCredentialChain(input);
  const source = chain.base.kind === 'profile' ? `profile ${JSON.stringify(chain.base.profile)}` : 'container task-role session';
  const base = deps.baseProvider ?? (chain.base.kind === 'profile'
    ? fromIni({ profile: chain.base.profile, configFilepath: chain.base.configFile, filepath: chain.base.credentialsFile })
    : fromContainerMetadata({ timeout: 1000, maxRetries: 3 }));
  let provider = refreshing(async () => {
    try { return await base(); }
    catch { throw new CredentialSourceError(`cannot refresh credentials from ${source}; renew that upstream authentication session and retry`); }
  }, source);
  const maxAttempts = deps.maxAttempts ?? 30; const delayMs = deps.delayMs ?? 10_000;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 30 || !Number.isFinite(delayMs) || delayMs < 0 || delayMs > 10_000) throw new Error('invalid bounded credential retry settings');
  for (const role of chain.roles) {
    const parent = provider;
    const client = deps.stsClient?.({ region: role.region, credentials: parent }) ?? new STSClient({ region: role.region, credentials: parent });
    provider = refreshing(async () => {
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        await parent(); // Upstream failures name their original source, never an unrelated default profile.
        try {
          const out = await client.send(new AssumeRoleCommand({ RoleArn: role.roleArn, RoleSessionName: role.sessionName, DurationSeconds: 3600 }));
          const c = out.Credentials;
          if (!c?.AccessKeyId || !c.SecretAccessKey || !c.SessionToken || !c.Expiration) throw new CredentialSourceError(`assume-role ${role.roleArn} returned an incomplete session/expiration`);
          return { accessKeyId: c.AccessKeyId, secretAccessKey: c.SecretAccessKey, sessionToken: c.SessionToken, expiration: c.Expiration };
        } catch (error) {
          if (error instanceof CredentialSourceError) throw error;
          const name = error instanceof Error ? error.name : '';
          const propagating = ['NoSuchEntityException', 'AccessDeniedException', 'AccessDenied'].includes(name);
          if (!propagating || attempt === maxAttempts) {
            throw new CredentialSourceError(`cannot assume ${role.roleArn} from ${source}${propagating ? ` after ${maxAttempts} attempts (check IAM propagation/trust)` : '; refresh the upstream session and inspect role permission/trust'}`);
          }
          if (delayMs) await sleep(delayMs);
        }
      }
      throw new CredentialSourceError('bounded assume-role retries exhausted');
    }, `assume-role ${role.roleArn} from ${source}`);
  }
  return provider;
}
