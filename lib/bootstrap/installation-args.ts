export function parseInstallationArgs(raw: string[], command: 'bootstrap' | 'preflight'): {
  profile: string; createOrganization: boolean; bootstrap: boolean; help: boolean;
} {
  const args = raw[0] === '--' ? raw.slice(1) : raw;
  const result = { profile: 'management', createOrganization: false, bootstrap: false, help: false };
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (seen.has(flag)) throw new Error(`duplicate argument ${flag}`); seen.add(flag);
    if (flag === '--help' || flag === '-h') result.help = true;
    else if (flag === '--profile') {
      const value = args[++i];
      if (!value || value.startsWith('-') || /[\r\n\0]/.test(value)) throw new Error('--profile requires an explicit profile name');
      result.profile = value;
    } else if (flag === '--create-organization' && command === 'bootstrap') result.createOrganization = true;
    else if (flag === '--bootstrap' && command === 'preflight') result.bootstrap = true;
    else throw new Error(`unsupported ${command} argument ${JSON.stringify(flag)}`);
  }
  return result;
}
