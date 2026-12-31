import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { GetFunctionConfigurationCommand, LambdaClient, type GetFunctionConfigurationCommandOutput } from '@aws-sdk/client-lambda';
import { describe, expect, it, vi } from 'vitest';
import { readPortalPayerVersionReadiness } from '../lib/portal/payer-readiness.js';

const homeRegion = 'us-west-2';
const orgInfraAccountId = '222222222222';
const managementAccountId = '111111111111';
const name = 'OrgForgePortalPayerReader';
const baseArn = `arn:aws:lambda:${homeRegion}:${orgInfraAccountId}:function:${name}`;
const versionArn = `${baseArn}:17`;
const executionRoleArn = `arn:aws:iam::${orgInfraAccountId}:role/OrgForgePortalReaderFixture`;
const billingRoleArn = `arn:aws:iam::${managementAccountId}:role/OrgForgePortalBillingMetricsReader`;
const codeSha256 = createHash('sha256').update('approved synthetic Python ZIP bytes').digest('base64');
const privateDetail = 'provider-only environment or error detail';
const denial = /^portal payer version readiness unavailable$/;
const approved = { homeRegion, orgInfraAccountId, managementAccountId, versionArn, executionRoleArn, billingRoleArn, codeSha256 };
const configuration = {
  FunctionName: name, FunctionArn: versionArn, Version: '17', Runtime: 'python3.14', Handler: 'portal_api.cost_reader.lambda_handler',
  Role: executionRoleArn, CodeSha256: codeSha256, PackageType: 'Zip', Architectures: ['x86_64'], CodeSize: 2578,
  LastModified: '2026-12-20T10:11:12.000+0000', Timeout: 12, MemorySize: 128, State: 'Active', LastUpdateStatus: 'Successful',
  Environment: { Variables: { PORTAL_BILLING_METRICS_ROLE_ARN: billingRoleArn } },
  TracingConfig: { Mode: 'PassThrough' }, EphemeralStorage: { Size: 512 },
  SnapStart: { ApplyOn: 'None', OptimizationStatus: 'Off' },
} satisfies Omit<GetFunctionConfigurationCommandOutput, '$metadata'>;
const $metadata = { httpStatusCode: 200, attempts: 1, totalRetryDelay: 0 };

function fixture(reply: unknown = { ...configuration, $metadata }) {
  const send = vi.fn(async (_command: unknown, _options: unknown) => reply);
  const sender = { send } as Pick<LambdaClient, 'send'>;
  return { send, sender, authorization: { ...approved, sender } };
}

describe('portal payer version readiness', () => {
  it('returns only the independently pinned ARN after a single qualified SDK command', async () => {
    const { send, sender, authorization } = fixture();
    await expect(readPortalPayerVersionReadiness(versionArn, sender, authorization)).resolves.toBe(versionArn);
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.any(GetFunctionConfigurationCommand), {});
    expect(send.mock.calls[0][0]).toHaveProperty('input', { FunctionName: baseArn, Qualifier: '17' });
  });

  it.each([
    baseArn, `${baseArn}:$LATEST`, `${baseArn}:$LATEST.PUBLISHED`, `${baseArn}:prod`, `${baseArn}:0`, `${baseArn}:01`,
    `${baseArn}:17\n`, `${baseArn}:1:7`, `${baseArn}:${'1'.repeat(129)}`,
    versionArn.replace(homeRegion, 'us-east-1'), versionArn.replace(orgInfraAccountId, managementAccountId),
    versionArn.replace('arn:aws:', 'arn:aws-cn:'), versionArn.replace(name, 'OtherFunction'),
  ])('does not query a noncanonical or out-of-scope pin %j', async (arn) => {
    const { send, sender, authorization } = fixture();
    await expect(readPortalPayerVersionReadiness(arn, sender, { ...authorization, versionArn: arn })).rejects.toThrow(denial);
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    { versionArn: `${baseArn}:18` }, { versionArn: undefined }, { sender: undefined },
    { sender: { send() { throw new Error(privateDetail); } } },
    { executionRoleArn: executionRoleArn.replace(orgInfraAccountId, managementAccountId) },
    { managementAccountId: orgInfraAccountId }, { billingRoleArn: billingRoleArn.replace(managementAccountId, orgInfraAccountId) },
    { billingRoleArn: `${billingRoleArn}Other` }, { codeSha256: 'a'.repeat(64) }, { codeSha256: `${'A'.repeat(42)}B=` },
  ])('does not query with mismatched or malformed independent approval %j', async (patch) => {
    const { send, sender, authorization } = fixture();
    await expect(readPortalPayerVersionReadiness(versionArn, sender, { ...authorization, ...patch })).rejects.toThrow(denial);
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    { FunctionArn: baseArn }, { FunctionArn: `${baseArn}:prod` }, { FunctionArn: `${baseArn}:18` },
    { FunctionName: 'Other' }, { Version: '18' }, { Version: '$LATEST' }, { Version: undefined },
    { Runtime: 'python3.13' }, { Handler: 'portal_api.main.lambda_handler' }, { CodeSha256: 'A'.repeat(43) + '=' },
    { Role: `${executionRoleArn}Other` }, { PackageType: 'Image' }, { Architectures: ['arm64'] }, { Architectures: ['x86_64', 'arm64'] },
    { Layers: [{ Arn: 'arn:aws:lambda:us-west-2:222222222222:layer:unapproved:1' }] },
    { State: 'Pending', LastUpdateStatus: undefined }, { State: 'Inactive' }, { State: 'Failed' }, { State: undefined },
    { LastUpdateStatus: 'Failed' }, { LastUpdateStatus: 'InProgress' },
    { LastUpdateStatus: undefined, LastUpdateStatusReasonCode: 'InternalError' }, { StateReason: privateDetail },
    { StateReasonCode: 'Creating' }, { LastUpdateStatusReason: privateDetail },
    { RuntimeVersionConfig: { Error: { Message: privateDetail } } }, { ImageConfigResponse: { Error: { Message: privateDetail } } },
    { Environment: undefined }, { Environment: { Variables: {} } },
    { Environment: { Variables: { PORTAL_BILLING_METRICS_ROLE_ARN: `${billingRoleArn}Other` } } },
    { Environment: { Variables: { ...configuration.Environment.Variables, UNEXPECTED: privateDetail } } },
    { Environment: { ...configuration.Environment, Error: { Message: privateDetail } } },
    { $metadata: undefined }, { $metadata: { ...$metadata, httpStatusCode: 206 } },
    { $metadata: { ...$metadata, attempts: 2 } }, { $metadata: { ...$metadata, totalRetryDelay: 1 } },
  ])('rejects nonmatching, contradictory or incomplete native evidence %j', async (patch) => {
    const { send, sender, authorization } = fixture({ ...configuration, $metadata, ...patch });
    const result = readPortalPayerVersionReadiness(versionArn, sender, authorization);
    await expect(result).rejects.toThrow(denial);
    await expect(result).rejects.not.toHaveProperty('cause');
    expect(send).toHaveBeenCalledOnce();
  });
});

describe('payer readiness over the pinned Lambda SDK with offline HTTP transport', () => {
  function offlineSdk(statusCode: number, body: unknown) {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn() };
    const handle = vi.fn(async (_request: { method: string; path: string; hostname: string; query?: object }) => ({
      response: { statusCode, headers: { 'content-type': 'application/json', 'x-amzn-requestid': 'fixture' },
        body: Readable.from([typeof body === 'string' ? body : JSON.stringify(body)]) },
    }));
    const sender = new LambdaClient({ region: homeRegion, maxAttempts: 3, cacheMiddleware: true, logger,
      httpAuthSchemeProvider: () => [{ schemeId: 'test#offline' }],
      httpAuthSchemes: [{ schemeId: 'test#offline', identityProvider: () => async () => ({}),
        signer: { sign: async <T>(request: T) => request } }], requestHandler: { handle },
    });
    return { handle, logger, sender, read: () => readPortalPayerVersionReadiness(versionArn, sender, { ...approved, sender }) };
  }

  it('serializes the numeric qualifier and accepts Active without LastUpdateStatus or package defaults when the exact ZIP evidence matches', async () => {
    const { LastUpdateStatus: _update, PackageType: _package, Architectures: _arch, ...published } = configuration;
    const f = offlineSdk(200, published);
    await expect(f.read()).resolves.toBe(versionArn);
    await expect(f.read()).resolves.toBe(versionArn); // No stale one-shot middleware from a cached prior command.
    expect(f.handle).toHaveBeenCalledTimes(2);
    for (const [request] of f.handle.mock.calls) {
      expect(request).toMatchObject({ hostname: 'lambda.us-west-2.amazonaws.com', method: 'GET', query: { Qualifier: '17' } });
      expect(request.path).toBe(`/2015-03-31/functions/${encodeURIComponent(baseArn)}/configuration`);
    }
    expect(f.logger.info).not.toHaveBeenCalled();
    expect(f.logger.error).not.toHaveBeenCalled();
  });

  it.each([
    [500, { __type: 'ServiceException', message: privateDetail }],
    [429, { __type: 'TooManyRequestsException', message: privateDetail }],
    [404, { __type: 'ResourceNotFoundException', message: privateDetail }],
    [200, `{ malformed ${privateDetail}`],
    [200, { ...configuration, Environment: { ...configuration.Environment, Error: { Message: privateDetail } } }],
  ] as const)('redacts native diagnostics and sends only once (HTTP %d)', async (status, body) => {
    const f = offlineSdk(status, body);
    const result = f.read();
    await expect(result).rejects.toThrow(denial);
    await expect(result).rejects.not.toHaveProperty('cause');
    expect(f.handle).toHaveBeenCalledOnce();
    for (const log of Object.values(f.logger)) expect(JSON.stringify(log.mock.calls)).not.toContain(privateDetail);
    expect(f.logger.info).not.toHaveBeenCalled();
    expect(f.logger.error).not.toHaveBeenCalled();
  });
});
