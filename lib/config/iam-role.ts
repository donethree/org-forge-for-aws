/** Exact role path/name, relative to IAM's role/ ARN component (no leading /). */
export function isExactRolePath(value: string): boolean {
  if (!value || value.startsWith('arn:') || value.includes('${') || /[*?\s]/.test(value) || value.startsWith('/') || value.endsWith('/')) return false;
  const parts = value.split('/'); const name = parts.pop()!;
  const path = parts.length ? `/${parts.join('/')}/` : '/';
  return /^[A-Za-z0-9+=,.@_-]{1,64}$/.test(name) && path.length <= 512 && parts.every((part) => !!part && /^[\x21-\x7e]+$/.test(part));
}

export function exactRoleAccount(arn: string): string {
  const match = /^arn:aws:iam::(\d{12}):role\/(.+)$/.exec(arn);
  if (!match || !isExactRolePath(match[2])) throw new Error('expected an exact commercial IAM role ARN, not an account, wildcard or STS session');
  return match[1];
}
