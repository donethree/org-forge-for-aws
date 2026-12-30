import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';
import { DOMParser } from '@xmldom/xmldom';
import { SignedXml } from 'xml-crypto';
import { acs, audience } from './auth-fixtures.js';

const pem = (kind: string) =>
  readFileSync(
    new URL(`./fixtures/TEST-ONLY-saml-${kind}.pem`, import.meta.url),
    'utf8',
  );
export const issuer = 'https://identity.example.org/test-issuer';
export const entryPoint = 'https://identity.example.org/test-login';
export const subjectAttribute = 'org-forge-directory-username';
export const samlBinding = {
  registeredAcsUrl: acs,
  issuer,
  entryPoint,
  signingCertificates: [pem('cert')],
  subjectAttribute,
};

export function authnRequest(location: string) {
  const url = new URL(location);
  const xml = inflateRawSync(
    Buffer.from(url.searchParams.get('SAMLRequest') ?? '', 'base64'),
  );
  return new DOMParser().parseFromString(xml.toString('utf8'), 'text/xml')
    .documentElement;
}

// Intentionally synthetic, singly signed Response; this key is never deployed or trusted outside tests.
export function signedResponse(
  requestId: string,
  options: {
    issuer?: string;
    audience?: string;
    audienceRestrictions?: string;
    dest?: string;
    recipient?: string;
    subjectRequestId?: string;
    assertionId?: string;
    attributes?: string[];
    timestamp?: number;
    validFor?: number;
    sign?: 'response' | 'none';
  } = {},
) {
  const now = options.timestamp ?? Date.now();
  const stamp = new Date(now).toISOString();
  const end = new Date(now + (options.validFor ?? 120000)).toISOString();
  const response = `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_${randomUUID()}" Version="2.0" IssueInstant="${stamp}" InResponseTo="${requestId}" Destination="${options.dest ?? acs}">
    <saml:Issuer>${options.issuer ?? issuer}</saml:Issuer>
    <samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>
    <saml:Assertion ID="${options.assertionId ?? `_${randomUUID()}`}" Version="2.0" IssueInstant="${stamp}">
      <saml:Issuer>${options.issuer ?? issuer}</saml:Issuer>
      <saml:Subject><saml:NameID>not-a-directory-id</saml:NameID><saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData InResponseTo="${options.subjectRequestId ?? requestId}" Recipient="${options.recipient ?? acs}" NotOnOrAfter="${end}"/></saml:SubjectConfirmation></saml:Subject>
      <saml:Conditions NotBefore="${new Date(now - 5000).toISOString()}" NotOnOrAfter="${end}">${options.audienceRestrictions ?? `<saml:AudienceRestriction><saml:Audience>${options.audience ?? audience}</saml:Audience></saml:AudienceRestriction>`}</saml:Conditions>
      <saml:AuthnStatement AuthnInstant="${stamp}"><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement>
      <saml:AttributeStatement>${(options.attributes ?? ['<saml:AttributeValue>directory-handle</saml:AttributeValue>']).map((value) => `<saml:Attribute Name="${subjectAttribute}">${value}</saml:Attribute>`).join('')}</saml:AttributeStatement>
    </saml:Assertion>
  </samlp:Response>`;
  if (options.sign === 'none') return Buffer.from(response).toString('base64');
  const signer = new SignedXml({
    privateKey: pem('key'),
    signatureAlgorithm: 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256',
    canonicalizationAlgorithm: 'http://www.w3.org/2001/10/xml-exc-c14n#',
  });
  signer.addReference({
    xpath: "/*[local-name()='Response']",
    transforms: [
      'http://www.w3.org/2000/09/xmldsig#enveloped-signature',
      'http://www.w3.org/2001/10/xml-exc-c14n#',
    ],
    digestAlgorithm: 'http://www.w3.org/2001/04/xmlenc#sha256',
  });
  signer.computeSignature(response, {
    location: { reference: "/*/*[local-name()='Issuer']", action: 'after' },
  });
  return Buffer.from(signer.getSignedXml()).toString('base64');
}
