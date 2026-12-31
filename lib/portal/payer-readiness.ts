import { GetFunctionConfigurationCommand, type LambdaClient } from '@aws-sdk/client-lambda';
import { z } from 'zod';

type Sender = Pick<LambdaClient, 'send'>;
const functionName = 'OrgForgePortalPayerReader';
const billingRoleName = 'OrgForgePortalBillingMetricsReader';
const billingVariable = 'PORTAL_BILLING_METRICS_ROLE_ARN';
const approval = z.strictObject({
  homeRegion: z.string().max(32).regex(/^[a-z]{2}(?:-[a-z0-9]+)+-[0-9]+$/),
  orgInfraAccountId: z.string().regex(/^\d{12}$/),
  managementAccountId: z.string().regex(/^\d{12}$/),
  versionArn: z.string().max(256),
  executionRoleArn: z.string().regex(/^arn:aws:iam::\d{12}:role\/[A-Za-z0-9_+=,.@-]{1,64}$/),
  billingRoleArn: z.string().max(128),
  codeSha256: z.string().regex(/^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/), // 32 bytes, canonical base64
  sender: z.custom<Sender>(),
});

/** The trusted host pins the exact output from the owned, settled payer-closed
 * regional stack, its execution role output, the owned management billing role
 * output, and the digest of the approved retained Python ZIP. It must also pin
 * this sender's effective principal, home Region and native Lambda endpoint
 * with maxAttempts: 1.
 * Use a private SDK transport preserving command middleware/options and not
 * logging payloads or errors outside the SDK stack. These pins are prerequisites,
 * not evidence created by this reader. */
export type PortalPayerReadinessAuthorization = Readonly<z.infer<typeof approval>>;

function qualifiedRead(baseArn: string, version: string) {
  const command = new GetFunctionConfigurationCommand({ FunctionName: baseArn, Qualifier: version });
  command.middlewareStack.add((next, context) => { context.logger = undefined; return next; },
    { step: 'initialize', name: 'loggerMiddleware', override: true });
  // The pinned SDK can re-enter the deserialize step below retry middleware.
  // Never let that result in another native request for this readback.
  let dispatched = false;
  command.middlewareStack.add(next => async args => {
    if (dispatched) throw new Error('portal payer readback already dispatched');
    dispatched = true;
    return next(args);
  }, { step: 'deserialize', priority: 'low', name: 'portalPayerReadbackSingleDispatch' });
  return command;
}

const noReason = (value: unknown) => value === undefined || value === '';

/** Read config once, never invoke or infer stack ownership, IAM access or activation. */
export async function readPortalPayerVersionReadiness(
  versionArn: unknown, sender: Sender, authorized: unknown,
): Promise<string> {
  try {
    const a = approval.parse(authorized);
    const baseArn = `arn:aws:lambda:${a.homeRegion}:${a.orgInfraAccountId}:function:${functionName}`;
    const prefix = `${baseArn}:`;
    const version = a.versionArn.slice(prefix.length);
    if (versionArn !== a.versionArn || !a.versionArn.startsWith(prefix) || !/^[1-9][0-9]{0,127}$/.test(version) ||
        sender !== a.sender || typeof sender.send !== 'function' || a.orgInfraAccountId === a.managementAccountId ||
        !a.executionRoleArn.startsWith(`arn:aws:iam::${a.orgInfraAccountId}:role/`) ||
        a.billingRoleArn !== `arn:aws:iam::${a.managementAccountId}:role/${billingRoleName}`) throw new Error();

    // Options force a fresh command stack even on clients with middleware caching enabled.
    const reply = await sender.send(qualifiedRead(baseArn, version), {});
    const metadata = reply?.$metadata;
    if (metadata?.httpStatusCode !== 200 || metadata.attempts !== 1 ||
        (metadata.totalRetryDelay !== undefined && metadata.totalRetryDelay !== 0)) throw new Error();
    const variables = reply.Environment?.Variables;
    // Lambda's PublishedVersionActive waiter uses explicit Active for numeric versions. The AWS qualified
    // example omits LastUpdateStatus; published code/config cannot be updated in place. Missing status is
    // not treated as a success value: require Active, no contradictory reason and the exact immutable evidence.
    // PackageType/Architectures can also be omitted: the owned template specifies S3 ZIP code and uses
    // Lambda's x86_64 default. Require its exact ZIP hash and the Runtime/Handler fields required for ZIP.
    if (reply.FunctionArn !== a.versionArn || reply.Version !== version || reply.FunctionName !== functionName ||
        reply.Role !== a.executionRoleArn || reply.CodeSha256 !== a.codeSha256 ||
        reply.Runtime !== 'python3.14' || reply.Handler !== 'portal_api.cost_reader.lambda_handler' ||
        (reply.PackageType !== undefined && reply.PackageType !== 'Zip') || reply.ImageConfigResponse !== undefined ||
        (reply.Architectures !== undefined && (!Array.isArray(reply.Architectures) ||
          reply.Architectures.length !== 1 || reply.Architectures[0] !== 'x86_64')) ||
        (reply.Layers !== undefined && (!Array.isArray(reply.Layers) || reply.Layers.length !== 0)) ||
        reply.State !== 'Active' || (reply.LastUpdateStatus !== undefined && reply.LastUpdateStatus !== 'Successful') ||
        !noReason(reply.StateReason) || reply.StateReasonCode !== undefined ||
        !noReason(reply.LastUpdateStatusReason) || reply.LastUpdateStatusReasonCode !== undefined ||
        reply.RuntimeVersionConfig?.Error !== undefined || reply.Environment?.Error !== undefined ||
        !variables || typeof variables !== 'object' || Array.isArray(variables) ||
        Object.keys(variables).length !== 1 || !Object.hasOwn(variables, billingVariable) ||
        variables[billingVariable] !== a.billingRoleArn) throw new Error();
    return a.versionArn;
  } catch {
    throw new Error('portal payer version readiness unavailable');
  }
}
