import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { aliasPattern, isProductionEnv, isProjectKey } from '../../lib/project-access/model.cjs';
import { SUPPORTED_REGIONS } from '../../lib/config/supported-regions.js';
import type { ProfileArgs } from './arguments.js';
import { assertNoCredentialOverrides, mergeProfiles, parseAwsConfig, type AwsConfigDocument, type PlannedProfile, type PlannedSession } from './aws-config.js';
import { readConfigFile, withConfigTransaction, type AwsFiles } from './config-files.js';
import { assertCallerIdentity } from './native-discovery.js';
import type { SetupReport } from './profile-setup.js';

export const TOKEN_PROFILE = 'orgforge-sso-verification';

export interface ProjectProfileCandidate { name: string; role: string; accountId: string; region: string }
interface Page { items: string[]; next?: string }
export interface ProjectPortal {
  accounts(next?: string): Promise<Page>;
  roles(accountId: string, next?: string): Promise<Page>;
  caller(profile: ProjectProfileCandidate): Promise<{ Account?: string; Arn?: string }>;
}
export interface DirectProjectProfileDeps {
  files: AwsFiles;
  write(message: string): void;
  confirm(message: string): Promise<boolean>;
  login(args: string[], candidate: string): Promise<void>;
  portal(candidate: string, region: string): Promise<ProjectPortal>;
}

function projectProfilePlan(args: ProfileArgs, project: string, config: () => AwsConfigDocument) {
  const { alias = project, sourceAccount, envAccounts, ssoSession, ssoStartUrl, ssoRegion } = args.projectOptions ?? { envAccounts: [] };
  const debug = args.access === 'debug';
  if (!aliasPattern.test(alias)) throw new Error(`project access alias must match ${aliasPattern}; supply --alias if it differs from the project key`);
  if (debug && sourceAccount) throw new Error('--source-account is not valid with --project-debug');
  if (!sourceAccount && !envAccounts.length) throw new Error(debug ? '--project-debug requires --env-account' : 'specify --source-account or --env-account');
  if (sourceAccount && !/^\d{12}$/.test(sourceAccount)) throw new Error('--source-account must be 12 digits');
  let startUrl = ssoStartUrl;
  let region = ssoRegion;
  if (ssoSession) {
    if (startUrl || region) throw new Error('choose --sso-session or --sso-start-url with --sso-region');
    if (!/^[A-Za-z0-9_.@-]+$/.test(ssoSession)) throw new Error('invalid --sso-session name');
    const selected = config().section(`sso-session ${ssoSession}`);
    if (!selected) throw new Error(`SSO session not found; check --sso-session ${ssoSession} in the selected AWS config`);
    startUrl = selected.sso_start_url;
    region = selected.sso_region;
  } else if (!startUrl || !region) throw new Error('specify --sso-session or both --sso-start-url and --sso-region');
  // The browser portal can include a root fragment; use the same login/cache identity with or without it.
  const portalUrl = startUrl?.match(/^(https:\/\/[a-z0-9][a-z0-9-]{0,62}\.awsapps\.com\/start)\/?(?:#\/)?$/)?.[1];
  if (!portalUrl) throw new Error('expected an AWS access portal start URL');
  if (!region || !SUPPORTED_REGIONS.has(region)) throw new Error('expected a supported SSO Region');
  const candidates: ProjectProfileCandidate[] = [];
  const accounts = new Set<string>();
  const keys = new Set<string>();
  if (sourceAccount) accounts.add(sourceAccount);
  if (sourceAccount) for (const suffix of ['git', 'merge']) candidates.push({
    name: `of-${alias}-${suffix}`, role: `orgforge-${alias}-${suffix}`, accountId: sourceAccount, region,
  });
  for (const entry of envAccounts) {
    const match = /^([^=]+)=(\d{12})(?:@([a-z0-9-]+))?$/.exec(entry);
    if (!match || !isProjectKey(match[1])) throw new Error('--env-account requires <environment>=<12-digit account ID>[@<region>]');
    const [, key, accountId, envRegion = region] = match;
    if (!SUPPORTED_REGIONS.has(envRegion)) throw new Error('unsupported --env-account Region');
    if (keys.has(key)) throw new Error('duplicate environment key in --env-account');
    if (accounts.has(accountId)) throw new Error('duplicate account ID in project setup');
    keys.add(key); accounts.add(accountId);
    candidates.push({ name: `of-${alias}-${key}-${debug ? 'debug' : 'admin'}`,
      role: `OrgForge${isProductionEnv(key) ? 'Prod' : 'NonProd'}${debug ? 'Debug' : 'Admin'}`, accountId, region: envRegion });
  }
  return { candidates, startUrl: portalUrl, region };
}

function asProfile(candidate: ProjectProfileCandidate, session: string): PlannedProfile {
  return { name: candidate.name, values: { sso_session: session, sso_account_id: candidate.accountId,
    sso_role_name: candidate.role, region: candidate.region, output: 'json' } };
}

function ownSessionConsumer(name: string | undefined, values: Record<string, string>): boolean {
  const match = /^profile of-([a-z][a-z0-9]{0,16})-(.+)$/.exec(name ?? '');
  if (!match || !/^\d{12}$/.test(values.sso_account_id ?? '') || !values.region || values.output !== 'json' || Object.keys(values).length !== 5) return false;
  const [, alias, suffix] = match;
  if (!aliasPattern.test(alias)) return false;
  if (suffix === 'git' || suffix === 'merge') return values.sso_role_name === `orgforge-${alias}-${suffix}`;
  const env = /^(.+)-(admin|debug)$/.exec(suffix);
  return !!env && isProjectKey(env[1]) && values.sso_role_name === `OrgForge${isProductionEnv(env[1]) ? 'Prod' : 'NonProd'}${env[2] === 'admin' ? 'Admin' : 'Debug'}`;
}

async function readPages(read: (next?: string) => Promise<Page>, valid: (value: string) => boolean) {
  const values = new Set<string>(); const tokens = new Set<string>(); let token: string | undefined;
  do {
    const page = await read(token);
    if (!Array.isArray(page.items) || page.items.some((item) => typeof item !== 'string' || !valid(item))) throw new Error('malformed SSO portal page');
    for (const value of page.items) values.add(value);
    token = page.next;
    if (token !== undefined) {
      if (!token || typeof token !== 'string' || tokens.has(token)) throw new Error('invalid SSO portal pagination');
      tokens.add(token);
    }
  } while (token !== undefined);
  return values;
}

export async function setupDirectProjectProfiles(args: ProfileArgs, deps: DirectProjectProfileDeps): Promise<SetupReport> {
  const project = args.scope.project;
  if (!isProjectKey(project)) throw new Error('project profile setup requires a valid project key');
  const report = (changed: boolean, profiles: string[]): SetupReport => ({ changed, profiles, dryRun: args.dryRun });
  if (args.dryRun) {
    const { candidates } = projectProfilePlan(args, project, () => parseAwsConfig(readConfigFile(deps.files.configFile)));
    for (const candidate of candidates) deps.write(`${candidate.name}: ${candidate.accountId} / ${candidate.role} / ${candidate.region}`);
    deps.write('Dry run: candidates only; assignments not verified and no files changed.');
    return report(false, candidates.map((candidate) => candidate.name));
  }
  const same = (lhs: Record<string, string>, rhs: Record<string, string>) => isDeepStrictEqual(Object.entries(lhs).sort(), Object.entries(rhs).sort());
  return withConfigTransaction(deps.files, async (tx) => {
    const doc = parseAwsConfig(tx.original);
    const { candidates, startUrl, region } = projectProfilePlan(args, project, () => doc);
    // AWS caches by SSO session name across all configs in the user's home.
    const sessionHash = createHash('sha256').update(JSON.stringify([resolve(deps.files.configFile), region, startUrl])).digest('hex').slice(0, 16);
    const session: PlannedSession = { name: `orgforge-project-sso-${sessionHash}`, values: { sso_start_url: startUrl, sso_region: region, sso_registration_scopes: 'sso:account:access' } };
    const existingSession = doc.section(`sso-session ${session.name}`);
    if (existingSession && !same(existingSession, session.values)) throw new Error(`SSO session collision for ${session.name}; refusing to retarget`);
    if (doc.blocks.some((block) => block.values.sso_session === session.name && !ownSessionConsumer(block.header, block.values))) {
      throw new Error(`an unrelated profile uses ${session.name}; refusing to replace its SSO login`);
    }
    const allProfiles = candidates.map((candidate) => asProfile(candidate, session.name));
    const sessionProfiles = new Set([...allProfiles.map((p) => p.name), ...doc.blocks.flatMap((block) =>
      block.values.sso_session === session.name && block.header?.startsWith('profile ') ? [block.header.slice(8)] : [])]);
    const assertNoChains = (sections: typeof doc.blocks) => {
      if (sections.some((block) => sessionProfiles.has(block.values.source_profile))) {
        throw new Error('an unrelated role chain uses a project SSO profile; refusing to change its login');
      }
    };
    assertNoChains(doc.blocks);
    for (const { name, values } of allProfiles) {
      const existing = doc.section(`profile ${name}`);
      if (doc.section(name)) throw new Error(`ambiguous profile collision for ${name}`);
      if (existing && !same(existing, values)) throw new Error(`profile collision for ${name}; refusing to modify it`);
    }
    const checkCredentials = () => {
      if (!deps.files.credentialsFile) return;
      const credentials = readConfigFile(deps.files.credentialsFile);
      assertNoChains(parseAwsConfig(credentials).blocks);
      assertNoCredentialOverrides(credentials, [...sessionProfiles]);
    };
    checkCredentials();
    // Stage only our own settings; neither the AWS CLI nor the SDK gets the user's other profiles.
    const candidateFile = tx.candidate(mergeProfiles('', [{ name: TOKEN_PROFILE, values: { sso_session: session.name } }, ...allProfiles], [session]));
    deps.write('Open the printed device-code URL in a private browser window and sign in as your own project user. No global logout is performed.');
    if (!await deps.confirm(`Sign in to ${startUrl} using your intended project identity?`)) throw new Error('project SSO confirmation cancelled');
    const verified: ProjectProfileCandidate[] = [];
    try {
      await deps.login(['sso', 'login', '--sso-session', session.name, '--region', region, '--use-device-code', '--no-browser'], candidateFile);
      const portal = await deps.portal(candidateFile, region);
      const accounts = await readPages((next) => portal.accounts(next), (id) => /^\d{12}$/.test(id));
      const roles = new Map<string, Set<string>>();
      for (const candidate of candidates) {
        if (!accounts.has(candidate.accountId)) continue;
        if (!roles.has(candidate.accountId)) roles.set(candidate.accountId,
          await readPages((next) => portal.roles(candidate.accountId, next), (name) => /^[A-Za-z0-9_+=,.@-]{1,64}$/.test(name)));
      }
      for (const candidate of candidates) if (roles.get(candidate.accountId)?.has(candidate.role)) {
        assertCallerIdentity(await portal.caller(candidate), { accountId: candidate.accountId, role: `sso:${candidate.role}` });
        verified.push(candidate);
      }
    } catch {
      throw new Error('project SSO login or verification failed; no AWS config changes installed. Check the signed-in project user, role provisioning and AWS connectivity.');
    }
    if (!verified.length) {
      deps.write('The signed-in user is not assigned any requested project roles; no profiles installed.');
      return report(false, []);
    }
    for (const candidate of candidates) if (!verified.includes(candidate)) deps.write(`${candidate.name}: not assigned to the signed-in user`);
    for (const candidate of verified) deps.write(`${candidate.name}: verified ${candidate.accountId}/${candidate.role}`);
    const merged = mergeProfiles(tx.original, verified.map((candidate) => asProfile(candidate, session.name)), [session]);
    const changed = merged !== tx.original;
    if (changed) {
      if (!args.yes && !await deps.confirm('Install these verified project profiles?')) throw new Error('project profile setup cancelled');
      checkCredentials();
      tx.commit(merged);
    }
    return report(changed, verified.map((candidate) => candidate.name));
  });
}
