import { X509Certificate } from 'node:crypto';
import { createRequire } from 'node:module';
import { portalConfigSchema } from '../../lib/config/portal.js';
import type { PortalSamlBinding } from '../../lib/portal/contracts.js';
import { ACS_PATH, samlSubjectPattern } from '../auth/saml.js';

// Use the installed nested jsdom XML parser (strict XML with namespaces).
// Its types are not installed; expose only the DOM surface used here.
type XmlConsole = {
  on(event: 'jsdomError' | 'warn' | 'error', listener: () => void): unknown;
};
const { JSDOM, VirtualConsole } = createRequire(import.meta.url)('jsdom') as {
  JSDOM: new (
    xml: string,
    options: { contentType: 'application/xml'; virtualConsole: XmlConsole },
  ) => {
    window: { document: Document; close(): void };
  };
  VirtualConsole: new () => XmlConsole;
};

const MAX_JSON_BYTES = 128 * 1024;
const MAX_XML_BYTES = 64 * 1024;
const MAX_CERTS_PARAMETER = 2900;
const MAX_CERT_FRAME_DEPTH = 16;
const METADATA = 'urn:oasis:names:tc:SAML:2.0:metadata';
const SIGNATURE = 'http://www.w3.org/2000/09/xmldsig#';
const PROTOCOL = 'urn:oasis:names:tc:SAML:2.0:protocol';
const REDIRECT = 'urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect';
const XML = 'http://www.w3.org/XML/1998/namespace';
const XMLNS = 'http://www.w3.org/2000/xmlns/';
const customHostname = portalConfigSchema.unwrap().options[1].shape.hostname;
const subjectPattern = new RegExp(samlSubjectPattern, 'u');

function deny(): never {
  throw new Error('Invalid approved portal SAML input');
}

function canonicalHostname(hostname: string): boolean {
  if (hostname !== hostname.toLowerCase()) return false;
  if (hostname === 'cloudfront.net' || hostname.endsWith('.cloudfront.net')) {
    return /^d[a-z0-9]{1,62}\.cloudfront\.net$/u.test(hostname);
  }
  return customHostname.safeParse(hostname).success;
}

function readRecord(bytes: Uint8Array) {
  if (bytes.byteLength > MAX_JSON_BYTES) deny();
  const json = new TextDecoder('utf-8', {
    fatal: true,
    ignoreBOM: true,
  }).decode(bytes);
  const record: unknown = JSON.parse(json);
  if (
    record === null ||
    typeof record !== 'object' ||
    !('registeredAcsUrl' in record) ||
    typeof record.registeredAcsUrl !== 'string' ||
    !('subjectAttribute' in record) ||
    typeof record.subjectAttribute !== 'string' ||
    !('idpMetadataXml' in record) ||
    typeof record.idpMetadataXml !== 'string' ||
    Object.keys(record).length !== 3
  ) {
    deny();
  }
  // JSON.parse validates the grammar but discards duplicate keys. Scan whole
  // string tokens in the already-valid JSON and count only those followed by
  // a colon. Exactly three known string fields must mean three declarations,
  // including when a duplicate name uses a JSON escape.
  const declarations = json.matchAll(/"(?:[^"\\]|\\.)*"[ \t\r\n]*(:)?/gu);
  let keys = 0;
  for (const [, colon] of declarations) if (colon) keys++;
  if (keys !== 3) deny();
  const { registeredAcsUrl, subjectAttribute, idpMetadataXml } = record;
  return { registeredAcsUrl, subjectAttribute, idpMetadataXml };
}

function exactHttps(value: string, maxLength: number): boolean {
  if (
    value.length > maxLength ||
    !value.startsWith('https://') ||
    !/^[!-~]+$/u.test(value) ||
    /[?#\\]|%(?![0-9a-f]{2})/iu.test(value)
  ) {
    return false;
  }
  const url = new URL(value);
  return url.href === value && !url.username && !url.password && !url.port;
}

function supportedIssuer(value: string): boolean {
  return (
    /^(?:https:\/\/|urn:)[!-~]{1,512}$/u.test(value) &&
    (value.startsWith('https://')
      ? exactHttps(value, 520)
      : /^urn:[a-z0-9][a-z0-9-]{0,30}[a-z0-9]:(?:[a-z0-9._~!$&'()*+,;=:@/-]|%[a-f0-9]{2})+$/iu.test(
          value,
        ))
  );
}

function namedChildren(parent: Element, namespace: string, name: string) {
  const matches = Array.from(parent.children).filter(
    (child) => child.localName === name,
  );
  if (matches.some((child) => child.namespaceURI !== namespace)) deny();
  return matches;
}

function only<T>(matches: readonly T[]): T {
  if (matches.length !== 1) deny();
  return matches[0];
}

function attribute(element: Element, name: string): string | undefined {
  if (
    Array.from(element.attributes).some(
      (attr) =>
        attr.localName === name &&
        attr.namespaceURI &&
        attr.namespaceURI !== XMLNS,
    )
  ) {
    deny();
  }
  return element.getAttributeNS(null, name) ?? undefined;
}

// Walk only ASN.1 tag/length framing, descending into constructed values.
// Node still interprets X.509; primitive payloads (including extension OCTET
// STRINGs) stay opaque, so this is not a full DER validator.
function certificateFrameEnd(
  bytes: Buffer,
  offset: number,
  limit: number,
  depth: number,
): number {
  if (depth >= MAX_CERT_FRAME_DEPTH || offset >= limit) deny();
  const tag = bytes[offset++];
  if (tag === 0 || tag === 0x20) deny(); // No end-of-contents marker.
  if ((tag & 0x1f) === 0x1f) {
    // The high-tag form cannot encode a low tag or start with a zero group.
    if (offset >= limit || bytes[offset] < 31 || bytes[offset] === 0x80) deny();
    let octet: number;
    do {
      if (offset >= limit) deny();
      octet = bytes[offset++];
    } while (octet & 0x80);
  }
  if (offset >= limit) deny();
  let length = bytes[offset++];
  if (length >= 0x80) {
    const width = length & 0x7f;
    // A certificate within the parameter budget needs at most two length bytes.
    if (
      width === 0 ||
      width > 2 ||
      offset + width > limit ||
      bytes[offset] === 0
    ) {
      deny();
    }
    length = 0;
    for (let i = 0; i < width; i++) length = length * 256 + bytes[offset++];
    if (length < 128) deny();
  }
  const end = offset + length;
  if (end > limit) deny();
  if (tag & 0x20) {
    while (offset < end)
      offset = certificateFrameEnd(bytes, offset, end, depth + 1);
  }
  return end;
}

function signingCertificates(role: Element): string[] {
  const encodings = new Set<string>();
  const certificates: string[] = [];
  let combinedLength = 0;
  for (const key of namedChildren(role, METADATA, 'KeyDescriptor')) {
    const use = attribute(key, 'use');
    if (use === 'encryption') continue;
    if ((use !== undefined && use !== 'signing') || certificates.length >= 2) {
      deny();
    }
    const info = only(namedChildren(key, SIGNATURE, 'KeyInfo'));
    if (
      key.children.length !==
      1 + namedChildren(key, METADATA, 'EncryptionMethod').length
    ) {
      deny();
    }
    const data = only(namedChildren(info, SIGNATURE, 'X509Data'));
    const leaf = only(namedChildren(data, SIGNATURE, 'X509Certificate'));
    if (
      info.children.length !== 1 ||
      data.children.length !== 1 ||
      Array.from(leaf.childNodes).some((node) => node.nodeType !== 3)
    ) {
      deny();
    }
    const encoded = (leaf.textContent ?? '').replace(/[ \t\r\n]/gu, '');
    combinedLength += encoded.length + (certificates.length ? 1 : 0);
    if (
      combinedLength > MAX_CERTS_PARAMETER ||
      !/^[A-Za-z0-9+/]+={0,2}$/u.test(encoded) ||
      encodings.has(encoded)
    ) {
      deny();
    }
    const der = Buffer.from(encoded, 'base64');
    if (der.toString('base64') !== encoded) deny();
    if (
      der[0] !== 0x30 ||
      certificateFrameEnd(der, 0, der.length, 0) !== der.length
    ) {
      deny();
    }
    const certificate = new X509Certificate(der);
    // Keep the byte round trip as an additional check, not proof of DER.
    if (!certificate.raw.equals(der)) deny();
    encodings.add(encoded);
    certificates.push(certificate.toString());
  }
  if (!certificates.length) deny();
  return certificates;
}

function readMetadata(xml: string) {
  if (
    Buffer.byteLength(xml, 'utf8') > MAX_XML_BYTES ||
    /[\uD800-\uDFFF]/u.test(xml) || // JSON escapes can produce lone surrogates.
    xml.startsWith('\uFEFF') ||
    /<!(?:DOCTYPE|ENTITY)\b/iu.test(xml)
  ) {
    deny();
  }
  const declaration = /^<\?xml(?=[ \t\r\n])[^?]*\?>/u.exec(xml)?.[0];
  if (declaration) {
    const encoding = /\bencoding\s*=\s*(['"])([^'"]*)\1/u.exec(
      declaration,
    )?.[2];
    if (
      !/\bversion\s*=\s*(?:"1\.0"|'1\.0')/u.test(declaration) ||
      (encoding !== undefined && encoding.toLowerCase() !== 'utf-8')
    ) {
      deny();
    }
  }

  // No script execution or resource loading options. Only parse these bytes.
  // jsdom's default console forwards diagnostics that can include input URLs.
  const virtualConsole = new VirtualConsole();
  let diagnostic = false;
  for (const event of ['jsdomError', 'warn', 'error'] as const) {
    virtualConsole.on(event, () => {
      diagnostic = true;
    });
  }
  const { window } = new JSDOM(xml, {
    contentType: 'application/xml',
    virtualConsole,
  });
  try {
    if (diagnostic) deny();
    const entity = window.document.documentElement;
    if (
      entity?.namespaceURI !== METADATA ||
      entity.localName !== 'EntityDescriptor'
    ) {
      deny();
    }
    const issuer = attribute(entity, 'entityID');
    if (issuer === undefined || !supportedIssuer(issuer)) deny();
    const role = only(namedChildren(entity, METADATA, 'IDPSSODescriptor'));
    if (
      !attribute(role, 'protocolSupportEnumeration')
        ?.split(/[ \t\r\n]+/u)
        .includes(PROTOCOL)
    ) {
      deny();
    }
    const endpoint = only(
      namedChildren(role, METADATA, 'SingleSignOnService').filter((service) => {
        const binding = attribute(service, 'Binding');
        if (!binding) deny();
        return binding === REDIRECT;
      }),
    );
    if (
      [entity, role, endpoint].some((element) =>
        element.hasAttributeNS(XML, 'base'),
      )
    )
      deny();
    const entryPoint = attribute(endpoint, 'Location');
    if (entryPoint === undefined || !exactHttps(entryPoint, 512)) deny();
    return {
      issuer,
      entryPoint,
      signingCertificates: signingCertificates(role),
    };
  } finally {
    window.close();
  }
}

/** Reads optional retained configuration already authenticated by the caller. */
export function parsePortalSamlInput(
  bytes: Uint8Array | undefined,
  expectedCanonicalHostname: string,
): PortalSamlBinding | undefined {
  if (bytes === undefined) return undefined;
  try {
    const { registeredAcsUrl, subjectAttribute, idpMetadataXml } =
      readRecord(bytes);
    if (
      !canonicalHostname(expectedCanonicalHostname) ||
      registeredAcsUrl !== `https://${expectedCanonicalHostname}${ACS_PATH}` ||
      !subjectPattern.test(subjectAttribute)
    ) {
      deny();
    }
    return {
      registeredAcsUrl,
      subjectAttribute,
      ...readMetadata(idpMetadataXml),
    };
  } catch {
    // Never propagate parser diagnostics or values from the approved record.
    deny();
  }
}
