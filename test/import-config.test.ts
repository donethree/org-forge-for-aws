import { expect, test } from 'vitest';
import { parseHelperConfig } from '../bin/support/organization-model.js';
import example from '../config/organization.config.example.js';
import { validateOrganizationConfig } from '../lib/config/schema.js';

const declaration = { key: 'legacy-payments', accountId: '123456789012', ouName: 'Legacy workloads' };

test('the shipped example visibly opts out of importing accounts', () => {
  expect(Object.hasOwn(example, 'importedAccounts')).toBe(true);
  expect(validateOrganizationConfig(example).importedAccounts).toEqual([]);
});

test.each([validateOrganizationConfig, parseHelperConfig])('requires an explicit OU name but permits sharing it (%#)', (parse) => {
  const { ouName: _omitted, ...missing } = declaration;
  expect(() => parse({ ...example, importedAccounts: [missing] })).toThrow(/ouName/);
  const imports = [declaration, { ...declaration, key: 'legacy-reporting', accountId: '234567890123' }];
  expect(parse({ ...example, importedAccounts: imports }).importedAccounts).toEqual(imports);
});

test.each([validateOrganizationConfig, parseHelperConfig])('accepts omission and round-trips a standalone import (%#)', (parse) => {
  const legacy: Record<string, unknown> = { ...example };
  delete legacy.importedAccounts;
  expect(Object.hasOwn(parse(legacy), 'importedAccounts')).toBe(false);
  expect(parse({ ...legacy, importedAccounts: [declaration] }).importedAccounts).toEqual([declaration]);
});

test.each([
  [declaration, { ...declaration, accountId: '111111111111' }],
  [declaration, { ...declaration, key: 'elsewhere' }],
  [{ ...declaration, accountId: '12345678901' }],
  [{ ...declaration, accountId: 123456789012 }],
  [{ ...declaration, ouName: '  ' }],
  [{ ...declaration, ouName: 'Legacy\nPayments' }],
  [{ ...declaration, ouName: 'a'.repeat(129) }],
  [{ ...declaration, roleName: 'OrganizationAccountAccessRole' }],
  [{ ...declaration, key: 'Uppercase' }],
].map((importedAccounts) => ({ importedAccounts })))('rejects invalid imports ($importedAccounts)', ({ importedAccounts }) => {
  expect(() => validateOrganizationConfig({ ...example, importedAccounts })).toThrow();
  expect(() => parseHelperConfig({ ...example, importedAccounts })).toThrow();
});

test('there is no separate import enable switch', () => {
  expect(() => validateOrganizationConfig({ ...example, enableAccountImports: true })).toThrow();
});

test('the entry role is determined by account kind', async () => {
  const { memberEntryRoleName } = await import('../lib/imports/contracts.js');
  expect(memberEntryRoleName('foundation')).toBe('OrganizationAccountAccessRole');
  expect(memberEntryRoleName('project')).toBe('OrganizationAccountAccessRole');
  expect(memberEntryRoleName('imported')).toBe('OrgForgeImportedAccountAccessRole');
});
