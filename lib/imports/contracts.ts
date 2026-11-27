import { z } from 'zod';

export const IMPORT_INSTALLATION_TAG = 'org-forge:import-installation';
export const IMPORT_STACK_SET = 'OrgForgeImportedAccountAccess';
export const IMPORT_CONTROL_STACK = 'OrgForgeImportControlStack';
export const IMPORT_DEPLOYMENT_ROLE = 'OrgForgeImportDeploymentRole';
export const IMPORT_BUILD_ROLE = 'OrgForgeImportBuildRole';

export const importKeySchema = z.string().max(40).regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/);
export const importAccountIdSchema = z.string().regex(/^\d{12}$/);
export const importOuNameSchema = z.string().max(128).refine((s) => s.trim().length > 0 && !/\p{Cc}/u.test(s), 'expected a nonblank OU name without control characters');
const declaration = z.strictObject({ key: importKeySchema, accountId: importAccountIdSchema, ouName: importOuNameSchema.optional() });
export type ImportedAccountDeclaration = z.infer<typeof declaration>;

export const importedAccountsSchema = z.array(declaration).superRefine((accounts, ctx) => {
  for (const field of ['key', 'accountId'] as const) {
    const seen = new Set<string>();
    accounts.forEach((account, index) => {
      if (seen.has(account[field])) ctx.addIssue({ code: 'custom', path: [index, field], message: `duplicate import ${field}` });
      seen.add(account[field]);
    });
  }
});

export interface ImportBinding {
  installationId: string;
  managementAccountId: string;
  organizationId: string;
  homeRegion: string;
  orgInfraAccountId: string;
}

export function importAccountKey(key: string): string { return `imported/${key}`; }

export function memberEntryRoleName(kind: 'foundation' | 'project' | 'imported'): string {
  return kind === 'imported' ? 'OrgForgeImportedAccountAccessRole' : 'OrganizationAccountAccessRole';
}
