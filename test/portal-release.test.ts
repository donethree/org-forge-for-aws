import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { PortalDeploymentBindings } from '../lib/portal/contracts.js';
import { verifyPortalRelease } from '../lib/portal/release.js';
import { assertPortalLambdaEnvironment } from '../lib/portal/lambda-environment.js';

const coordinates = { installationId: 'org-forge:111111111111:o-abc123', orgInfraAccountId: '222222222222', homeRegion: 'us-west-2' };
const revision = '0123456789abcdef0123456789abcdef01234567';
const expected = { ...coordinates, approvedRevision: revision, actualInputRevision: revision };
const customTemplates = {
  zone: 'templates/zone.json', certificate: 'templates/certificate.json', edgeStaged: 'templates/edge-staged.json',
  edgeActive: 'templates/edge-active.json', regionalCustom: 'templates/regional-custom.json',
};

function fixture() {
  const templates = {
    regionalClosed: 'templates/regional-closed.json', regionalBoundClosed: 'templates/regional-bound-closed.json',
    regionalPayerClosed: 'templates/regional-payer-closed.json',
    regionalDefault: 'templates/regional-default.json', edgeDefault: 'templates/edge-default.json',
    managementReaders: 'templates/management-readers.json',
  };
  const files = new Map([...Object.values(templates), 'assets/python.zip', 'assets/auth.zip', 'assets/static.zip'].map((p) => [p, Buffer.from(p)]));
  const artifacts = Array.from(files, ([path, bytes]) => ({ path, sha256: createHash('sha256').update(bytes).digest('hex') }));
  const release = { version: 1, ...coordinates, revision, templates, artifacts };
  const bindings: PortalDeploymentBindings = { version: 1, ...coordinates, revision, mode: 'closed', ownedStacks: {}, data: {
    version: 1, managementAccountId: '111111111111', orgInfraAccountId: '222222222222', homeRegion: 'us-west-2',
    organizationPipelineArn: 'arn:aws:codepipeline:us-west-2:222222222222:OrgForgeOrganizationPipeline',
    projects: [{ key: 'payments', name: 'payments', environments: [{ key: 'beta', accountId: '666666666666' }] }],
    projectPipelines: [],
  } };
  const read = vi.fn((p: string) => files.get(p)!);
  return { release, bindings, read, files };
}

function customFixture() {
  const { release, bindings, files, read } = fixture();
  for (const path of Object.values(customTemplates)) {
    const bytes = Buffer.from(path);
    files.set(path, bytes);
    release.artifacts.push({ path, sha256: createHash('sha256').update(bytes).digest('hex') });
  }
  return { release: { ...release, templates: { ...release.templates, custom: customTemplates } }, bindings, read };
}

describe('portal release package preflight (not deployment authorization)', () => {
  it('reads each required artifact for the approved, closed bootstrap without IdP metadata', () => {
    const { release, bindings, read } = fixture();
    expect(verifyPortalRelease(release, bindings, expected, read)).toEqual(bindings);
    expect(read.mock.calls.map(([path]) => path).sort()).toEqual([
      'assets/auth.zip', 'assets/python.zip', 'assets/static.zip', 'templates/edge-default.json',
      'templates/management-readers.json', 'templates/regional-bound-closed.json', 'templates/regional-closed.json', 'templates/regional-default.json',
      'templates/regional-payer-closed.json',
    ]);
  });

  it('denies a legacy closed envelope without foundation data before reading any artifacts', () => {
    const { release, bindings: { data: _data, ...legacy }, read } = fixture();
    expect(() => verifyPortalRelease(release, legacy, expected, read)).toThrow(/closed portal bindings/i);
    expect(read).not.toHaveBeenCalled();
  });

  it.each([
    { managementAccountId: '333333333333' },
    { orgInfraAccountId: '333333333333', organizationPipelineArn: 'arn:aws:codepipeline:us-west-2:333333333333:OrgForgeOrganizationPipeline' },
    { homeRegion: 'us-east-2', organizationPipelineArn: 'arn:aws:codepipeline:us-east-2:222222222222:OrgForgeOrganizationPipeline' },
  ])('denies internally consistent foundation data from other coordinates before reading: %o', (foreign) => {
    const { release, bindings, read } = fixture();
    expect(() => verifyPortalRelease(release, { ...bindings, data: { ...bindings.data, ...foreign } }, expected, read))
      .toThrow(/binding data coordinate mismatch/i);
    expect(read).not.toHaveBeenCalled();
  });

  it('fails without reading files if any source, approval, build, or binding revision differs', () => {
    const { release, bindings, read } = fixture();
    const wrong = 'f'.repeat(40);
    for (const args of [
      [release, bindings, { ...expected, approvedRevision: wrong }],
      [release, bindings, { ...expected, actualInputRevision: wrong }],
      [{ ...release, revision: wrong }, bindings, expected],
      [release, { ...bindings, revision: wrong }, expected],
      [{ ...release, revision: 'main' }, { ...bindings, revision: 'main' }, { ...expected, approvedRevision: 'main', actualInputRevision: 'main' }],
    ] as const) expect(() => verifyPortalRelease(args[0], args[1], args[2], read)).toThrow(/revision/i);
    expect(read).not.toHaveBeenCalled();
  });

  it.each([
    { installationId: 'org-forge:111111111111:o-elsewhere' }, { orgInfraAccountId: '333333333333' }, { homeRegion: 'us-east-2' },
  ])('denies a consistently packaged foreign coordinate: %o', (foreign) => {
    const { release, bindings, read } = fixture();
    expect(() => verifyPortalRelease({ ...release, ...foreign }, { ...bindings, ...foreign }, expected, read)).toThrow(/coordinate/i);
    expect(read).not.toHaveBeenCalled();
  });

  it.each(['../assets/python.zip', 'assets/./python.zip', 'assets\\python.zip', '/assets/python.zip', 'assets/Python.zip'])('denies alternate artifact path %s before reading', (path) => {
    const { release, bindings, read } = fixture();
    const artifact = release.artifacts.find((x) => x.path === 'assets/python.zip')!;
    artifact.path = path;
    expect(() => verifyPortalRelease(release, bindings, expected, read)).toThrow(/artifact/i);
    expect(read).not.toHaveBeenCalled();
  });

  it('requires the complete, unique template and artifact registry', () => {
    const { release, bindings, read } = fixture();
    expect(() => verifyPortalRelease({ ...release, artifacts: [...release.artifacts.slice(1), release.artifacts[1]] }, bindings, expected, read)).toThrow(/artifact/i);
    expect(() => verifyPortalRelease({ ...release, templates: { ...release.templates, regionalDefault: release.templates.regionalClosed } }, bindings, expected, read)).toThrow(/template/i);
    expect(read).not.toHaveBeenCalled();
  });

  it('reads all fourteen artifacts when the optional custom registry is complete', () => {
    const { release, bindings, read } = customFixture();
    expect(verifyPortalRelease(release, bindings, expected, read)).toEqual(bindings);
    const paths = read.mock.calls.map(([path]) => path);
    expect(paths).toHaveLength(14);
    expect(paths).toEqual(expect.arrayContaining([
      'templates/zone.json', 'templates/certificate.json', 'templates/edge-staged.json', 'templates/edge-active.json', 'templates/regional-custom.json',
    ]));
  });

  it('rejects legacy, missing, or substituted payer-closed registrations before reading bytes', () => {
    const { release, bindings, read } = fixture();
    const { regionalPayerClosed, ...legacy } = release.templates;
    const withoutPayer = release.artifacts.filter(({ path }) => path !== regionalPayerClosed);
    expect(() => verifyPortalRelease({ ...release, templates: legacy, artifacts: withoutPayer }, bindings, expected, read)).toThrow(/template registry/i);
    expect(() => verifyPortalRelease({ ...release, artifacts: withoutPayer }, bindings, expected, read)).toThrow(/missing required portal artifacts/i);
    expect(() => verifyPortalRelease({ ...release, templates: { ...legacy, regionalPayerClosed: legacy.regionalBoundClosed } }, bindings, expected, read)).toThrow(/template registry/i);
    expect(read).not.toHaveBeenCalled();
  });

  it('rejects a partial custom template registry or any missing custom artifact before reading bytes', () => {
    const { release, bindings, read } = customFixture();
    const { regionalCustom, ...partial } = release.templates.custom;
    expect(() => verifyPortalRelease({ ...release, templates: { ...release.templates, custom: partial } }, bindings, expected, read)).toThrow(/template registry/i);
    expect(() => verifyPortalRelease({ ...release, artifacts: release.artifacts.filter(({ path }) => path !== regionalCustom) }, bindings, expected, read)).toThrow(/missing required portal artifacts/i);
    expect(read).not.toHaveBeenCalled();
  });

  it('denies missing and modified bytes, including approved template bytes', () => {
    const { release, bindings, read, files } = fixture();
    files.set(release.templates.regionalClosed, Buffer.from('different'));
    expect(() => verifyPortalRelease(release, bindings, expected, read)).toThrow(/digest/i);
    files.delete(release.templates.regionalClosed);
    expect(() => verifyPortalRelease(release, bindings, expected, read)).toThrow(/unreadable/i);
  });

  it('does not accept an asserted active binding before the live verification path exists', () => {
    const { release, bindings, read } = fixture();
    expect(() => verifyPortalRelease(release, { ...bindings, mode: 'active', entitlement: {}, saml: {}, data: {} }, expected, read)).toThrow(/closed/i);
    expect(() => verifyPortalRelease(release, { ...bindings, ownedStacks: { regional: { RuntimeRoleArn: 'placeholder' } } }, expected, read)).toThrow(/closed/i);
    expect(read).not.toHaveBeenCalled();
  });
});

describe('portal Lambda environment preflight', () => {
  const template = (variables: Record<string, unknown>) => ({ Parameters: Object.fromEntries([
    'ExactCertificateParam', 'PortalSamlSigningCertificates', 'PortalSamlIssuer', 'PortalSamlEntryPoint', 'PortalSamlSubjectAttribute', 'PortalDefaultHost',
  ].map((name) => [name, { Type: 'String' }])), Resources: {
    AuthHandler: { Type: 'AWS::Lambda::Function', Properties: { Environment: { Variables: variables } } },
  } });

  it('counts UTF-8 keys and values together and accepts exactly 4096 bytes', () => {
    const exact = 'é'.repeat(2047);
    expect(assertPortalLambdaEnvironment(template({ AA: { Ref: 'ExactCertificateParam' } }), { parameters: { ExactCertificateParam: exact } })).toEqual({ AuthHandler: 4096 });
    expect(() => assertPortalLambdaEnvironment(template({ AA: { Ref: 'ExactCertificateParam' }, BB: '' }), { parameters: { ExactCertificateParam: exact } })).toThrow(/^portal Lambda environment exceeds 4096 bytes: AuthHandler \(4098 bytes\)$/);
  });

  it('does not accept caller-asserted values for unsupported or unresolved intrinsics', () => {
    for (const token of [{ Ref: 'Missing' }, { 'Fn::GetAtt': ['Missing', 'Arn'] }, { 'Fn::ImportValue': 'Secret' }, '{{resolve:ssm:secret}}', 100, { Ref: 'X', sneaky: true }]) {
      expect(() => assertPortalLambdaEnvironment(template({ AA: token }), {})).toThrow(/^unresolved portal Lambda environment: AuthHandler$/);
    }
  });

  it('requires a verified numeric payer version ARN rather than guessing a future version or accepting an alias', () => {
    const t = template({ PORTAL_PAYER_READER_VERSION_ARN: { Ref: 'PortalPayerReaderVersion' } });
    Object.assign(t.Resources, { PortalPayerReaderVersion: { Type: 'AWS::Lambda::Version', Properties: { FunctionName: 'OrgForgePortalPayerReader' } } });
    const lambdaVersionScope = { accountId: '222222222222', region: 'us-west-2' };
    const base = 'arn:aws:lambda:us-west-2:222222222222:function:OrgForgePortalPayerReader';
    for (const arn of [undefined, `${base}:$LATEST`, `${base}:prod`, `${base}:0`, `${base.replace('2222', '3333')}:17`]) {
      expect(() => assertPortalLambdaEnvironment(t, { resourceRefs: arn === undefined ? {} : { PortalPayerReaderVersion: arn }, lambdaVersionScope })).toThrow(/unresolved.*AuthHandler/);
    }
    expect(assertPortalLambdaEnvironment(t, { resourceRefs: { PortalPayerReaderVersion: `${base}:17` }, lambdaVersionScope })).toEqual({ AuthHandler: 106 });
  });

  it('does not leak either otherwise size-valid certificate input on aggregate overflow', () => {
    const certPair = `${'A'.repeat(1440)},${'B'.repeat(1440)}`;
    const variables = {
      PORTAL_SAML_CERTS: { Ref: 'PortalSamlSigningCertificates' }, PORTAL_SAML_ISSUER: { Ref: 'PortalSamlIssuer' },
      PORTAL_SAML_ENTRY_POINT: { Ref: 'PortalSamlEntryPoint' }, PORTAL_SAML_SUBJECT_ATTRIBUTE: { Ref: 'PortalSamlSubjectAttribute' },
      PORTAL_SAML_ACS_URL: { 'Fn::Join': ['', ['https://', { Ref: 'PortalDefaultHost' }, '/auth/saml/acs']] },
    };
    const input = { parameters: {
      PortalSamlSigningCertificates: certPair, PortalSamlIssuer: `https://idp.example.com/${'i'.repeat(480)}`,
      PortalSamlEntryPoint: `https://idp.example.com/${'e'.repeat(480)}`, PortalSamlSubjectAttribute: 's'.repeat(100),
      PortalDefaultHost: 'dexample.cloudfront.net',
    } };
    expect(() => assertPortalLambdaEnvironment(template(variables), input)).toThrow(/^portal Lambda environment exceeds 4096 bytes: AuthHandler \(4140 bytes\)$/);
  });
});
