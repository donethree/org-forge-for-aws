const EXPIRED_NAMES = new Set(['ExpiredTokenException', 'UnrecognizedClientException', 'InvalidClientTokenId', 'ExpiredToken']);

/** Map credential failures to actionable errors naming the profile; pass everything else through untouched. */
export function toCredentialError(error: unknown, profile: string, action: string): Error {
  if (!(error instanceof Error)) return new Error(`${action} failed: ${String(error)}`);
  const name = (error as { name?: string })?.name ?? '';
  if (EXPIRED_NAMES.has(name) || /expiredtoken|invalidclienttokenid|unrecognizedclient/i.test(error.message)) {
    return new Error(
      `${action} failed: credentials for --profile ${profile} are expired or invalid — refresh them (aws sso login --profile ${profile}) and retry`,
    );
  }
  return error;
}
