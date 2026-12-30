import { expect, it } from 'vitest';
import { startSamlRequest, verifySamlResponse } from '../auth/saml.js';
import { acs, audience, origin } from './support/auth-fixtures.js';
import {
  authnRequest,
  entryPoint,
  samlBinding,
  signedResponse,
} from './support/saml-fixture.js';

async function started() {
  const login = await startSamlRequest(
    samlBinding,
    audience,
    origin,
    'a'.repeat(43),
  );
  return {
    ...login,
    verify: (response: string) =>
      verifySamlResponse(samlBinding, audience, login.request, response),
  };
}

it('generates an SP request with independent pins and accepts a signed, exact, correlated response', async () => {
  const { location, request, verify } = await started();
  expect(location.startsWith(`${entryPoint}?`)).toBe(true);
  const xml = authnRequest(location);
  expect(xml.getAttribute('Destination')).toBe(entryPoint);
  expect(xml.getAttribute('AssertionConsumerServiceURL')).toBe(acs);
  expect(xml.getAttribute('ID')).toBe(request.requestId);
  expect(
    xml
      .getElementsByTagNameNS('urn:oasis:names:tc:SAML:2.0:assertion', 'Issuer')
      .item(0)?.textContent,
  ).toBe(audience);
  await expect(
    verify(signedResponse(request.requestId, { assertionId: '_synthetic-id' })),
  ).resolves.toEqual({
    assertionId: '_synthetic-id',
    signedSubject: 'directory-handle',
  });
});

it.each([
  { issuer: 'https://untrusted.example.org/issuer' },
  { audience: 'urn:other-install' },
  { dest: 'https://another.example.org/auth/saml/acs' },
  { dest: 'https://forge.example.com:443/auth/saml/acs' },
  { recipient: 'https://another.example.org/auth/saml/acs' },
  { recipient: '' },
  { subjectRequestId: '_another' },
  {
    attributes: [
      '<saml:AttributeValue>first</saml:AttributeValue>',
      '<saml:AttributeValue>second</saml:AttributeValue>',
    ],
  },
  {
    attributes: [
      '<saml:AttributeValue>first</saml:AttributeValue><saml:AttributeValue>second</saml:AttributeValue>',
    ],
  },
  { attributes: [] },
  { sign: 'none' as const },
])('rejects an invalid response (%o)', async (options) => {
  const { request, verify } = await started();
  await expect(
    verify(signedResponse(request.requestId, options)),
  ).rejects.toThrow();
});

const pinnedAudience = `<saml:Audience>${audience}</saml:Audience>`;
const restriction = (children: string) =>
  `<saml:AudienceRestriction>${children}</saml:AudienceRestriction>`;

it.each([
  [
    'wrong restriction namespace',
    `<fixture:AudienceRestriction xmlns:fixture="urn:fixture:other">${pinnedAudience}</fixture:AudienceRestriction>`,
  ],
  [
    'wrong audience namespace',
    restriction(
      `<fixture:Audience xmlns:fixture="urn:fixture:other">${audience}</fixture:Audience>`,
    ),
  ],
  [
    'mixed audience namespaces',
    restriction(
      `${pinnedAudience}<fixture:Audience xmlns:fixture="urn:fixture:other">urn:fixture:other</fixture:Audience>`,
    ),
  ],
  ['missing restrictions', ''],
  [
    'empty restriction after a valid restriction',
    restriction(pinnedAudience) + restriction(''),
  ],
  [
    'empty audience after a valid audience',
    restriction(`${pinnedAudience}<saml:Audience/>`),
  ],
  [
    'audience with a nested element',
    restriction(`<saml:Audience>${audience}<saml:Audience/></saml:Audience>`),
  ],
  [
    'padded audience',
    restriction(`<saml:Audience> ${audience} </saml:Audience>`),
  ],
  [
    'restriction without the pin after a valid restriction',
    restriction(pinnedAudience) +
      restriction('<saml:Audience>urn:fixture:other</saml:Audience>'),
  ],
])(
  'rejects a signed fixture with %s',
  async (_reason, audienceRestrictions) => {
    const { request, verify } = await started();
    await expect(
      verify(signedResponse(request.requestId, { audienceRestrictions })),
    ).rejects.toThrow();
  },
);

it('accepts multiple legitimate audiences and restrictions when each restriction includes the exact pin', async () => {
  const { request, verify } = await started();
  const audienceRestrictions =
    restriction(
      `<saml:Audience>urn:fixture:other</saml:Audience>${pinnedAudience}`,
    ) +
    `<AudienceRestriction xmlns="urn:oasis:names:tc:SAML:2.0:assertion"><Audience>${audience}</Audience></AudienceRestriction>`;
  await expect(
    verify(signedResponse(request.requestId, { audienceRestrictions })),
  ).resolves.toMatchObject({ signedSubject: 'directory-handle' });
});

it('rejects an expired assertion, an unbounded assertion and a response to another request', async () => {
  const { request, verify } = await started();
  await expect(
    verify(
      signedResponse(request.requestId, { timestamp: Date.now() - 180000 }),
    ),
  ).rejects.toThrow();
  await expect(
    verify(signedResponse(request.requestId, { validFor: 86400000 })),
  ).rejects.toThrow();
  await expect(
    verify(signedResponse((await started()).request.requestId)),
  ).rejects.toThrow();
});
