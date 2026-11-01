import { readFileSync } from 'node:fs';
import { createCredentialProvider, normalizeCredentialChain } from '../lib/bootstrap/credentials.js';

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 2 || args[0] !== '--descriptor' || !args[1]) throw new Error('usage: credential-process --descriptor <nonsecret-chain.json>');
  const descriptor = JSON.parse(readFileSync(args[1], 'utf8'));
  if (descriptor.version !== 1 || Object.keys(descriptor).sort().join(',') !== 'chain,version') throw new Error('invalid credential-process descriptor');
  const chain = normalizeCredentialChain(descriptor.chain);
  // Child credential_process/SSO providers must see the original configuration,
  // not the temporary profile that called this helper (which would recurse).
  if (chain.base.kind === 'profile') {
    process.env.AWS_PROFILE = chain.base.profile; process.env.AWS_CONFIG_FILE = chain.base.configFile;
    process.env.AWS_SHARED_CREDENTIALS_FILE = chain.base.credentialsFile;
  } else {
    delete process.env.AWS_PROFILE; delete process.env.AWS_DEFAULT_PROFILE;
  }
  const c = await createCredentialProvider(chain)();
  process.stdout.write(JSON.stringify({ Version: 1, AccessKeyId: c.accessKeyId, SecretAccessKey: c.secretAccessKey,
    ...(c.sessionToken ? { SessionToken: c.sessionToken } : {}), ...(c.expiration ? { Expiration: c.expiration.toISOString() } : {}) }));
}
main().catch((error) => { console.error(error instanceof Error ? error.message : 'credential-process failed'); process.exitCode = 1; });
