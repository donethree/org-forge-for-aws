import { runInitializerCli } from '../lib/project-delivery/initializer-cli.js';

process.exitCode = await runInitializerCli(process.argv.slice(2), process.env);
