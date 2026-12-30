import { X509Certificate } from 'node:crypto';
import {
  DynamoDBClient,
  DeleteItemCommand,
  GetItemCommand,
  PutItemCommand,
  TransactWriteItemsCommand,
} from '@aws-sdk/client-dynamodb';
import {
  GetGroupMembershipIdCommand,
  GetUserIdCommand,
  IdentitystoreClient,
} from '@aws-sdk/client-identitystore';
import {
  ListAccountAssignmentsCommand,
  SSOAdminClient,
} from '@aws-sdk/client-sso-admin';
import type {
  PortalEntitlement,
  PortalSamlBinding,
} from '../../lib/portal/contracts.js';
import {
  type EntitlementReads,
  identityRegionPattern,
  isCurrentOrgAdmin,
  type Principal,
  resolvePrincipal,
  validEntitlement,
} from './entitlements.js';
import {
  ACS_PATH,
  samlSubjectPattern,
  startSamlRequest,
  verifySamlResponse,
} from './saml.js';
import {
  digest,
  isRequestId,
  opaque,
  opaqueToken,
  REQUEST_SECONDS,
  sameSecret,
  SESSION_SECONDS,
  SessionStore,
  unixTime,
} from './session-store.js';

const SESSION = '__Host-portal-session';
const CSRF = '__Host-portal-csrf';
const SAML_REQUEST = '__Secure-portal-saml-request';
const SAML_BROWSER = '__Host-portal-saml-browser';
const BODY_LIMIT = 128 * 1024;

type GatewayEvent = {
  type?: string;
  methodArn?: string;
  httpMethod?: string;
  resource?: string;
  path?: string;
  headers?: Record<string, string> | null;
  multiValueHeaders?: Record<string, string[]> | null;
  body?: string | null;
  isBase64Encoded?: boolean;
  requestContext?: { stage?: string; resourcePath?: string };
};

type GatewayResponse = {
  statusCode: number;
  headers: Record<string, string>;
  multiValueHeaders?: Record<string, string[]>;
  body: string;
};

type AdmissionConfig = { origin: string; entitlement: PortalEntitlement };
type AuthConfig = AdmissionConfig & {
  audience: string;
  saml: PortalSamlBinding;
};
type AdmissionDeps = {
  originValue: string;
  store: Pick<SessionStore, 'getSession'>;
  reads: EntitlementReads;
  now?: () => number;
};
type AuthDeps = AdmissionDeps & { store: SessionStore };

function header(event: GatewayEvent, name: string): string | undefined {
  const occurrences = Object.entries(event.headers ?? {}).filter(
    ([key]) => key.toLowerCase() === name,
  );
  const multi = Object.entries(event.multiValueHeaders ?? {}).filter(
    ([key]) => key.toLowerCase() === name,
  );
  const value = occurrences[0]?.[1];
  const values = multi[0]?.[1];
  if (
    occurrences.length > 1 ||
    multi.length > 1 ||
    (occurrences.length && typeof value !== 'string')
  )
    return;
  if (multi.length) {
    if (
      !Array.isArray(values) ||
      values.length !== 1 ||
      typeof values[0] !== 'string' ||
      (occurrences.length && values[0] !== value)
    )
      return;
    return values[0];
  }
  return value;
}

function cookie(event: GatewayEvent, name: string): string | undefined {
  const cookies = header(event, 'cookie');
  if (!cookies || cookies.length > 8192 || cookies.includes(',')) return;
  const pairs = cookies
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.startsWith(`${name}=`) || part === name);
  if (pairs.length === 1 && pairs[0].startsWith(`${name}=`))
    return pairs[0].slice(name.length + 1);
  return undefined;
}

function setCookie(
  name: string,
  value: string,
  maxAge: number,
  path = '/',
  httpOnly = true,
  sameSite = 'Lax',
) {
  return `${name}=${value}; Path=${path}; Max-Age=${maxAge}; Secure${httpOnly ? '; HttpOnly' : ''}; SameSite=${sameSite}`;
}

function result(
  statusCode: number,
  location?: string,
  cookies?: string[],
): GatewayResponse {
  return {
    statusCode,
    headers: {
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      ...(location ? { Location: location } : {}),
    },
    ...(cookies ? { multiValueHeaders: { 'Set-Cookie': cookies } } : {}),
    body: statusCode === 403 ? 'Portal unavailable' : '',
  };
}

function originAuthenticated(event: GatewayEvent, secret: string) {
  const presented = header(event, 'x-portal-origin');
  return (
    /^[0-9a-f]{64}$/u.test(secret) &&
    !!presented &&
    sameSecret(secret, presented)
  );
}

function policy(event: GatewayEvent, principal?: Principal) {
  if (
    typeof event.methodArn !== 'string' ||
    !event.methodArn.startsWith('arn:aws:execute-api:')
  )
    throw Error('Invalid Gateway authorizer event');
  return {
    principalId: principal?.userId ?? 'portal-denied',
    policyDocument: {
      Version: '2012-10-17',
      Statement: [
        {
          Action: 'execute-api:Invoke',
          Effect: principal ? 'Allow' : 'Deny',
          Resource: event.methodArn,
        },
      ],
    },
    ...(principal
      ? {
          context: {
            portalUserId: principal.userId,
            portalIdentityStoreId: principal.identityStoreId,
          },
        }
      : {}),
  };
}

async function findSession(
  event: GatewayEvent,
  config: AdmissionConfig,
  deps: AdmissionDeps,
) {
  const token = cookie(event, SESSION);
  if (!opaque(token)) return null;
  const session = await deps.store.getSession(token, (deps.now ?? unixTime)());
  if (
    session?.origin !== config.origin ||
    session.principal.identityStoreId !== config.entitlement.identityStoreId
  )
    return null;
  return session;
}

export function createSessionAuthorizer(
  config: AdmissionConfig,
  deps: AdmissionDeps,
) {
  return async (event: GatewayEvent) => {
    try {
      if (
        event.type === 'REQUEST' &&
        originAuthenticated(event, deps.originValue)
      ) {
        const session = await findSession(event, config, deps);
        if (
          session &&
          (await isCurrentOrgAdmin(
            session.principal,
            config.entitlement,
            deps.reads,
          )) &&
          session.expiresAt > (deps.now ?? unixTime)()
        )
          return policy(event, session.principal);
      }
    } catch {
      /* All unavailable or unverifiable admission checks deny. */
    }
    return policy(event);
  };
}

function formSamlResponse(event: GatewayEvent): string | null {
  const contentType = header(event, 'content-type');
  if (
    !contentType ||
    !/^application\/x-www-form-urlencoded(?:\s*;\s*charset\s*=\s*"?utf-8"?)?$/iu.test(
      contentType,
    )
  )
    return null;
  let body = event.body;
  if (
    typeof body !== 'string' ||
    !body ||
    body.length > Math.ceil(BODY_LIMIT / 3) * 4
  )
    return null;
  if (event.isBase64Encoded === true) {
    const bytes = Buffer.from(body, 'base64');
    if (bytes.toString('base64') !== body) return null;
    body = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  }
  if (Buffer.byteLength(body, 'utf8') > BODY_LIMIT) return null;
  const form = new URLSearchParams(body);
  const responses = form.getAll('SAMLResponse');
  const relays = form.getAll('RelayState');
  if (
    responses.length !== 1 ||
    relays.length > 1 ||
    relays.some(Boolean) ||
    Array.from(form.keys()).some(
      (key) => key !== 'SAMLResponse' && key !== 'RelayState',
    )
  )
    return null;
  const [response] = responses;
  if (
    !response ||
    Buffer.from(response, 'base64').toString('base64') !== response
  )
    return null;
  return response;
}

export function createPortalAuth(config: AuthConfig, deps: AuthDeps) {
  const now = deps.now ?? unixTime;
  return {
    authorize: createSessionAuthorizer(config, deps),
    handle: async (event: GatewayEvent) => {
      try {
        if (
          !originAuthenticated(event, deps.originValue) ||
          event.requestContext?.stage !== 'prod' ||
          event.resource !== event.requestContext.resourcePath ||
          event.resource !== event.path
        )
          return result(403);
        const { resource, httpMethod } = event;
        if (resource === '/auth' && httpMethod === 'GET')
          return result(302, `${config.origin}/auth/login`);
        if (resource === '/auth/login' && httpMethod === 'GET') {
          const browser = opaqueToken();
          const { request, location } = await startSamlRequest(
            config.saml,
            config.audience,
            config.origin,
            browser,
            now(),
          );
          await deps.store.createRequest(request);
          return result(302, location, [
            setCookie(
              SAML_REQUEST,
              request.requestId,
              REQUEST_SECONDS,
              ACS_PATH,
              true,
              'None',
            ),
            // A sibling DNS name must not be able to supply the proof as a
            // Domain cookie. __Host- requires Path=/, so only the request ID
            // (not the proof) uses the path-scoped cookie.
            setCookie(
              SAML_BROWSER,
              browser,
              REQUEST_SECONDS,
              '/',
              true,
              'None',
            ),
          ]);
        }
        if (resource === ACS_PATH && httpMethod === 'POST') {
          const requestId = cookie(event, SAML_REQUEST);
          const browser = cookie(event, SAML_BROWSER);
          if (!requestId || !isRequestId(requestId) || !opaque(browser))
            return result(403);
          const request = await deps.store.getRequest(requestId, now());
          if (
            !request ||
            request.origin !== config.origin ||
            !sameSecret(request.browserHash, digest(browser))
          )
            return result(403);
          const response = formSamlResponse(event);
          if (!response) return result(403);
          const { assertionId, signedSubject } = await verifySamlResponse(
            config.saml,
            config.audience,
            request,
            response,
          );
          const principal = await resolvePrincipal(
            signedSubject,
            config.entitlement,
            deps.reads,
          );
          if (
            !principal ||
            !(await isCurrentOrgAdmin(
              principal,
              config.entitlement,
              deps.reads,
            ))
          )
            return result(403);
          const token = opaqueToken();
          const csrf = opaqueToken();
          await deps.store.completeSignIn(request.requestId, assertionId, {
            token,
            csrf,
            principal,
            origin: config.origin,
            expiresAt: now() + SESSION_SECONDS,
          });
          return result(303, `${config.origin}/`, [
            setCookie(SESSION, token, SESSION_SECONDS),
            setCookie(CSRF, csrf, SESSION_SECONDS, '/', false),
            setCookie(SAML_REQUEST, '', 0, ACS_PATH, true, 'None'),
            setCookie(SAML_BROWSER, '', 0, '/', true, 'None'),
          ]);
        }
        if (resource === '/auth/logout' && httpMethod === 'POST') {
          const csrf = header(event, 'x-portal-csrf');
          if (header(event, 'origin') !== config.origin || !opaque(csrf))
            return result(403);
          const session = await findSession(event, config, deps);
          if (!session || !sameSecret(csrf, session.csrf)) return result(403);
          await deps.store.revokeSession(session.token);
          return result(204, undefined, [
            setCookie(SESSION, '', 0),
            setCookie(CSRF, '', 0, '/', false),
            setCookie(SAML_REQUEST, '', 0, ACS_PATH, true, 'None'),
            setCookie(SAML_BROWSER, '', 0, '/', true, 'None'),
          ]);
        }
      } catch {
        /* Don't log assertions, cookies, AWS resource data or event headers. */
      }
      return result(403);
    },
  };
}

function loadAdmissionConfig(env: NodeJS.ProcessEnv) {
  if (env.PORTAL_ACCESS_MODE !== 'active') return null;
  const {
    PORTAL_CANONICAL_HOST: host = '',
    PORTAL_ORIGIN_VALUE: originValue = '',
    PORTAL_STATE_TABLE: table = '',
    AWS_REGION: homeRegion = '',
    PORTAL_IDENTITY_STORE_ID: identityStoreId = '',
    PORTAL_SSO_INSTANCE_ARN: instanceArn = '',
    PORTAL_ORG_ADMINS_GROUP_ID: groupId = '',
    PORTAL_ORGANIZATION_ADMIN_ARN: permissionSetArn = '',
    PORTAL_ORG_INFRA_ACCOUNT: orgInfraAccountId = '',
    PORTAL_IDENTITY_CENTER_REGION: identityCenterRegion = '',
  } = env;
  const entitlement = {
    identityStoreId,
    instanceArn,
    groupId,
    permissionSetArn,
    orgInfraAccountId,
    identityCenterRegion,
  };
  if (
    host.length > 253 ||
    host.split('.').length < 2 ||
    host
      .split('.')
      .some((part) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(part)) ||
    !/^[a-z]+$/u.test(host.split('.').at(-1) ?? '') ||
    !/^[0-9a-f]{64}$/u.test(originValue) ||
    !/^[A-Za-z0-9_.-]{3,255}$/u.test(table) ||
    !new RegExp(identityRegionPattern, 'u').test(homeRegion) ||
    !validEntitlement(entitlement)
  )
    return null;
  return {
    config: { origin: `https://${host}`, entitlement },
    originValue,
    table,
    homeRegion,
  };
}

export function loadAuthConfig(env: NodeJS.ProcessEnv) {
  const admission = loadAdmissionConfig(env);
  if (!admission) return null;
  const { config } = admission;
  const {
    PORTAL_SAML_AUDIENCE: audience = '',
    PORTAL_SAML_ACS_URL: registeredAcsUrl = '',
    PORTAL_SAML_ISSUER: issuer = '',
    PORTAL_SAML_ENTRY_POINT: entryPoint = '',
    PORTAL_SAML_SUBJECT_ATTRIBUTE: subjectAttribute = '',
    PORTAL_SAML_CERTS: certs = '',
  } = env;
  if (
    audience !==
      `urn:org-forge:portal:${config.entitlement.orgInfraAccountId}:${admission.homeRegion}` ||
    registeredAcsUrl !== `${config.origin}${ACS_PATH}` ||
    !new RegExp(samlSubjectPattern, 'u').test(subjectAttribute) ||
    !/^(?:https:\/\/|urn:)[!-~]{1,512}$/u.test(issuer)
  )
    return null;
  try {
    const url = new URL(entryPoint);
    if (
      entryPoint.length > 512 ||
      url.protocol !== 'https:' ||
      url.href !== entryPoint ||
      url.username ||
      url.password ||
      url.port ||
      url.search ||
      url.hash
    )
      return null;
    const parts = certs.split(',');
    if (
      !certs ||
      certs.length > 2900 ||
      parts.length > 2 ||
      new Set(parts).size !== parts.length
    )
      return null;
    const signingCertificates = parts.map((certificate) => {
      const bytes = Buffer.from(certificate, 'base64');
      if (bytes.toString('base64') !== certificate)
        throw Error('Malformed certificate');
      return new X509Certificate(bytes).toString();
    });
    return {
      ...admission,
      config: {
        ...config,
        audience,
        saml: {
          registeredAcsUrl,
          issuer,
          entryPoint,
          subjectAttribute,
          signingCertificates,
        },
      },
    };
  } catch {
    return null;
  }
}

function runtimeDeps({
  config,
  homeRegion,
  table,
  originValue,
}: NonNullable<ReturnType<typeof loadAdmissionConfig>>): AuthDeps {
  const options = { maxAttempts: 2, ignoreConfiguredEndpointUrls: true };
  const identity = new IdentitystoreClient({
    ...options,
    region: config.entitlement.identityCenterRegion,
  });
  const sso = new SSOAdminClient({
    ...options,
    region: config.entitlement.identityCenterRegion,
  });
  const dynamo = new DynamoDBClient({ ...options, region: homeRegion });
  const deadline = () => ({ abortSignal: AbortSignal.timeout(2500) });
  const reads: EntitlementReads = {
    getUserId: (input) =>
      identity.send(new GetUserIdCommand(input), deadline()),
    getGroupMembershipId: (input) =>
      identity.send(new GetGroupMembershipIdCommand(input), deadline()),
    listAccountAssignments: (input) =>
      sso.send(new ListAccountAssignmentsCommand(input), deadline()),
  };
  const store = new SessionStore(
    {
      getItem: (input) => dynamo.send(new GetItemCommand(input), deadline()),
      putItem: (input) => dynamo.send(new PutItemCommand(input), deadline()),
      deleteItem: (input) =>
        dynamo.send(new DeleteItemCommand(input), deadline()),
      transactWriteItems: (input) =>
        dynamo.send(new TransactWriteItemsCommand(input), deadline()),
    },
    table,
  );
  return { originValue, store, reads };
}

let httpHandler: ReturnType<typeof createPortalAuth>['handle'] | undefined;
let authorize: ReturnType<typeof createSessionAuthorizer> | undefined;

export async function authHandler(event: GatewayEvent) {
  if (!httpHandler) {
    const loaded = loadAuthConfig(process.env);
    if (!loaded) return result(403);
    httpHandler = createPortalAuth(loaded.config, runtimeDeps(loaded)).handle;
  }
  return httpHandler(event);
}

export async function sessionAuthorizer(event: GatewayEvent) {
  if (!authorize) {
    const loaded = loadAdmissionConfig(process.env);
    if (!loaded) return policy(event);
    authorize = createSessionAuthorizer(loaded.config, runtimeDeps(loaded));
  }
  return authorize(event);
}
