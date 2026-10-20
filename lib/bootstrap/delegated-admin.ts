export interface DelegatedAdminOrgs {
  listDelegatedAdministrators(): Promise<string[]>;
  enableAWSServiceAccess(): Promise<void>;
  registerDelegatedAdministrator(accountId: string): Promise<void>;
}

export type DelegatedAdminState = 'already-registered' | 'registered';

/**
 * Idempotent Identity Center delegation (management creds required):
 * org-infra must be registered for sso.amazonaws.com delegated administration
 * before its builds can manage permission sets, groups, or assignments.
 * A delegation registered elsewhere is refused — silent redirects hide drift.
 */
export async function ensureDelegatedAdmin(
  orgs: DelegatedAdminOrgs,
  input: { orgInfraAccountId: string },
): Promise<DelegatedAdminState> {
  let registered: string[];
  try {
    registered = await orgs.listDelegatedAdministrators();
  } catch (error) {
    throw new Error(`ListDelegatedAdministrators failed: ${error instanceof Error ? error.message : error}`);
  }
  const foreign = registered.filter((id) => id && id !== input.orgInfraAccountId);
  if (foreign.length > 0) {
    throw new Error(
      `sso.amazonaws.com delegated administration is registered to ${foreign.join(', ')}: refusing to redirect silently — deregister it manually first, then re-run bootstrap`,
    );
  }
  if (registered.includes(input.orgInfraAccountId)) return 'already-registered';
  try {
    await orgs.enableAWSServiceAccess();
  } catch (error) {
    throw new Error(`EnableAWSServiceAccess failed: ${error instanceof Error ? error.message : error}`);
  }
  try {
    await orgs.registerDelegatedAdministrator(input.orgInfraAccountId);
  } catch (error) {
    if (error instanceof Error && error.name === 'AccountAlreadyRegisteredException') {
      const current = await orgs.listDelegatedAdministrators();
      if (current.length > 0 && current.every((id) => id === input.orgInfraAccountId)) return 'already-registered';
      throw new Error(`RegisterDelegatedAdministrator race discovered unexpected SSO delegates: ${current.join(', ') || 'none'}`, { cause: error });
    }
    throw new Error(`RegisterDelegatedAdministrator failed: ${error instanceof Error ? error.message : error}`);
  }
  return 'registered';
}
