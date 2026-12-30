import { expect, it } from 'vitest';
import { createPortalAuth, loadAuthConfig } from '../auth/handlers.js';
import {
  FakeDynamo,
  acs,
  assignment,
  audience,
  binding,
  entitlementReads,
  origin,
  principal,
} from './support/auth-fixtures.js';
import {
  authnRequest,
  entryPoint,
  samlBinding,
  signedResponse,
} from './support/saml-fixture.js';
import { SessionStore } from '../auth/session-store.js';

const secret = 'f'.repeat(64);
const cookie = (setCookie: string) => setCookie.split(';')[0];
const incoming = (httpMethod: string, resource: string, headers = {}) => ({
  httpMethod,
  resource,
  path: resource,
  requestContext: { stage: 'prod', resourcePath: resource },
  headers: { 'X-Portal-Origin': secret, ...headers },
});
const authorizerEvent = (headers = {}) => ({
  type: 'REQUEST',
  methodArn:
    'arn:aws:execute-api:us-west-2:111122223333:example/prod/GET/api/accounts',
  headers: { 'X-Portal-Origin': secret, ...headers },
});
const effect = (result: {
  policyDocument: { Statement: { Effect: string }[] };
}) => result.policyDocument.Statement[0].Effect;

function setup(now = () => Math.floor(Date.now() / 1000)) {
  const fake = new FakeDynamo();
  const reads = entitlementReads();
  const auth = createPortalAuth(
    { origin, audience, saml: samlBinding, entitlement: binding },
    {
      originValue: secret,
      store: new SessionStore(fake, 'test-table', now),
      reads,
      now,
    },
  );
  async function login() {
    const response = await auth.handle(
      incoming('GET', '/auth/login', {
        Host: 'dother.cloudfront.net',
        'X-Forwarded-Host': 'evil.example.org',
        'X-Forwarded-Proto': 'http',
        'X-Correlation-Id': 'viewer-correlation',
      }),
    );
    expect(response.statusCode).toBe(302);
    const request = authnRequest(response.headers.Location);
    expect(response.headers.Location.startsWith(`${entryPoint}?`)).toBe(true);
    expect(request.getAttribute('AssertionConsumerServiceURL')).toBe(acs);
    const [callbackCookie, browserCookie] =
      response.multiValueHeaders?.['Set-Cookie'] ?? [];
    expect(callbackCookie).toMatch(
      /^__Secure-portal-saml-request=_[A-Za-z0-9_-]{43}; Path=\/auth\/saml\/acs; Max-Age=300; Secure; HttpOnly; SameSite=None$/,
    );
    expect(browserCookie).toMatch(
      /^__Host-portal-saml-browser=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=300; Secure; HttpOnly; SameSite=None$/,
    );
    const id = request.getAttribute('ID');
    if (!id) throw Error('Fixture expected an SP-generated request ID');
    expect(cookie(callbackCookie)).toBe(`__Secure-portal-saml-request=${id}`);
    return {
      correlation: `${cookie(callbackCookie)}; ${cookie(browserCookie)}`,
      callback: cookie(callbackCookie),
      id,
      signed: signedResponse(id),
    };
  }
  function post(signed: string, corr?: string, asBase64 = false) {
    const data = new URLSearchParams({ SAMLResponse: signed }).toString();
    return auth.handle({
      ...incoming('POST', '/auth/saml/acs'),
      multiValueHeaders: {
        Cookie: corr ? [`other=1; ${corr}`] : ['other=1'],
        'Content-Type': ['application/x-www-form-urlencoded; charset=UTF-8'],
      },
      body: asBase64 ? Buffer.from(data).toString('base64') : data,
      isBase64Encoded: asBase64,
    });
  }
  return { auth, fake, reads, login, post };
}

it('ignores forwarded identity and context and does not open the direct Gateway ingress', async () => {
  const { auth, fake } = setup();
  const spoof = {
    'X-Amzn-Request-Context': JSON.stringify({
      authorizer: {
        principalId: principal.userId,
        portalUserId: principal.userId,
      },
    }),
    'X-Portal-UserId': principal.userId,
  };
  await expect(
    auth.handle(
      incoming('GET', '/auth/login', { ...spoof, 'X-Portal-Origin': 'forged' }),
    ),
  ).resolves.toMatchObject({ statusCode: 403 });
  expect(effect(await auth.authorize(authorizerEvent(spoof)))).toBe('Deny');
  expect(
    effect(
      await auth.authorize({
        ...authorizerEvent(spoof),
        multiValueHeaders: { 'x-portal-origin': [secret, secret] },
      }),
    ),
  ).toBe('Deny');
  expect(fake.countSessions()).toBe(0);
});

it('creates exactly one session from simultaneous plain and base64 Gateway POSTs', async () => {
  const { auth, fake, login, post, reads } = setup();
  const { signed, correlation } = await login();
  const attempts = await Promise.all([
    post(signed, correlation),
    post(signed, correlation, true),
  ]);
  expect(attempts.map((attempt) => attempt.statusCode).sort()).toEqual([
    303, 403,
  ]);
  const ok = attempts.find(({ statusCode }) => statusCode === 303);
  expect(ok?.headers).toMatchObject({
    Location: `${origin}/`,
    'Cache-Control': 'no-store',
  });
  const [sessionCookie, csrfCookie, clearRequest] =
    ok?.multiValueHeaders?.['Set-Cookie'] ?? [];
  expect(sessionCookie).toMatch(
    /^__Host-portal-session=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=3600; Secure; HttpOnly; SameSite=Lax$/,
  );
  expect(csrfCookie).toMatch(
    /^__Host-portal-csrf=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=3600; Secure; SameSite=Lax$/,
  );
  expect(clearRequest).toContain('Max-Age=0');
  expect(fake.countSessions()).toBe(1);
  const event = authorizerEvent({
    Cookie: cookie(sessionCookie),
    'X-Portal-UserId': 'viewer',
  });
  expect(await auth.authorize(event)).toMatchObject({
    principalId: principal.userId,
    context: {
      portalUserId: principal.userId,
      portalIdentityStoreId: principal.identityStoreId,
    },
  });
  expect(effect(await auth.authorize(event))).toBe('Allow');
  expect(
    effect(
      await auth.authorize(
        authorizerEvent({
          Cookie: cookie(sessionCookie),
          'X-Portal-Origin': 'forged',
        }),
      ),
    ),
  ).toBe('Deny');
  reads.listAccountAssignments = async () => ({
    AccountAssignments: [{ ...assignment, PrincipalType: 'USER' }],
  });
  expect(effect(await auth.authorize(event))).toBe('Deny');
});

it('rejects absent, expired, and another browser request correlation without issuing a session', async () => {
  let extraTime = 0;
  const { login, post, fake, reads } = setup(
    () => Math.floor(Date.now() / 1000) + extraTime,
  );
  const first = await login();
  const second = await login();
  expect((await post(first.signed)).statusCode).toBe(403);
  expect((await post(first.signed, first.callback)).statusCode).toBe(403);
  expect(
    (
      await post(
        first.signed,
        `${first.callback}; ${second.correlation.split('; ')[1]}`,
      )
    ).statusCode,
  ).toBe(403);
  expect((await post(first.signed, second.correlation)).statusCode).toBe(403);
  expect(
    (await post(first.signed, `${first.correlation}; ${first.correlation}`))
      .statusCode,
  ).toBe(403);
  extraTime = 301;
  expect((await post(first.signed, first.correlation)).statusCode).toBe(403);
  extraTime = 0;
  reads.listAccountAssignments = async () => {
    throw Error('read denied');
  };
  expect((await post(first.signed, first.correlation)).statusCode).toBe(403);
  expect(fake.countSessions()).toBe(0);
});

it('requires exact canonical Origin and local CSRF proof for logout, then revokes the credential', async () => {
  const { auth, login, post, fake } = setup();
  const { signed, correlation } = await login();
  const loggedIn = await post(signed, correlation, true);
  expect(loggedIn.statusCode).toBe(303);
  const [sessionCookie, csrfCookie] =
    loggedIn.multiValueHeaders?.['Set-Cookie'] ?? [];
  const cookieHeader = cookie(sessionCookie);
  const proof = cookie(csrfCookie).slice('__Host-portal-csrf='.length);
  const logout = (viewerOrigin: string, csrf: string) =>
    auth.handle(
      incoming('POST', '/auth/logout', {
        Origin: viewerOrigin,
        'X-Portal-CSRF': csrf,
        Cookie: cookieHeader,
      }),
    );
  expect(
    (await logout('https://dother.cloudfront.net', proof)).statusCode,
  ).toBe(403);
  expect((await logout(`${origin}:443`, proof)).statusCode).toBe(403);
  expect((await logout(origin, 'bad')).statusCode).toBe(403);
  expect((await logout(origin, proof)).statusCode).toBe(204);
  expect(fake.countSessions()).toBe(0);
  expect(
    effect(await auth.authorize(authorizerEvent({ Cookie: cookieHeader }))),
  ).toBe('Deny');
});

it('does not enable active bootstrap or silently normalize a mismatched registered ACS', () => {
  const env = {
    PORTAL_ACCESS_MODE: 'active',
    PORTAL_CANONICAL_HOST: 'forge.example.com',
    PORTAL_ORIGIN_VALUE: secret,
    PORTAL_SAML_AUDIENCE: audience,
    PORTAL_SAML_ACS_URL: acs,
    PORTAL_SAML_ISSUER: samlBinding.issuer,
    PORTAL_SAML_ENTRY_POINT: entryPoint,
    PORTAL_SAML_CERTS: samlBinding.signingCertificates[0].replace(
      /-----(?:BEGIN|END) CERTIFICATE-----|\s/g,
      '',
    ),
    PORTAL_SAML_SUBJECT_ATTRIBUTE: samlBinding.subjectAttribute,
    PORTAL_STATE_TABLE: 'PortalState',
    PORTAL_IDENTITY_STORE_ID: binding.identityStoreId,
    PORTAL_IDENTITY_CENTER_REGION: binding.identityCenterRegion,
    PORTAL_SSO_INSTANCE_ARN: binding.instanceArn,
    PORTAL_ORG_ADMINS_GROUP_ID: binding.groupId,
    PORTAL_ORGANIZATION_ADMIN_ARN: binding.permissionSetArn,
    PORTAL_ORG_INFRA_ACCOUNT: binding.orgInfraAccountId,
    AWS_REGION: 'us-west-2',
  };
  expect(loadAuthConfig(env)?.config).toMatchObject({ origin, audience });
  expect(loadAuthConfig({ ...env, PORTAL_SAML_CERTS: '' })).toBeNull();
  expect(loadAuthConfig({ ...env, PORTAL_ACCESS_MODE: 'closed' })).toBeNull();
  expect(
    loadAuthConfig({
      ...env,
      PORTAL_SAML_ACS_URL: `${origin}:443/auth/saml/acs`,
    }),
  ).toBeNull();
  expect(
    loadAuthConfig({ ...env, PORTAL_IDENTITY_CENTER_REGION: 'bad-region-1' }),
  ).toBeNull();
});
