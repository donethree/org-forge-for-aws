export type Scope = { org: true; project?: never } | { project: string; org?: never };
export type ProfileScope = (Scope & { imported?: never }) | { imported: string; org?: never; project?: never };
export type ProfileAccess = 'admin' | 'debug' | 'all';
export interface ProfileArgs { command: 'setup'; scope: ProfileScope; access: ProfileAccess; dryRun: boolean; yes: boolean; help: boolean; binding?: string }
export interface PipelineArgs { command: 'status' | 'logs'; scope: Scope; pipeline?: string; execution?: string; action?: string; limit: number; help: boolean }
const slug = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

function parse(raw: string[], family: 'profiles' | 'pipeline'): Record<string, string | boolean> {
  const args = raw[0] === '--' ? raw.slice(1) : [...raw];
  if (args.includes('--help') || args.includes('-h')) return { help: true };
  const command = args.shift();
  if (family === 'profiles' ? command !== 'setup' : !['status', 'logs'].includes(command ?? '')) throw new Error(`expected ${family === 'profiles' ? 'setup' : 'status or logs'}`);
  const result: Record<string, string | boolean> = { command: command! };
  const boolean = family === 'profiles' ? ['--org', '--org-debug', '--dry-run', '--yes'] : ['--org'];
  const valued = family === 'profiles' ? ['--project', '--project-debug', '--import', '--import-debug', '--binding'] : ['--project', '--pipeline', '--execution', ...(command === 'logs' ? ['--limit', '--action'] : [])];
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]; const key = flag.replace(/^--/, '');
    if (key in result) throw new Error(`duplicate argument ${flag}`);
    if (boolean.includes(flag)) result[key] = true;
    else if (valued.includes(flag)) {
      const value = args[++i];
      if (!value || value.startsWith('-') || /[\x00-\x1f\x7f]/.test(value)) throw new Error(`${flag} requires a value`);
      result[key] = value;
    } else throw new Error(`unsupported argument ${flag}`);
  }
  if ([result.org, result['org-debug'], result.project, result['project-debug'], result.import, result['import-debug']].filter(Boolean).length !== 1) throw new Error(`choose exactly one of --org${family === 'profiles' ? ', --org-debug, --project <key>, --project-debug <key>, --import <key> and --import-debug <key>' : ' and --project <key>'}`);
  const project = result.project ?? result['project-debug'];
  if (project && (!slug.test(String(project)) || String(project).length > 40)) throw new Error('invalid project key');
  const imported = result.import ?? result['import-debug'];
  if (imported && (!slug.test(String(imported)) || String(imported).length > 40)) throw new Error('invalid import key');
  return result;
}
export function parseProfileArgs(raw: string[]): ProfileArgs {
  const p = parse(raw, 'profiles');
  const imported = p.import ?? p['import-debug'];
  if (p.binding && !(p.project || p['project-debug'])) throw new Error('--binding is only valid with project setup');
  return { command: 'setup', scope: p.org || p['org-debug'] ? { org: true } : imported ? { imported: String(imported) } : { project: String(p.project ?? p['project-debug'] ?? '') },
    access: p['org-debug'] || p['project-debug'] || p['import-debug'] ? 'debug' : 'admin', dryRun: Boolean(p['dry-run']), yes: Boolean(p.yes), help: Boolean(p.help), ...(p.binding ? { binding: String(p.binding) } : {}) };
}
export function parsePipelineArgs(raw: string[]): PipelineArgs {
  const p = parse(raw, 'pipeline');
  if (!p.help && (p.project ? !p.pipeline : Boolean(p.pipeline))) throw new Error('--pipeline is required only with --project');
  if (p.pipeline && !/^[A-Za-z0-9.@_-]{1,100}$/.test(String(p.pipeline))) throw new Error('invalid pipeline name');
  if (p.execution && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(String(p.execution))) throw new Error('invalid execution ID');
  const limit = Number(p.limit ?? 200);
  if (!Number.isInteger(limit) || limit < 1 || limit > 20_000) throw new Error('--limit must be an integer from 1 to 20000');
  return { command: p.command === 'logs' ? 'logs' : 'status', scope: p.org ? { org: true } : { project: String(p.project ?? '') },
    pipeline: p.pipeline as string | undefined, execution: p.execution as string | undefined, action: p.action as string | undefined, limit, help: Boolean(p.help) };
}
