export interface PlannedProfile { name: string; values: Record<string, string> }
export type PlannedSession = PlannedProfile;
interface Block { header?: string; lines: string[]; values: Record<string, string>; keyLines: Map<string, number> }
export interface AwsConfigDocument { blocks: Block[]; newline: string; section(name: string): Record<string, string> | undefined }
const authKeys = ['sso_session', 'sso_account_id', 'sso_role_name', 'sso_start_url', 'sso_region', 'role_arn', 'source_profile',
  'credential_process', 'credential_source', 'web_identity_token_file', 'aws_access_key_id', 'aws_secret_access_key', 'aws_session_token'];

export function parseAwsConfig(text: string): AwsConfigDocument {
  const blocks: Block[] = [{ lines: [], values: Object.create(null), keyLines: new Map() }]; const seen = new Set<string>();
  for (const line of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const semantic = line.split(/(^|\s)[;#]/)[0].trim();
    const header = semantic.match(/^\[([^\]]+)\]$/);
    if (header) {
      const parts = /^([\w-]+)\s(["'])?([\w-@+.%:/]+)\2$/.exec(header[1]);
      // Smithy's parser maps both [profile name] and [profile.name] to the
      // same SDK section. Keep raw bytes for writes, but compare SDK identities.
      const dotted = /^(profile|sso-session|services)\.(.+)$/.exec(header[1]);
      const name = parts && ['profile', 'sso-session', 'services'].includes(parts[1]) ? `${parts[1]} ${parts[3]}`
        : dotted ? `${dotted[1]} ${dotted[2]}` : header[1];
      if (name === '__proto__' || name === 'profile __proto__') throw new Error('invalid AWS profile name');
      if (seen.has(name)) throw new Error(`duplicate AWS config section ${name}`);
      seen.add(name); blocks.push({ header: name, lines: [line], values: Object.create(null), keyLines: new Map() }); continue;
    }
    const block = blocks[blocks.length - 1]; block.lines.push(line);
  }
  for (const block of blocks) {
    if (!block.header) continue;
    let subsection: string | undefined;
    for (const [index, line] of block.lines.entries()) {
      const semantic = line.split(/(^|\s)[;#]/)[0].trim(); const equals = semantic.indexOf('=');
      if (equals <= 0) continue;
      const name = semantic.slice(0, equals).trim(); const value = semantic.slice(equals + 1).trim();
      if (!value) { subsection = name; continue; }
      if (subsection && line.trimStart() === line) subsection = undefined;
      const key = subsection ? `${subsection}.${name}` : name;
      if (Object.hasOwn(block.values, key)) throw new Error(`duplicate AWS config key ${block.header}/${key}`);
      block.values[key] = value; block.keyLines.set(key, index);
    }
  }
  return { blocks, newline: text.includes('\r\n') ? '\r\n' : '\n', section: (name) => blocks.find((b) => b.header === name)?.values };
}

export function assertNoCredentialOverrides(text: string, names: string[]): void {
  const doc = parseAwsConfig(text);
  for (const name of names) if (doc.section(name) || doc.section(`profile ${name}`)) throw new Error(`shared credentials conflict with profile ${name}; no credentials were changed`);
}

export function mergeProfiles(text: string, profiles: PlannedProfile[], sessions: PlannedSession[]): string {
  const doc = parseAwsConfig(text); const planned = new Set<string>();
  for (const [kind, values] of [['profile', profiles], ['sso-session', sessions]] as const) for (const profile of values) {
    if (!/^[A-Za-z0-9_.@-]+$/.test(profile.name)) throw new Error('invalid generated profile/session name');
    const header = `${kind} ${profile.name}`;
    if (planned.has(header)) throw new Error(`duplicate planned section ${header}`); planned.add(header);
    for (const [key, value] of Object.entries(profile.values)) if (!/^[a-z_]+$/.test(key) || /[\r\n\0]/.test(value)) throw new Error('invalid profile value');
    let block = doc.blocks.find((b) => b.header === header);
    if (block) {
      for (const [key, old] of Object.entries(block.values)) {
        if ((kind === 'sso-session' || authKeys.includes(key)) && old !== profile.values[key]) throw new Error(`authentication/profile collision in ${header}/${key}; refusing to retarget`);
      }
      const remaining = new Map(Object.entries(profile.values));
      block.lines = block.lines.map((line, index) => {
        const match = line.match(/^([ \t]*)([a-z_]+)(\s*=\s*)(.*?)(\r?\n)?$/);
        if (!match || block!.keyLines.get(match[2]) !== index || !remaining.has(match[2])) return line;
        const value = remaining.get(match[2])!; remaining.delete(match[2]);
        const comment = match[4].search(/(^|\s)[;#]/);
        return block!.values[match[2]] === value ? line : `${match[1]}${match[2]}${match[3]}${value}${comment >= 0 ? match[4].slice(comment) : ''}${match[5] ?? ''}`;
      });
      if (remaining.size && !block.lines.at(-1)?.endsWith('\n')) block.lines.push(doc.newline);
      for (const [key, value] of remaining) block.lines.push(`${key} = ${value}${doc.newline}`);
    } else {
      const last = doc.blocks.at(-1)!;
      if (last.lines.length && !last.lines.at(-1)!.endsWith('\n')) last.lines.push(doc.newline);
      block = { header, values: profile.values, keyLines: new Map(), lines: [`${doc.newline}[${header}]${doc.newline}`,
        ...Object.entries(profile.values).map(([key, value]) => `${key} = ${value}${doc.newline}`)] };
      doc.blocks.push(block);
    }
  }
  return doc.blocks.flatMap((b) => b.lines).join('');
}
