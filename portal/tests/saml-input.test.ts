import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test, vi } from 'vitest';
import { parsePortalSamlInput } from '../infra/saml-input.js';

const hostname = 'dfixture.cloudfront.net';
const acs = 'https://dfixture.cloudfront.net/auth/saml/acs';
const subject = 'org-forge-directory-username';
const md = 'urn:oasis:names:tc:SAML:2.0:metadata';
const ds = 'http://www.w3.org/2000/09/xmldsig#';
const protocol = 'urn:oasis:names:tc:SAML:2.0:protocol';
const redirect = 'urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect';
const post = 'urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST';
// Cloudflare's IAM Identity Center setup shows entityID and SSO Location as the
// same regional /saml/assertion/ URL. All host and app data here are synthetic.
const issuer =
  'https://portal.sso.eu-central-1.example.org/saml/assertion/fixture';
const cert = readFileSync(
  new URL('./support/fixtures/TEST-ONLY-saml-cert.pem', import.meta.url),
  'utf8',
);
const der = new X509Certificate(cert).raw;
const base64 = der.toString('base64');
const declaration = '<?xml version="1.0" encoding="UTF-8"?>';
const wrapped = (value: string) =>
  value.match(/.{1,64}/g)?.join('\n          ');
const certificate = (value: string) =>
  `<ds:X509Certificate>${value}</ds:X509Certificate>`;
const keyInfo = (value: string) =>
  `<ds:KeyInfo xmlns:ds="${ds}"><ds:X509Data>${value}</ds:X509Data></ds:KeyInfo>`;
const key = (value = base64, use: string | null = 'signing') =>
  `<KeyDescriptor${use === null ? '' : ` use="${use}"`}>${keyInfo(certificate(`\n          ${wrapped(value)}\n        `))}</KeyDescriptor>`;
const service = (binding: string, location: string | null = issuer) =>
  `<SingleSignOnService Binding="${binding}"${location === null ? '' : ` Location="${location}"`}/>`;
const role = (body: string, protocols = protocol) =>
  `<IDPSSODescriptor WantAuthnRequestsSigned="false" protocolSupportEnumeration="${protocols}">${body}</IDPSSODescriptor>`;
const metadata = (body: string, entity = issuer) =>
  `${declaration}\n<EntityDescriptor xmlns="${md}" entityID="${entity}">${body}</EntityDescriptor>`;
const services = `${service(post)}\n    ${service(redirect)}`;
const xml = metadata(
  role(`
    ${key()}
    <NameIDFormat>urn:oasis:names:tc:SAML:1.1:nameid-format:unspecified</NameIDFormat>
    ${services}
  `),
);
const record = {
  registeredAcsUrl: acs,
  subjectAttribute: subject,
  idpMetadataXml: xml,
};
const bytes = (overrides: Record<string, unknown> = {}) =>
  Buffer.from(JSON.stringify({ ...record, ...overrides }));
const withXml = (idpMetadataXml: string) => bytes({ idpMetadataXml });

test('reads a synthetic Identity Center descriptor advertising POST and Redirect', () => {
  expect(parsePortalSamlInput(new Uint8Array(bytes()), hostname)).toEqual({
    registeredAcsUrl: acs,
    subjectAttribute: subject,
    issuer,
    entryPoint: issuer,
    signingCertificates: [cert],
  });
});

test('keeps the exact registered ACS for the supplied custom hostname', () => {
  const registeredAcsUrl = 'https://portal.example.org/auth/saml/acs';
  expect(
    parsePortalSamlInput(bytes({ registeredAcsUrl }), 'portal.example.org')
      ?.registeredAcsUrl,
  ).toBe(registeredAcsUrl);
  expect(() =>
    parsePortalSamlInput(bytes({ registeredAcsUrl }), hostname),
  ).toThrow();
});

test('distinguishes omitted bytes from any present empty record', () => {
  expect(parsePortalSamlInput(undefined, hostname)).toBeUndefined();
  expect(() => parsePortalSamlInput(new Uint8Array(), hostname)).toThrow();
});

const rejected = (input: Uint8Array, host = hostname) =>
  expect(() => parsePortalSamlInput(input, host)).toThrow(
    /^Invalid approved portal SAML input$/,
  );

test.each([
  'DFixture.cloudfront.net',
  'd123.cloudfront.net.',
  'not-generated.cloudfront.net',
  'a.d123.cloudfront.net',
  'portal.example.org:443',
  '*.example.org',
  'portal.example.org\n',
  '127.0.0.1',
  '0x7f.0.0.1',
  `${'a'.repeat(64)}.example.org`,
])('rejects noncanonical hostname %j even if ACS echoes it', (host) => {
  rejected(bytes({ registeredAcsUrl: `https://${host}/auth/saml/acs` }), host);
});

test.each([
  acs.replace('https:', 'http:'),
  acs.replace(hostname, hostname.toUpperCase()),
  acs.replace(hostname, `${hostname}:443`),
  `${acs}/`,
  `${acs}?`,
  `${acs}#`,
  `${acs}\n`,
  acs.replace('/auth/', '/other/../auth/'),
])('requires an exact ACS, not an equivalent URL: %j', (registeredAcsUrl) => {
  rejected(bytes({ registeredAcsUrl }));
});

test.each([
  { subjectAttribute: '9name' },
  { subjectAttribute: 'Name\n' },
  { subjectAttribute: 'x'.repeat(129) },
  { subjectAttribute: undefined },
  { registeredAcsUrl: null },
  { idpMetadataXml: false },
  { issuer: 'unapproved' },
])(
  'rejects an invalid, missing or unapproved configuration field: %j',
  (item) => {
    rejected(bytes(item));
  },
);

test.each(['{', 'null', '[]', 'true', '{}', '{"__proto__":{}}'])(
  'rejects malformed or non-record JSON: %j',
  (input) => rejected(Buffer.from(input)),
);

test.each([
  'registeredAcsUrl',
  'subjectAttribute',
  'idpMetadataXml',
  'subjectAttribut\\u0065',
])('rejects duplicate JSON key %s before last-value selection', (keyName) =>
  rejected(Buffer.from(`{"${keyName}":"canary",${bytes().subarray(1)}`)),
);

test('does not count escaped key-like XML text as JSON declarations', () => {
  const decorated = xml.replace(
    '<NameIDFormat>',
    '<!-- "registeredAcsUrl": "different" -->\n    <NameIDFormat>',
  );
  expect(
    parsePortalSamlInput(withXml(decorated), hostname)?.registeredAcsUrl,
  ).toBe(acs);
});

test('rejects malformed UTF-8, a JSON BOM, and oversized UTF-8 JSON', () => {
  rejected(Buffer.concat([Buffer.of(0xef, 0xbb, 0xbf), bytes()]));
  rejected(
    Buffer.concat([bytes().subarray(0, -1), Buffer.of(0xc0, 0x80, 0x7d)]),
  );
  rejected(Buffer.concat([Buffer.alloc(128 * 1024, 0x20), bytes()]));
});

test.each([
  ['UTF-16 declaration', xml.replace('UTF-8', 'UTF-16')],
  ['XML 1.1 declaration', xml.replace('1.0', '1.1')],
  ['duplicate declaration', `${declaration}${xml}`],
  ['UTF-8 XML BOM', `\uFEFF${xml}`],
  ['unpaired surrogate', xml.replace('<NameIDFormat>', '<NameIDFormat>\ud800')],
  [
    'oversized UTF-8 XML',
    xml.replace(
      '<NameIDFormat>',
      `<!--${'é'.repeat(32 * 1024)}--><NameIDFormat>`,
    ),
  ],
  ['unquoted attribute', xml.replace('use="signing"', 'use=signing')],
  [
    'repeat attribute',
    xml.replace('use="signing"', 'use="signing" use="encryption"'),
  ],
  [
    'duplicate namespace declaration',
    xml.replace(`xmlns="${md}"`, `xmlns="${md}" xmlns="urn:wrong"`),
  ],
  ['undeclared prefix', xml.replace('xmlns:ds=', 'xmlns:other=')],
  [
    'duplicate expanded attribute',
    xml.replace(
      'use="signing"',
      'xmlns:a="urn:other" xmlns:b="urn:other" a:use="signing" b:use="signing"',
    ),
  ],
  ['unbound entity', xml.replace('<NameIDFormat>', '<NameIDFormat>&canary;')],
  [
    'external DTD',
    xml.replace(
      declaration,
      `${declaration}\n<!DOCTYPE EntityDescriptor SYSTEM "https://metadata.example.org/no-fetch">`,
    ),
  ],
  [
    'internal entity',
    xml.replace(
      declaration,
      `${declaration}\n<!DOCTYPE EntityDescriptor [<!ENTITY canary "never">]>`,
    ),
  ],
  ['multiple roots', `${xml}<other/>`],
  ['trailing garbage', `${xml}not-xml`],
])(
  'rejects %s without logging source or parser diagnostics',
  (_name, input) => {
    const warning = vi.spyOn(console, 'warn');
    const error = vi.spyOn(console, 'error');
    try {
      rejected(withXml(input));
      expect(warning).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
    } finally {
      warning.mockRestore();
      error.mockRestore();
    }
  },
);

test.each([
  [
    'wrapped entity',
    `<EntitiesDescriptor xmlns="${md}">${xml.slice(declaration.length)}</EntitiesDescriptor>`,
  ],
  ['wrong entity namespace', xml.replace(md, 'urn:wrong')],
  [
    'wrong role namespace',
    metadata(
      role(`${key()}${services}`).replace(
        '<IDPSSODescriptor ',
        '<IDPSSODescriptor xmlns="urn:wrong" ',
      ),
    ),
  ],
  [
    'wrapper around role',
    metadata(`<Extensions>${role(`${key()}${services}`)}</Extensions>`),
  ],
  [
    'repeated role',
    metadata(role(`${key()}${services}`) + role(`${key()}${services}`)),
  ],
  [
    'lookalike role',
    metadata(
      role(`${key()}${services}`) + '<IDPSSODescriptor xmlns="urn:wrong"/>',
    ),
  ],
  [
    'no SAML 2.0 support',
    metadata(role(`${key()}${services}`, `${protocol}-not-saml`)),
  ],
  [
    'lookalike entityID',
    xml.replace('entityID=', 'xmlns:a="urn:other" a:entityID='),
  ],
  [
    'shadowed entityID',
    xml.replace(
      'entityID=',
      'xmlns:a="urn:other" a:entityID="canary" entityID=',
    ),
  ],
  ['only POST', metadata(role(`${key()}${service(post)}`))],
  [
    'POST login and Redirect logout only',
    metadata(
      role(
        `${key()}<SingleLogoutService Binding="${redirect}" Location="https://logout.example.org/saml/logout"/>${service(post)}`,
      ),
    ),
  ],
  [
    'two Redirect endpoints',
    metadata(role(`${key()}${services}${service(redirect)}`)),
  ],
  [
    'missing Redirect Location',
    metadata(role(`${key()}${service(post)}${service(redirect, null)}`)),
  ],
  [
    'relative Redirect Location and xml:base',
    metadata(
      role(`${key()}${service(post)}${service(redirect, '/sso')}`),
    ).replace('entityID=', 'xml:base="https://metadata.example.org" entityID='),
  ],
  [
    'wrong Redirect namespace',
    metadata(
      role(
        `${key()}${service(post)}${service(redirect).replace('<SingleSignOnService ', '<SingleSignOnService xmlns="urn:wrong" ')}`,
      ),
    ),
  ],
  [
    'foreign Location attribute',
    xml.replace(
      `Binding="${redirect}" Location=`,
      `Binding="${redirect}" xmlns:a="urn:other" a:Location=`,
    ),
  ],
])(
  'rejects %s instead of inferring IdP identity or endpoint',
  (_name, input) => {
    rejected(withXml(input));
  },
);

test('selects the actual Redirect Location, independent of issuer and POST', () => {
  const entryPoint = 'https://login.example.org/saml/assertion/redirect';
  const input = metadata(
    role(
      `${key()}${service(post, 'https://post.example.org/login')}${service(redirect, entryPoint)}`,
    ),
  );
  expect(parsePortalSamlInput(withXml(input), hostname)).toMatchObject({
    issuer,
    entryPoint,
  });
});

test('denies an XHTML CSS diagnostic in metadata without forwarding it to the console', () => {
  // The malformed authority cannot resolve or trigger an outbound request.
  const extension = `<Extensions><style xmlns="http://www.w3.org/1999/xhtml">@import "https://[saml-css-canary";</style></Extensions>`;
  const input = withXml(metadata(`${extension}${role(`${key()}${services}`)}`));
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    expect
      .soft(() => parsePortalSamlInput(input, hostname))
      .toThrow(/^Invalid approved portal SAML input$/);
    expect.soft(warn).not.toHaveBeenCalled();
    expect(error.mock.calls).toHaveLength(0);
  } finally {
    warn.mockRestore();
    error.mockRestore();
  }
});

test('keeps a distinct Redirect path on the issuer host and ignores Redirect logout', () => {
  const entryPoint =
    'https://portal.sso.eu-central-1.example.org/saml/redirect/fixture';
  const logout =
    'https://portal.sso.eu-central-1.example.org/saml/logout/fixture';
  const input = metadata(
    role(
      `${key()}<SingleLogoutService Binding="${redirect}" Location="${logout}"/>${service(post)}${service(redirect, entryPoint)}`,
    ),
  );
  expect(parsePortalSamlInput(withXml(input), hostname)).toMatchObject({
    issuer,
    entryPoint,
  });
});

test('accepts exact URN issuer and namespace-qualified metadata aliases', () => {
  const entity = 'urn:test-idp:Fixture-01';
  const aliases = metadata(
    role(`${key()}${services}`, `urn:example:another-protocol ${protocol}`),
    entity,
  )
    .replace(`xmlns="${md}"`, `xmlns:m="${md}"`)
    .replace(
      /(<\/?)(EntityDescriptor|IDPSSODescriptor|KeyDescriptor|SingleSignOnService)\b/g,
      '$1m:$2',
    );
  expect(parsePortalSamlInput(withXml(aliases), hostname)?.issuer).toBe(entity);
});

test.each([
  'http://login.example.org/sso',
  'https://USER:password@login.example.org/sso',
  'https://login.example.org:443/sso',
  'https://login.example.org:444/sso',
  'https://LOGIN.example.org/sso',
  'https://login.example.org/a/../sso',
  'https://login.example.org/sso?',
  'https://login.example.org/sso#',
  'https://login.example.org/sso?x=1',
  'https://login.example.org/sso#fragment',
  'https://login.example.org/sso&#xA;',
  'https://login.example.org/with space',
  `https://login.example.org/${'a'.repeat(512)}`,
])('rejects unsafe, nonexact or oversized HTTPS values: %j', (url) => {
  rejected(withXml(metadata(role(`${key()}${service(redirect, url)}`))));
  rejected(withXml(metadata(role(`${key()}${services}`), url)));
});

test.each([
  '',
  'https://',
  'urn:',
  'urn:onlyNamespace',
  'urn:test:%invalid',
  'urn:test:space here',
])('rejects an unsupported issuer: %j', (entity) =>
  rejected(withXml(metadata(role(`${key()}${services}`), entity))),
);

test('ignores explicit encryption keys and accepts an inline unspecified-use key', () => {
  expect(
    parsePortalSamlInput(
      withXml(
        metadata(
          role(`${key('AAAA', 'encryption')}${key(base64, null)}${services}`),
        ),
      ),
      hostname,
    )?.signingCertificates,
  ).toEqual([cert]);
});

test.each([
  ['explicit encryption only', key(base64, 'encryption')],
  ['unsupported use', key(base64, 'Signing')],
  ['same cert twice', key() + key(base64, null)],
  [
    'multiple certs in one descriptor',
    `<KeyDescriptor>${keyInfo(certificate(base64) + certificate(base64))}</KeyDescriptor>`,
  ],
  [
    'metadata Signature key',
    `<ds:Signature xmlns:ds="${ds}">${keyInfo(certificate(base64))}</ds:Signature>`,
  ],
  ['extensions key', `<Extensions>${key()}</Extensions>`],
  [
    'key reference',
    `<KeyDescriptor><ds:KeyInfo xmlns:ds="${ds}"><ds:RetrievalMethod URI="https://metadata.example.org/cert"/></ds:KeyInfo></KeyDescriptor>`,
  ],
  [
    'inline key mixed with reference',
    `<KeyDescriptor><ds:KeyInfo xmlns:ds="${ds}"><ds:RetrievalMethod URI="#cert"/><ds:X509Data>${certificate(base64)}</ds:X509Data></ds:KeyInfo></KeyDescriptor>`,
  ],
  ['wrong signature namespace', key().replace(ds, 'urn:wrong')],
  [
    'nested content in certificate text',
    `<KeyDescriptor>${keyInfo(certificate(`<unexpected/>${base64}`))}</KeyDescriptor>`,
  ],
])('rejects %s as signing material', (_name, keys) => {
  rejected(withXml(metadata(role(`${keys}${services}`))));
});

test.each([
  'AQIDBA==',
  `${base64}=`,
  Buffer.from(cert).toString('base64'),
  Buffer.concat([der, Buffer.of(0)]).toString('base64'),
  Buffer.concat([
    Buffer.of(0x30, 0x80),
    der.subarray(4),
    Buffer.of(0, 0),
  ]).toString('base64'),
  readFileSync(
    new URL('./support/fixtures/TEST-ONLY-saml-key.pem', import.meta.url),
    'utf8',
  ).replace(/-----[^-]+-----|\s/g, ''),
])(
  'rejects malformed, private or non-DER certificate %#: redacted',
  (value) => {
    rejected(withXml(metadata(role(`${key(value)}${services}`))));
  },
);

test.each([
  'indefinite TBSCertificate length',
  'overlong TBSCertificate length',
  'overlong version field tag',
])('rejects nested BER framing: %s', (mutation) => {
  // Leave the outer SEQUENCE canonical, so checking only its length won't
  // detect a noncanonical header in the nested TBSCertificate SEQUENCE.
  expect(der.subarray(0, 9).toString('hex')).toBe('3082034130820229a0');
  const tbsEnd = 8 + der.readUInt16BE(6);
  let tbs: Buffer;
  if (mutation === 'indefinite TBSCertificate length') {
    tbs = Buffer.concat([
      Buffer.of(0x30, 0x80),
      der.subarray(8, tbsEnd),
      Buffer.of(0, 0),
    ]);
  } else if (mutation === 'overlong TBSCertificate length') {
    tbs = Buffer.concat([Buffer.of(0x30, 0x83, 0), der.subarray(6, tbsEnd)]);
  } else {
    tbs = Buffer.concat([
      der.subarray(4, 8),
      Buffer.of(0xbf, 0),
      der.subarray(9, tbsEnd),
    ]);
    tbs.writeUInt16BE(tbs.length - 4, 2);
  }
  const mutated = Buffer.concat([
    der.subarray(0, 4),
    tbs,
    der.subarray(tbsEnd),
  ]);
  mutated.writeUInt16BE(mutated.length - 4, 2);
  rejected(
    withXml(metadata(role(`${key(mutated.toString('base64'))}${services}`))),
  );
});

// Additional locally generated public certificates only; no Identity Center
// metadata, deployment IDs or associated private keys are used as fixtures.
const rotation = `
MIIDSTCCAjGgAwIBAgIUAm1kRdZWu9HundCrL1M3Wjxw/bUwDQYJKoZIhvcNAQEL
BQAwNDEyMDAGA1UEAwwpT2ZmbGluZSBTQU1MIFJvdGF0aW9uIEZpeHR1cmUgTmV2
ZXIgVHJ1c3QwHhcNMjYxMjMxMDQwNjIxWhcNMjcxMjMxMDQwNjIxWjA0MTIwMAYD
VQQDDClPZmZsaW5lIFNBTUwgUm90YXRpb24gRml4dHVyZSBOZXZlciBUcnVzdDCC
ASIwDQYJKoZIhvcNAQEBBQADggEPADCCAQoCggEBAN7yUsJ+aPrt7OhnffUHojlZ
GHtl604IDYyhFbJR42/Yy+/Q5eU8KHEBszliM7wV54GplyO9Te67zXI6HUmw04Nv
QEQ28YK/t4vyPC1R7XEQODlhzSftkGPd2kubZsLmK/YgSc3MEJDePL1f4WcbMvp2
Ngmf/55K2vx55XIeSScC/RqqlMmLgVAw2sG9SPOG4dRuxKDgYcB9eOBOZtymT+P6
8iidzJxOFNulUB8M6cY7yHiimdvy4Px39FIRkwkiNNdOyYkU+EzmfVP8hLz8RcEg
9ePVIvv4O9jSfxIkXs2PehkEIEMWjfcNdBNmmTA6aTI+OXp28JQC5TOcdjTKYq8C
AwEAAaNTMFEwHQYDVR0OBBYEFI3gyiM8lDph2/v+MFMOpW1+5L4vMB8GA1UdIwQY
MBaAFI3gyiM8lDph2/v+MFMOpW1+5L4vMA8GA1UdEwEB/wQFMAMBAf8wDQYJKoZI
hvcNAQELBQADggEBAKp6lWI/IWzSieithruuW+P5IkT4HdZ6aZC76DT9XC9Jyp+B
0tgrWv53CKitQ0ry0TJA58VMjLV7NIqvu2YvmZZFtHvXcsjT9Vq8ypgWNkFbNnH7
yeNqWRPj2hisLXNqE3ME0YBwYcWOlIoc12SUK+Pvw6t1xXcfHSMCbqJNYur71Zsy
TcsNdbk4Fg2Z8uCVOYJojavCJelq7NelEhxPYaNXEorIi2syzRkooklXzoGCyhdU
yK/FebF89w/EP44oB8KbGChgOtxFec8ddxYgA01n57i21p202y6TqgPZqwdFowWo
izi2EGegx6iziHEp4KfdhIrCL2KhrwmaPk5+iRY=
`.replace(/\s/g, '');
const extra = `
MIIBrjCCAVOgAwIBAgIURwI+RXcoSFzh9hCcCUrLE6JeMJUwCgYIKoZIzj0EAwIw
LDEqMCgGA1UEAwwhT2ZmbGluZSBFeHRyYSBGaXh0dXJlIE5ldmVyIFRydXN0MB4X
DTI2MTIzMTA0MDgyNloXDTI3MTIzMTA0MDgyNlowLDEqMCgGA1UEAwwhT2ZmbGlu
ZSBFeHRyYSBGaXh0dXJlIE5ldmVyIFRydXN0MFkwEwYHKoZIzj0CAQYIKoZIzj0D
AQcDQgAEDM4Qb7oc3gaVJJrLUAdYfTLgBqY68z/Qm3YujozcWrFMB7XeXxn6DUnL
c8Td+K1qmtrrR1YRK5ZeIxxFj8PpOaNTMFEwHQYDVR0OBBYEFOGVxv/7Vl1vTx1i
Xh++wYA0HPQhMB8GA1UdIwQYMBaAFOGVxv/7Vl1vTx1iXh++wYA0HPQhMA8GA1Ud
EwEB/wQFMAMBAf8wCgYIKoZIzj0EAwIDSQAwRgIhAPPxlf1FTMCbjWV7YoUoR6G0
Nvc18hjH64q8LO8JzaVXAiEAyrsOWuwMpNp6AmJ2hVg+aBMUvkKPc3902g/S746A
TTU=
`.replace(/\s/g, '');
const large = `
MIIFQzCCAyugAwIBAgIUHIAIrxQZeFi5qF33asAoKza4xuowDQYJKoZIhvcNAQEL
BQAwMTEvMC0GA1UEAwwmT2ZmbGluZSBTQU1MIExhcmdlIEZpeHR1cmUgTmV2ZXIg
VHJ1c3QwHhcNMjYxMjMxMDQwNjIyWhcNMjcxMjMxMDQwNjIyWjAxMS8wLQYDVQQD
DCZPZmZsaW5lIFNBTUwgTGFyZ2UgRml4dHVyZSBOZXZlciBUcnVzdDCCAiIwDQYJ
KoZIhvcNAQEBBQADggIPADCCAgoCggIBAMLaAvTcamCvxXgu3hsMRZgl221bXZN1
9ZFdsDJ5ZfcTNgKbPDWdxqPsKhMJ/EDugb5o8hlYgmIxUatkUYpj7BLrjpyaPlPf
PJi2rkGUlMmmcL7ytYOEQuA9sQFfn5KGC+lFCMvgxIErYW5fMjD6k6LaXmVkrjcj
BmvzN4dS/1GEiLh4KO1Sm45XfmuF5qG2idQU++agdW2vNOaOq3bCdsq3B31xPek9
FP1DtNy3iaA6hTjDuZ38JBEKTcU2RHaVwe6s40/e6FdMLwFrzkReUUpQYe1xCroc
2r1wAijmuAK5k7dg/thi/JEJE6RyouECzP4BynBBFJhLPDkktJA44ooX8zq0PYAA
vVHuNP0KYgkr6tdwBZN5q5eTBXuH5BDlIezaxcXZw+1+G3Wtl/tW9IHBGSvf6G47
ccdniM4Ak+PG+FuRbbI8vDEVhgJoAh7NYjmrA2n3lkDZQpQjpUtouAyrxE2kigNV
SxlqkfZknpzhAoqiXs6diBY03C/fV23q8YmPAKjTMwhkxRrxHPxmiYnQJ46woEgU
5LrMpecCd86yKpx1er9vQ2iOqFRTekXdUYNKb/ESXtNyNECvoVRwfKFxiIIYdjfn
tAwxeG8mhx/xNKkVrVIEzlTwV9OXA7B4QaDdQpqAtLwKp61/8cHB9gTcJLWM3z/E
yfjgt7ZraFejAgMBAAGjUzBRMB0GA1UdDgQWBBQG2GWrBbESOj64sXZe02oD7Jub
WzAfBgNVHSMEGDAWgBQG2GWrBbESOj64sXZe02oD7JubWzAPBgNVHRMBAf8EBTAD
AQH/MA0GCSqGSIb3DQEBCwUAA4ICAQCz1LnNH54PEY8vDMAhKYznvu4/lvYXSY/U
2cuXevqgXGrXW9gfY76WnvPkVoF3hd49q3ywmD09UYZTP6gOf7GrGfqi9JiihG5Y
G+OPIpfmASwQF9OQzd3SYhHly0/d+v2AFnGsT9VT8+5Imoz4A09NUe89Qiz3WwHb
3v87mIpHPnBYBheKfNmShgQgROWXWhPJ4TGwrz3r4fvjr0jKkk2Q4Wtg2Xc55Kre
qdaTINRvAz1ctbue8Mc4Yq8pXVlt2hPZX2l6E0q6X+JDeSEL05ZkpWJT33VA+zgc
DcZSSswuslXIcQu9cohK+jPoq7WK3V/wNTrXbcDj7vdX5MklfdegA0CM2rcp6pFC
r/Gbe3Bi+3BI2f2JrHcDW7NybpngKm/CC7p8Vp60WKSwm72KUV5UW/PdGJTGnFly
LFgABBgpPGvjZdE9519QJZ4cL7QO7tOHJebQc841fYt0lN3XWvk33dcKjUcCu/qj
FsR63G8zpBK9J96Z67A6YMk/KP8WGpm2GTZ2fN7IaY//Bjw1zQL7MI8CfXa5nzgL
xmk0ray5qJ1JfZv3S65CK7DVMS0BfbkeqEEGXaeIyyp9TMdzY60pJtXu+5pB0g4Z
sD1fPllakWcsxXjVxmEVki2b/O17t0p5P2BHUhIdxvhfp4Wa/VIeoK5jjxS6W16r
TAcgJmNemg==
`.replace(/\s/g, '');

test('returns two distinct certificate bodies in metadata order for rotation', () => {
  const input = withXml(
    metadata(role(`${key(rotation, null)}${key()}${services}`)),
  );
  const result = parsePortalSamlInput(input, hostname);
  expect(
    result?.signingCertificates.map((pem) =>
      new X509Certificate(pem).raw.toString('base64'),
    ),
  ).toEqual([rotation, base64]);
});

test('rejects three distinct signing certificates even within the encoded size budget', () => {
  expect([base64, rotation, extra].join(',').length).toBeLessThan(2900);
  rejected(
    withXml(metadata(role(`${key()}${key(rotation)}${key(extra)}${services}`))),
  );
});

test('enforces the combined base64 DER parameter budget, including the separator', () => {
  expect([base64, large].join(',').length).toBeGreaterThan(2900);
  expect(
    parsePortalSamlInput(
      withXml(metadata(role(`${key(large)}${services}`))),
      hostname,
    )?.signingCertificates,
  ).toHaveLength(1);
  rejected(withXml(metadata(role(`${key()}${key(large)}${services}`))));
});

test('rejects noncanonical base64 pad bits even when they decode to the same DER', () => {
  const noncanonical = rotation.replace(/Y=$/, 'Z=');
  expect(noncanonical).not.toBe(rotation);
  expect(Buffer.from(noncanonical, 'base64')).toEqual(
    Buffer.from(rotation, 'base64'),
  );
  rejected(withXml(metadata(role(`${key(noncanonical)}${services}`))));
});
