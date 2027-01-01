import { Readable } from 'node:stream';
import { GetSubscriptionCommand, PricingPlanManagerClient, type GetSubscriptionCommandOutput } from '@aws-sdk/client-pricing-plan-manager';
import { describe, expect, it, vi } from 'vitest';
import { readPortalSubscriptionReadiness, type PortalSubscriptionReadinessAuthorization } from '../lib/portal/subscription-readiness.js';
import { planPortalTransition, type PortalDeploymentEvidence } from '../lib/portal/transitions.js';

const region = 'us-east-1';
const orgInfraAccountId = '222222222222';
const subscriptionArn = 'arn:aws:pricingplanmanager:us-east-1:222222222222:subscription/abc-123';
const distributionArn = 'arn:aws:cloudfront::222222222222:distribution/EABC123';
const webAclArn = 'arn:aws:wafv2:us-east-1:222222222222:global/webacl/OrgForgePortal/a84c8e33-f5c5-4e12-90d3-d79f233e7afa';
const hostedZoneArn = 'arn:aws:route53:::hostedzone/ZABCDE123';
const approved = { region, orgInfraAccountId, subscriptionArn, distributionArn, webAclArn } as const;
const resourceArns = [distributionArn, webAclArn];
const subscription = {
  arn: subscriptionArn, planFamily: 'CloudFront', planTier: 'FREE', status: 'ACTIVE', resourceArns,
  createdAt: new Date('2026-12-20T10:01:00Z'), updatedAt: new Date('2026-12-20T10:02:00Z'),
} satisfies NonNullable<GetSubscriptionCommandOutput['subscription']>;
const $metadata = { httpStatusCode: 200, attempts: 1, totalRetryDelay: 0 };
const privateDetail = 'provider-only diagnostic';
const unavailable = /^portal subscription readiness unavailable$/;
const observation = { outcome: 'observed', region, arn: subscriptionArn, status: 'ACTIVE', currentTier: 'FREE', resourceArns };

function fakeSdk(reply: unknown = { subscription, eTag: 'not-for-evidence', $metadata }) {
  const send = vi.fn(async (_command: unknown, _options: unknown) => reply);
  const sender = { send, config: { region: async () => region } } as PortalSubscriptionReadinessAuthorization['sender'];
  return { send, sender, authorization: { ...approved, sender } };
}

describe('portal subscription readiness', () => {
  it('reads only the exact approved ARN and returns only the subscription observation', async () => {
    const f = fakeSdk();
    await expect(readPortalSubscriptionReadiness(subscriptionArn, f.sender, f.authorization)).resolves.toEqual(observation);
    expect(f.send).toHaveBeenCalledExactlyOnceWith(expect.any(GetSubscriptionCommand), { abortSignal: expect.any(AbortSignal) });
    expect(f.send.mock.calls[0][0]).toHaveProperty('input', { arn: subscriptionArn });
  });

  it('accepts an order-independent exact set including the independently approved zone', async () => {
    const withZone = [distributionArn, webAclArn, hostedZoneArn];
    const f = fakeSdk({ subscription: { ...subscription, resourceArns: [...withZone].reverse() }, $metadata });
    await expect(readPortalSubscriptionReadiness(subscriptionArn, f.sender, { ...f.authorization, hostedZoneArn }))
      .resolves.toEqual({ ...observation, resourceArns: withZone });
  });

  it.each([
    subscriptionArn.replace(region, ''), subscriptionArn.replace(region, 'us-west-2'),
    subscriptionArn.replace('arn:aws:', 'arn:aws-cn:'), subscriptionArn.replace(orgInfraAccountId, '333333333333'),
    `${subscriptionArn}/child`, `${subscriptionArn}*`, `${subscriptionArn}\n`, 'abc-123',
  ])('never sends a noncanonical or out-of-scope ARN %j', async arn => {
    const f = fakeSdk();
    await expect(readPortalSubscriptionReadiness(arn, f.sender, { ...f.authorization, subscriptionArn: arn })).rejects.toThrow(unavailable);
    expect(f.send).not.toHaveBeenCalled();
  });

  it.each([
    { subscriptionArn: `${subscriptionArn}-other` }, { region: 'us-west-2' }, { orgInfraAccountId: '333333333333' },
    { sender: { send: () => { throw new Error(privateDetail); } } },
    { distributionArn: distributionArn.replace(orgInfraAccountId, '333333333333') }, { distributionArn: `${distributionArn}\n` },
    { webAclArn: webAclArn.replace(':global/', ':regional/') }, { webAclArn: `${webAclArn}/child` },
    { hostedZoneArn: '/hostedzone/ZABCDE123' }, { hostedZoneArn: `${hostedZoneArn}*` }, { hostedZoneArn: null },
  ])('never sends with mismatched or malformed independent authority %j', async patch => {
    const f = fakeSdk();
    await expect(readPortalSubscriptionReadiness(subscriptionArn, f.sender, { ...f.authorization, ...patch })).rejects.toThrow(unavailable);
    expect(f.send).not.toHaveBeenCalled();
  });

  it.each([
    { arn: `${subscriptionArn}-other` }, { arn: undefined }, { planFamily: 'cloudfront' }, { planTier: 'PRO' }, { planTier: 'BUSINESS' },
    { planTier: 'PREMIUM' }, { planTier: 'free' }, { status: 'FAILED' }, { status: 'SYNC_IN_PROGRESS' },
    { status: 'PENDING_APPROVAL' }, { status: undefined }, { scheduledChange: { changeType: 'CANCELLATION' } },
    { scheduledChange: { changeType: 'DOWNGRADE', planTier: 'FREE' } }, { scheduledChange: {} }, { scheduledChange: null },
    { resourceArns: undefined }, { resourceArns: resourceArns.join(',') }, { resourceArns: [distributionArn] },
    { resourceArns: [distributionArn, distributionArn] }, { resourceArns: [distributionArn, `${webAclArn}X`] },
    { resourceArns: [...resourceArns, hostedZoneArn] }, { resourceArns: [distributionArn, null, webAclArn] },
    { resourceArns: [distributionArn, ,] },
  ])('rejects a wrong, scheduled or incomplete subscription %j', async patch => {
    const f = fakeSdk({ subscription: { ...subscription, ...patch }, $metadata });
    await expect(readPortalSubscriptionReadiness(subscriptionArn, f.sender, f.authorization)).rejects.toThrow(unavailable);
    expect(f.send).toHaveBeenCalledOnce();
  });

  it.each([undefined, 'arn:aws:route53:::hostedzone/ZOTHER', null])('cannot drop or substitute the pinned zone with %j', async zone => {
    const f = fakeSdk({ subscription: { ...subscription, resourceArns: zone === undefined ? resourceArns : [...resourceArns, zone] }, $metadata });
    await expect(readPortalSubscriptionReadiness(subscriptionArn, f.sender, { ...f.authorization, hostedZoneArn })).rejects.toThrow(unavailable);
  });

  it.each([undefined, { ...$metadata, httpStatusCode: 206 }, { ...$metadata, attempts: 2 }, { ...$metadata, totalRetryDelay: 1 }])(
    'requires complete single-attempt native metadata %j', async metadata => {
      const f = fakeSdk({ subscription, $metadata: metadata });
      await expect(readPortalSubscriptionReadiness(subscriptionArn, f.sender, f.authorization)).rejects.toThrow(unavailable);
    },
  );

  it('bounds an unreadable sender even if it does not settle on abort', async () => {
    vi.useFakeTimers();
    try {
      const f = fakeSdk();
      f.send.mockImplementation(() => new Promise(() => {}));
      const rejected = expect(readPortalSubscriptionReadiness(subscriptionArn, f.sender, f.authorization)).rejects.toThrow(unavailable);
      await vi.advanceTimersByTimeAsync(5_000);
      await rejected;
      expect(f.send).toHaveBeenCalledOnce();
      expect(f.send.mock.calls[0][1]).toMatchObject({ abortSignal: { aborted: true } });
    } finally {
      vi.useRealTimers();
    }
  });
});

const wireSubscription = { ...subscription, createdAt: '2026-12-20T10:01:00Z', updatedAt: '2026-12-20T10:02:00Z' };

function offlineSdk(statusCode: number, body: unknown, options: { clientRegion?: string; endpoint?: string; hostedZoneArn?: string } = {}) {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn() };
  const handle = vi.fn(async (_request: { hostname: string; method: string; path: string; body: Uint8Array }) => ({
    response: { statusCode, headers: { 'content-type': 'application/json', etag: 'private-etag' },
      body: Readable.from([Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]) },
  }));
  const credentials = vi.fn(async () => { throw new Error('credential lookup is prohibited'); });
  const sender = new PricingPlanManagerClient({ region: options.clientRegion ?? region, endpoint: options.endpoint,
    defaultsMode: 'standard', ignoreConfiguredEndpointUrls: true, retryMode: 'standard', maxAttempts: 3, cacheMiddleware: true, logger, credentials,
    httpAuthSchemeProvider: () => [{ schemeId: 'test#offline' }],
    httpAuthSchemes: [{ schemeId: 'test#offline', identityProvider: () => async () => ({}),
      signer: { sign: async <T>(request: T) => request } }], requestHandler: { handle },
  });
  return { handle, logger, credentials, read: () => readPortalSubscriptionReadiness(subscriptionArn, sender,
    { ...approved, sender, hostedZoneArn: options.hostedZoneArn }) };
}

describe('portal subscription readback with the pinned SDK and in-memory HTTP', () => {
  it('sends the native GetSubscription request with the exact ARN and no credential lookup', async () => {
    const f = offlineSdk(200, wireSubscription);
    await expect(f.read()).resolves.toEqual(observation);
    await expect(f.read()).resolves.toEqual(observation); // Does not reuse a previously dispatched command/middleware.
    expect(f.handle).toHaveBeenCalledTimes(2);
    for (const [request] of f.handle.mock.calls) {
      expect(request).toMatchObject({ hostname: 'pricingplanmanager.us-east-1.api.aws', method: 'POST', path: '/v1/GetSubscription' });
      expect(JSON.parse(new TextDecoder().decode(request.body))).toEqual({ arn: subscriptionArn });
    }
    expect(f.credentials).not.toHaveBeenCalled();
    expect(f.logger.info).not.toHaveBeenCalled();
  });

  it.each([{ clientRegion: 'us-west-2' }, { endpoint: 'https://pricingplanmanager.us-west-2.api.aws' }])(
    'does not dispatch the native command to a mismatched Region or endpoint %j', async options => {
      const f = offlineSdk(200, wireSubscription, options);
      await expect(f.read()).rejects.toThrow(unavailable);
      expect(f.handle).not.toHaveBeenCalled();
      expect(f.credentials).not.toHaveBeenCalled();
    },
  );

  it('requires the exact hosted zone in the native resource array when one is pinned', async () => {
    const f = offlineSdk(200, { ...wireSubscription, resourceArns: [hostedZoneArn, webAclArn, distributionArn] }, { hostedZoneArn });
    await expect(f.read()).resolves.toEqual({ ...observation, resourceArns: [...resourceArns, hostedZoneArn] });
    const mismatch = offlineSdk(200, { ...wireSubscription, resourceArns: [...resourceArns, `${hostedZoneArn}X`] }, { hostedZoneArn });
    await expect(mismatch.read()).rejects.toThrow(unavailable);
  });

  it('does not let the SDK dispatch again after a retryable transport error', async () => {
    const f = offlineSdk(200, wireSubscription);
    f.handle.mockRejectedValueOnce(Object.assign(new Error(privateDetail), { name: 'TimeoutError' }));
    await expect(f.read()).rejects.toThrow(unavailable);
    expect(f.handle).toHaveBeenCalledOnce();
    expect(f.credentials).not.toHaveBeenCalled();
  });

  it('rejects an explicitly null scheduledChange before the SDK drops it', async () => {
    const f = offlineSdk(200, { ...wireSubscription, scheduledChange: null });
    await expect(f.read()).rejects.toThrow(unavailable);
    expect(f.handle).toHaveBeenCalledOnce();
  });

  it.each([
    ['paid tier before Free', '"planTier":"PRO"'],
    ['escaped tier before Free', String.raw`"plan\u0054ier":"BUSINESS"`],
    ['failed status before Active', '"status":"FAILED"'],
    ['identical values', '"planFamily":"CloudFront"'],
  ])('rejects duplicate top-level subscription members: %s', async (_case, firstMember) => {
    const ready = JSON.stringify(wireSubscription);
    const f = offlineSdk(200, `{\n ${firstMember},\n ${ready.slice(1)}`);
    const result = f.read();
    await expect(result).rejects.toThrow(unavailable);
    await expect(result).rejects.not.toHaveProperty('cause');
    expect(f.handle).toHaveBeenCalledOnce();
    expect(f.credentials).not.toHaveBeenCalled();
  });

  it('accepts unique escaped top-level keys, with nested keys and JSON-like text in values', async () => {
    const extra = { future: [{ planTier: 'PRO' }], statusReason: 'text with braces {[]} and an escaped "planTier": key' };
    const body = JSON.stringify({ ...extra, ...wireSubscription }).replace('"planTier":"FREE"', String.raw`"plan\u0054ier" : "FREE"`);
    await expect(offlineSdk(200, body).read()).resolves.toEqual(observation);
  });

  it.each([
    [403, { __type: 'AccessDeniedException', message: privateDetail }],
    [429, { __type: 'ThrottlingException', message: privateDetail }],
    [500, { __type: 'InternalServerException', message: privateDetail }],
    [200, `{ malformed ${privateDetail}`], [200, null], [200, { subscription: wireSubscription }],
    [200, { ...wireSubscription, status: 'FAILED' }], [200, { ...wireSubscription, status: 'SYNC_IN_PROGRESS' }],
    [200, { ...wireSubscription, planTier: 'PRO' }], [200, { ...wireSubscription, scheduledChange: { changeType: 'CANCELLATION' } }],
    [200, { ...wireSubscription, resourceArns: [distributionArn, null, webAclArn] }],
    [200, { ...wireSubscription, statusReason: 'x'.repeat(17_000) }],
  ] as const)('fails closed with a fixed diagnostic and one dispatch on HTTP %d (%#)', async (status, body) => {
    const f = offlineSdk(status, body);
    const result = f.read();
    await expect(result).rejects.toThrow(unavailable);
    await expect(result).rejects.not.toHaveProperty('cause');
    expect(f.handle).toHaveBeenCalledOnce();
    expect(f.credentials).not.toHaveBeenCalled();
    for (const log of Object.values(f.logger)) expect(JSON.stringify(log.mock.calls)).not.toContain(privateDetail);
  });

  it('supplies only one input to the pure transition decision; default HTTPS and ACS still need separate evidence', async () => {
    const f = offlineSdk(200, wireSubscription);
    const defaultHost = 'dabc123.cloudfront.net';
    const live: PortalDeploymentEvidence = { installation: 'installed', orgInfraAccountId, homeRegion: 'us-west-2',
      edge: { distributionArn, webAclArn, subscriptionArn, defaultHost }, https: [],
      ingress: { mode: 'closed', boundDistributionArn: distributionArn, canonicalHistory: { state: 'never-opened' } },
      subscription: await f.read(),
    };
    const otherwiseReady = { ...live, https: [{ host: defaultHost, distributionArn }], registeredAcsUrl: `https://${defaultHost}/auth/saml/acs` };
    const config = { enabled: true as const, allowedCountries: ['US'] };
    expect(planPortalTransition(config, live)).toBe('close');
    expect(planPortalTransition(config, otherwiseReady)).toBe('serve-default');
    expect(planPortalTransition(config, { ...otherwiseReady, subscription: undefined })).toBe('close');
  });
});
