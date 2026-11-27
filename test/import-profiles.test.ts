import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { parsePipelineArgs, parseProfileArgs } from '../bin/support/arguments.js';
import { parseAwsConfig } from '../bin/support/aws-config.js';
import { readReadyImport } from '../bin/support/import-profile-discovery.js';
import { setupProfiles, type ProfileSetupDeps } from '../bin/support/profile-setup.js';
import { renderImportOuTemplate, type ImportReceipt } from '../lib/imports/inventory.js';
import { nativeContext } from './fixtures/native-context.js';

const key = 'legacy-payments', accountId = '123456789012', role = 'OrgForgeImportedAccountAccessRole', ouId = 'ou-abcd-12345678';
const initial = `[profile management]
sso_session = management-sso
sso_account_id = 111111111111
sso_role_name = BootstrapAdministrator
region = us-west-2
[profile management-debug]
sso_session = separate-debug
sso_account_id = 111111111111
sso_role_name = OrgForgeDiagnostics
region = us-west-2
[sso-session management-sso]
sso_start_url = https://example.awsapps.com/start
sso_region = us-east-1
sso_registration_scopes = sso:account:access
[sso-session separate-debug]
sso_start_url = https://example.awsapps.com/start
sso_region = us-east-1
sso_registration_scopes = sso:account:access
`;

function native() {
  const f = nativeContext(true, false);
  f.config.identity.permissions.diagnostics.enabled = true;
  f.config.importedAccounts = [{ key, accountId }];
  const inventory = f.context.inventory;
  inventory.stacks.OrgForgeBootstrapStack.outputs.RootId = 'r-abcd';
  const target = { accountId, ouId, stackSetId: 'OrgForgeImportedAccountAccess:uuid', region: 'us-west-2' };
  const receipt: ImportReceipt = { phase: 'ready', version: 1, kind: 'imported', key, accountId, ouId, ouName: 'Legacy Payments',
    installationId: inventory.manifest.installation.installationId, attempt: { target, operationId: 'first' },
    instance: { target, stackId: `arn:aws:cloudformation:us-west-2:${accountId}:stack/StackSet-OrgForgeImportedAccountAccess-123/abc`, roleArn: `arn:aws:iam::${accountId}:role/${role}`, roleId: 'AROAABCDEFGHIJKLMNOPQ' },
    baselineStackId: `arn:aws:cloudformation:us-west-2:${accountId}:stack/OrgForgeImportMember-${key}/abc` };
  const clients = {
    readStack: async (name: string) => ({ stackName: name, stackId: `arn:aws:cloudformation:us-west-2:111111111111:stack/${name}/abc`,
      status: 'CREATE_COMPLETE', template: renderImportOuTemplate('r-abcd', receipt), outputs: { ImportOuId: ouId }, physicalIds: { ImportedOu: ouId },
      tags: { 'org-forge:import-installation': receipt.installationId } }),
    readAccount: async () => ({ Id: accountId, JoinedMethod: 'INVITED', State: 'ACTIVE' }),
    readParent: async () => ouId,
  };
  return { inventory, receipt, config: f.config, clients };
}

test.each(['--import', '--import-debug'])('%s installs only its own exact caller profile and login', async (flag) => {
  const debug = flag.endsWith('debug');
  const { inventory, clients, config } = native();
  const dir = mkdtempSync(join(tmpdir(), 'org-forge-import-profile-'));
  try {
    const configFile = join(dir, 'config'), credentialsFile = join(dir, 'credentials');
    writeFileSync(configFile, initial); writeFileSync(credentialsFile, '');
    const readRole = vi.fn(async (id: string, name: string) => ({ name, arn: `arn:aws:iam::${id}:role/${name}`, roleId: 'AROAABCDEFGHIJKLMNOPQ' }));
    const expectedAuth = debug ? 'management-debug' : 'management';
    const expectedName = `import-${key}-${debug ? 'debug' : 'admin'}`;
    const sso = vi.fn(async () => {});
    const deps: ProfileSetupDeps = { files: { configFile, credentialsFile }, config, confirm: async () => true, sso, write: () => {},
      inventory: async (profile) => { expect(profile).toBe(expectedAuth); return inventory; },
      verify: async (profile, _files, expected) => {
        if (profile === expectedName) expect(expected).toMatchObject({ accountId, role: debug ? 'sso:OrgForgeDiagnostics' : role,
          ...(debug ? {} : { roleId: 'AROAABCDEFGHIJKLMNOPQ' }) });
        else expect(profile).toBe(expectedAuth);
      }, readRole, readStack: async () => { throw new Error('legacy stack discovery is not needed'); },
      readImport: (requested) => readReadyImport({ key: requested, config, inventory, clients }),
    };
    expect((await setupProfiles(parseProfileArgs(['setup', flag, key, '--yes']), deps)).profiles).toEqual([expectedName]);
    const text = readFileSync(configFile, 'utf8');
    expect(text.startsWith(initial)).toBe(true);
    expect(parseAwsConfig(text).section(`profile ${expectedName}`)).toMatchObject(debug ? {
      sso_session: 'separate-debug', sso_account_id: accountId, sso_role_name: 'OrgForgeDiagnostics',
    } : { source_profile: 'management', role_arn: `arn:aws:iam::${accountId}:role/${role}` });
    expect(sso).toHaveBeenCalledOnce();
    expect(sso.mock.calls[0]).toContainEqual(expect.arrayContaining(['--profile', expectedAuth]));
    if (debug) expect(readRole).not.toHaveBeenCalled();
    else expect(readRole).toHaveBeenCalledWith(accountId, role);
    if (!debug) {
      readRole.mockResolvedValueOnce({ name: role, arn: `arn:aws:iam::${accountId}:role/${role}`, roleId: 'AROABBBBBBBBBBBBBBBBB' });
      await expect(setupProfiles(parseProfileArgs(['setup', flag, key, '--yes']), deps)).rejects.toThrow(/role ID/);
      expect(readFileSync(configFile, 'utf8')).toBe(text);
    }
    const conflict = `${initial}\n[profile ${expectedName}]\nregion = us-east-1\n`;
    writeFileSync(configFile, conflict);
    await expect(setupProfiles(parseProfileArgs(['setup', flag, key, '--yes']), deps)).rejects.toThrow(/collision/);
    expect(readFileSync(configFile, 'utf8')).toBe(conflict);
  } finally { rmSync(dir, { force: true, recursive: true }); }
});

test('removed, not-ready and misplaced imports cannot install profiles', async () => {
  const { inventory, config, receipt, clients } = native();
  await expect(readReadyImport({ key, inventory, config, clients: { ...clients, readParent: async () => 'r-abcd' } })).rejects.toThrow();
  receipt.phase = 'placed';
  await expect(readReadyImport({ key, inventory, config, clients })).rejects.toThrow();
  config.importedAccounts = [];
  const readStack = vi.fn(clients.readStack);
  await expect(readReadyImport({ key, inventory, config, clients: { ...clients, readStack } })).rejects.toThrow();
  expect(readStack).not.toHaveBeenCalled();
});

test('profile selectors are exclusive and imports do not extend the pipeline CLI', () => {
  expect(parseProfileArgs(['setup', '--import-debug', key])).toMatchObject({ scope: { imported: key }, access: 'debug' });
  for (const extra of [['--import-debug', key], ['--project', key], ['--org']])
    expect(() => parseProfileArgs(['setup', '--import', key, ...extra])).toThrow();
  expect(() => parsePipelineArgs(['status', '--import', key])).toThrow();
});
