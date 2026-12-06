export function identityCenterInstanceId(instanceArn: string): string | undefined {
  return /^arn:aws:sso:::instance\/((?:sso)?ins-[A-Za-z0-9]{16})$/.exec(instanceArn)?.[1];
}

export function isInstancePermissionSetArn(arn: unknown, instanceId: string): arn is string {
  const prefix = `arn:aws:sso:::permissionSet/${instanceId}/`;
  return typeof arn === 'string' && arn.startsWith(prefix) && /^ps-[A-Za-z0-9./-]{16}$/.test(arn.slice(prefix.length));
}
