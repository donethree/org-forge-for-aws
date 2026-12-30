import {
  type CacheProvider,
  SAML,
  ValidateInResponseTo,
} from '@node-saml/node-saml';
import { DOMParser } from '@xmldom/xmldom';
import type { PortalSamlBinding } from '../../lib/portal/contracts.js';
import {
  digest,
  opaque,
  opaqueToken,
  REQUEST_SECONDS,
  type SignInRequest,
  unixTime,
} from './session-store.js';

export const ACS_PATH = '/auth/saml/acs';
export const samlSubjectPattern = '^[A-Za-z][A-Za-z0-9_.:-]{0,127}$';
const PROTOCOL = 'urn:oasis:names:tc:SAML:2.0:protocol';
const ASSERTION = 'urn:oasis:names:tc:SAML:2.0:assertion';
const SKEW_MS = 30_000;
const MAX_AGE_MS = REQUEST_SECONDS * 1000;

function deny(): never {
  throw Error('SAML response rejected');
}

const elements = (parent: Element) =>
  Array.from(parent.childNodes).filter(
    (node): node is Element => node.nodeType === 1,
  );
const children = (parent: Element, ns: string, localName: string) =>
  elements(parent).filter(
    (el) => el.namespaceURI === ns && el.localName === localName,
  );
function one(parent: Element, ns: string, localName: string) {
  const result = children(parent, ns, localName);
  if (result.length !== 1) deny();
  return result[0];
}
function simpleText(el: Element) {
  if (elements(el).length || !el.textContent) deny();
  return el.textContent;
}

function checkAudienceRestrictions(condition: Element, audience: string) {
  // The library checks audience values after stripping prefixes. Check the
  // namespace and shape on the verified XML, including non-matching entries.
  const restrictions = elements(condition).filter(
    (el) => el.localName === 'AudienceRestriction',
  );
  if (!restrictions.length) deny();
  for (const restriction of restrictions) {
    if (restriction.namespaceURI !== ASSERTION) deny();
    const values = elements(restriction).map((el) => {
      if (el.namespaceURI !== ASSERTION || el.localName !== 'Audience') deny();
      const value = simpleText(el);
      if (value !== value.trim()) deny();
      return value;
    });
    // SAML combines restrictions with AND and audiences within each with OR.
    if (!values.includes(audience)) deny();
  }
}

// Called only on verified content by node-saml. The signed Response itself is
// required; an assertion-only signature cannot authenticate its Destination.
// v5.3 warns (rather than rejects) some URL mismatches and allows URL equivalence.
// Add our exact application binding here, never from the unverified response XML.
function checkVerifiedResponse(
  xml: string,
  binding: PortalSamlBinding,
  audience: string,
  request: SignInRequest,
) {
  const root = new DOMParser({
    errorHandler: { warning: deny, error: deny, fatalError: deny },
  }).parseFromString(xml, 'text/xml').documentElement;
  if (
    !root ||
    root.namespaceURI !== PROTOCOL ||
    root.localName !== 'Response' ||
    root.getAttribute('Version') !== '2.0' ||
    root.getAttribute('Destination') !== binding.registeredAcsUrl ||
    root.getAttribute('InResponseTo') !== request.requestId
  )
    deny();
  if (
    simpleText(one(root, ASSERTION, 'Issuer')) !== binding.issuer ||
    one(one(root, PROTOCOL, 'Status'), PROTOCOL, 'StatusCode').getAttribute(
      'Value',
    ) !== 'urn:oasis:names:tc:SAML:2.0:status:Success'
  )
    deny();

  const assertion = one(root, ASSERTION, 'Assertion');
  const assertionId = assertion.getAttribute('ID');
  if (
    !assertionId ||
    assertionId.length > 256 ||
    assertion.getAttribute('Version') !== '2.0' ||
    simpleText(one(assertion, ASSERTION, 'Issuer')) !== binding.issuer
  )
    deny();
  one(assertion, ASSERTION, 'AuthnStatement');
  const condition = one(assertion, ASSERTION, 'Conditions');
  checkAudienceRestrictions(condition, audience);
  const confirmation = one(
    one(assertion, ASSERTION, 'Subject'),
    ASSERTION,
    'SubjectConfirmation',
  );
  const bearer = one(confirmation, ASSERTION, 'SubjectConfirmationData');
  if (
    confirmation.getAttribute('Method') !==
      'urn:oasis:names:tc:SAML:2.0:cm:bearer' ||
    bearer.getAttribute('Recipient') !== binding.registeredAcsUrl ||
    bearer.getAttribute('InResponseTo') !== request.requestId
  )
    deny();

  // Require real absolute time bounds as well as the library's max-age cap.
  const now = Date.now();
  const issued = Date.parse(assertion.getAttribute('IssueInstant') ?? '');
  const conditionsUntil = Date.parse(
    condition.getAttribute('NotOnOrAfter') ?? '',
  );
  const bearerUntil = Date.parse(bearer.getAttribute('NotOnOrAfter') ?? '');
  if (
    !Number.isFinite(issued) ||
    issued > now + SKEW_MS ||
    issued < request.issuedAt * 1000 - SKEW_MS ||
    [conditionsUntil, bearerUntil].some(
      (until) =>
        !Number.isFinite(until) ||
        until <= issued ||
        until > issued + MAX_AGE_MS,
    )
  )
    deny();

  // Never use convenience profile aliases (e.g. email or NameID) or an attribute
  // overwritten by a duplicate statement. Only this exact signed mapping is read.
  const matched = children(assertion, ASSERTION, 'AttributeStatement')
    .flatMap((statement) => children(statement, ASSERTION, 'Attribute'))
    .filter(
      (attribute) =>
        attribute.getAttribute('Name') === binding.subjectAttribute,
    );
  if (matched.length !== 1) deny();
  const signedSubject = simpleText(
    one(matched[0], ASSERTION, 'AttributeValue'),
  );
  if (signedSubject.length > 128 || signedSubject !== signedSubject.trim())
    deny();
  return { assertionId, signedSubject };
}

function library(
  binding: PortalSamlBinding,
  audience: string,
  request: SignInRequest,
  forLogin: boolean,
) {
  const issuedAt = new Date(request.issuedAt * 1000).toISOString();
  let consumed = false;
  // One request-scoped view, not a Lambda/process cache. The handler admits this
  // request only after reading DynamoDB and proving browser possession. Local
  // consumption below is an additional check, not the durable replay barrier.
  const read = async (key: string) =>
    !forLogin && !consumed && key === request.requestId ? issuedAt : null;
  const cache: CacheProvider = {
    saveAsync: async (key, value) =>
      forLogin && key === request.requestId
        ? { value, createdAt: Date.now() }
        : null,
    getAsync: read,
    removeAsync: async () => null,
    consumeAsync: async (key) => {
      const value = await read(key);
      if (value) consumed = true;
      return value;
    },
  };
  const saml = class extends SAML {
    verified: ReturnType<typeof checkVerifiedResponse> | undefined;

    protected override async getSignedAssertion(
      xml: string,
    ): Promise<string | null> {
      this.verified = checkVerifiedResponse(xml, binding, audience, request);
      return super.getSignedAssertion(xml);
    }
  };
  return new saml({
    callbackUrl: binding.registeredAcsUrl,
    entryPoint: binding.entryPoint,
    issuer: audience,
    audience,
    idpIssuer: binding.issuer,
    idpCert: binding.signingCertificates,
    validateInResponseTo: ValidateInResponseTo.always,
    wantAuthnResponseSigned: true,
    wantAssertionsSigned: false, // assertion is covered by the required Response signature
    rejectReplayedAssertions: false, // enforced atomically with durable request consumption + session creation
    acceptedClockSkewMs: SKEW_MS,
    maxAssertionAgeMs: MAX_AGE_MS,
    requestIdExpirationPeriodMs: MAX_AGE_MS,
    disableRequestedAuthnContext: true,
    identifierFormat: null,
    signatureAlgorithm: 'sha256',
    digestAlgorithm: 'sha256',
    cacheProvider: cache,
    generateUniqueId: () => request.requestId,
  });
}

export async function startSamlRequest(
  binding: PortalSamlBinding,
  audience: string,
  origin: string,
  browser: string,
  now = unixTime(),
) {
  if (!opaque(browser) || binding.registeredAcsUrl !== `${origin}${ACS_PATH}`)
    deny();
  const request = {
    requestId: `_${opaqueToken()}`,
    browserHash: digest(browser),
    origin,
    issuedAt: now,
    expiresAt: now + REQUEST_SECONDS,
  };
  const location = await library(
    binding,
    audience,
    request,
    true,
  ).getAuthorizeUrlAsync('', {});
  return { request, location };
}

export async function verifySamlResponse(
  binding: PortalSamlBinding,
  audience: string,
  request: SignInRequest,
  response: string,
) {
  if (
    request.expiresAt <= unixTime() ||
    binding.registeredAcsUrl !== `${request.origin}${ACS_PATH}`
  )
    deny();
  const saml = library(binding, audience, request, false);
  const { profile, loggedOut } = await saml.validatePostResponseAsync({
    SAMLResponse: response,
  });
  if (loggedOut || !profile || !saml.verified) deny();
  return saml.verified;
}
