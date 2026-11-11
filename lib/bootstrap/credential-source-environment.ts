import type { CredentialChain } from './credentials.js';

const sourceKeys = ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_SECURITY_TOKEN'] as const;
const bridge = (key: string) => `ORG_FORGE_SOURCE_${key}`;

/** Child-only upstream source; standard names stay unset for the outer CLI. */
export function cliCredentialEnvironment(chain: CredentialChain, original: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...original };
  for (const key of sourceKeys) {
    // Never accept preexisting bridge values or ambient profile credentials for
    // a container chain. No resolved/member credentials are written to disk.
    env[bridge(key)] = chain.base.kind === 'profile' ? original[key] : undefined;
    env[key] = undefined;
  }
  return env;
}

/** Only the credential_process child restores the original provider inputs. */
export function restoreCredentialSourceEnvironment(chain: CredentialChain, env: NodeJS.ProcessEnv): void {
  for (const key of sourceKeys) {
    const value = env[bridge(key)];
    delete env[bridge(key)];
    if (chain.base.kind === 'profile' && value !== undefined) env[key] = value;
    else delete env[key];
  }
  delete env.AWS_DEFAULT_PROFILE;
  if (chain.base.kind === 'profile') {
    env.AWS_PROFILE = chain.base.profile;
    if (chain.base.configFile) env.AWS_CONFIG_FILE = chain.base.configFile; else delete env.AWS_CONFIG_FILE;
    if (chain.base.credentialsFile) env.AWS_SHARED_CREDENTIALS_FILE = chain.base.credentialsFile; else delete env.AWS_SHARED_CREDENTIALS_FILE;
  } else delete env.AWS_PROFILE;
}
