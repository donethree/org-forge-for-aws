import { runPortalReleaseCli } from './release-producer.js';

// Same arguments and producer as the original CLI; only this entrypoint returns a digest line.
try {
  const digest = runPortalReleaseCli(process.argv.slice(2));
  process.stdout.write(`${digest.value}\n`);
} catch {
  console.error('Portal release digest producer failed');
  process.exitCode = 1;
}
