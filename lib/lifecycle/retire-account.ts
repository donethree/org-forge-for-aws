export interface RetireOrgs {
  listAccountIds(): Promise<string[]>;
  describeAccount(accountId: string): Promise<{ status: string }>;
  closeAccount(accountId: string): Promise<void>;
}
export interface RetireInput {
  accountId: string;
  confirmation: string;
  protectedAccountIds: string[];
}

/**
 * Explicit account closure. Refusals happen before any AWS call; closing is
 * never triggered by config removal. Closed accounts show CLOSED for up to
 * 90 days (Support-reopenable) before permanent removal.
 */
export async function retireAccount(deps: RetireOrgs, input: RetireInput): Promise<'closed' | 'already-closed'> {
  if (input.confirmation !== input.accountId) {
    throw new Error(`confirmation '${input.confirmation}' does not match --account-id: retype the account ID to confirm closure`);
  }
  if (input.protectedAccountIds.includes(input.accountId)) {
    throw new Error(`account ${input.accountId} is protected: management and foundation accounts cannot be retired`);
  }
  if (!(await deps.listAccountIds()).includes(input.accountId)) {
    throw new Error(`account ${input.accountId} is not a member of the current organization: refusing retirement`);
  }
  const { status } = await deps.describeAccount(input.accountId);
  if (status === 'CLOSED' || status === 'SUSPENDED') return 'already-closed';
  await deps.closeAccount(input.accountId);
  return 'closed';
}
