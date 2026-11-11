import { readFileSync } from 'node:fs';
import { createCredentialProvider, normalizeCredentialChain } from '../lib/bootstrap/credentials.js';
import { restoreCredentialSourceEnvironment } from '../lib/bootstrap/credential-source-environment.js';

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 2 || args[0] !== '--descriptor' || !args[1]) throw new Error('usage: credential-process --descriptor <nonsecret-chain.json>');
  const descriptor = JSON.parse(readFileSync(args[1], 'utf8'));
  if (descriptor.version !== 1 || Object.keys(descriptor).sort().join(',') !== 'chain,version') throw new Error('invalid credential-process descriptor');
  const chain = normalizeCredentialChain(descriptor.chain);
  // Restore upstream provider inputs only inside this helper, not the outer CLI.
  restoreCredentialSourceEnvironment(chain, process.env);
  const c = await createCredentialProvider(chain)();
  process.stdout.write(JSON.stringify({ Version: 1, AccessKeyId: c.accessKeyId, SecretAccessKey: c.secretAccessKey,
    ...(c.sessionToken ? { SessionToken: c.sessionToken } : {}), ...(c.expiration ? { Expiration: c.expiration.toISOString() } : {}) }));
}
main().catch((error) => { console.error(error instanceof Error ? error.message : 'credential-process failed'); process.exitCode = 1; });
