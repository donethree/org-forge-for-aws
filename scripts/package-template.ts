import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { packageTemplate } from '../lib/packaging/template-files.js';
export { packageTemplate } from '../lib/packaging/template-files.js';

if (import.meta.url === pathToFileURL(resolve(process.argv[1] ?? '')).href) {
  const args = process.argv.slice(2).filter((arg) => arg !== '--');
  const usage = 'usage: pnpm org-forge:package -- --output <new-path.zip> (requires Git and zip)';
  if (args.includes('--help') || args.includes('-h')) console.log(usage);
  else if (args.length !== 2 || args[0] !== '--output' || !args[1]) { console.error(usage); process.exitCode = 2; }
  else packageTemplate({ repository: process.cwd(), revision: 'HEAD', output: args[1] })
    .then((result) => console.log(`Sanitized template archive: ${result.path} (${result.files.length} files; not a secrets/security certification)`))
    .catch((error) => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
}
