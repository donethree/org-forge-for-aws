import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeCredentialChain, type CredentialChain } from './credentials.js';
import { cliCredentialEnvironment } from './credential-source-environment.js';

const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/** Temporary configuration references a refreshing helper; no resolved credential is persisted. */
export async function withAwsCliSession<T>(input: CredentialChain, run: (env: NodeJS.ProcessEnv) => Promise<T>): Promise<T> {
  const chain = normalizeCredentialChain(input);
  const dir = mkdtempSync(join(tmpdir(), 'org-forge-cli-'));
  try {
    const descriptor = join(dir, 'chain.json'); const config = join(dir, 'config');
    writeFileSync(descriptor, JSON.stringify({ version: 1, chain }), { mode: 0o600 });
    const command = [process.execPath, '--import', import.meta.resolve('tsx'), fileURLToPath(new URL('../../bin/credential-process.ts', import.meta.url)), '--descriptor', descriptor].map(quote).join(' ');
    writeFileSync(config, `[profile org-forge-session]\ncredential_process = ${command}\n${chain.roles.length ? `region = ${chain.roles.at(-1)!.region}\n` : ''}`, { mode: 0o600 });
    const env = cliCredentialEnvironment(chain, process.env);
    for (const key of ['AWS_DEFAULT_PROFILE',
      'AWS_ROLE_ARN', 'AWS_ROLE_SESSION_NAME', 'AWS_WEB_IDENTITY_TOKEN_FILE']) env[key] = undefined;
    env.AWS_PROFILE = 'org-forge-session'; env.AWS_CONFIG_FILE = config; env.AWS_SHARED_CREDENTIALS_FILE = devNull;
    env.AWS_SDK_LOAD_CONFIG = '1';
    return await run(env);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
