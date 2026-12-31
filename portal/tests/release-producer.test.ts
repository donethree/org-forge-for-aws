import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Template } from 'aws-cdk-lib/assertions';
import { afterEach, expect, it, vi } from 'vitest';
import type { PortalDeploymentBindings } from '../../lib/portal/contracts.js';
import { verifyPortalDeployInput } from '../../lib/portal/deploy-input.js';
import { verifyPortalRelease } from '../../lib/portal/release.js';
import { packPortalAssets } from '../infra/release-assets.js';
import {
  definePortalReleasePhases,
  readPortalPhaseBytes,
} from '../infra/release-phases.js';
import {
  parsePortalReleaseRequest,
  runPortalReleaseCli,
  writePortalRelease,
} from '../infra/release-producer.js';

const paths = {
  authAssetPath: 'dist/auth',
  lambdaAssetPath: 'dist/packages/portal-api/bundle-x86',
  staticAssetPath: 'dist/packages/portal-web/bundle',
};
const coordinates = {
  installationId: 'org-forge:111111111111:o-fixture',
  orgInfraAccountId: '222222222222',
  homeRegion: 'us-west-2',
};
const revision = 'a'.repeat(40);
const portal = { enabled: true, allowedCountries: ['US', 'CA'] };
const baseTemplates = [
  'edge-default',
  'management-readers',
  'regional-bound-closed',
  'regional-closed',
  'regional-default',
  'regional-payer-closed',
];
const customTemplates = [
  'certificate',
  'edge-active',
  'edge-staged',
  'regional-custom',
  'zone',
];
const baseAssets = [
  'assets/auth.zip',
  'assets/python.zip',
  'assets/static.zip',
];
const fixtures: string[] = [];
const runtimeEntrypoints = [
  'aws_lambda_powertools/__init__.py',
  'aws_lambda_powertools/metrics/__init__.py',
  'aws_xray_sdk/core/__init__.py',
  'botocore/__init__.py',
  'botocore/config.py',
  'botocore/exceptions.py',
  'botocore/session.py',
  'fastapi/__init__.py',
  'fastapi/responses.py',
  'fastapi/routing.py',
  'mangum/__init__.py',
  'pydantic/__init__.py',
  'pydantic_core/__init__.py',
  'starlette/__init__.py',
  'starlette/middleware/exceptions.py',
  'typing_extensions.py',
  'uvicorn/__init__.py',
];
const staticIndex = `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>PortalWeb</title>
    <base href="/" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <link rel="icon" type="image/x-icon" href="/favicon.ico" />
    <script type="module" crossorigin src="/assets/index-A1b2c3d4.js"></script>
    <link rel="stylesheet" crossorigin href="/assets/index-D4c3b2a1.css">
  </head>
  <body>
    <div id="root"></div>
  </body>
</html>
`;

function tempDir() {
  const path = mkdtempSync(join(tmpdir(), 'portal-release-'));
  fixtures.push(path);
  return path;
}

function fixture(reverse = false) {
  const root = tempDir();
  const elf = Buffer.alloc(64);
  elf.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  elf.writeUInt16LE(3, 16);
  elf.writeUInt16LE(62, 18);
  const files: [string, string | Buffer][] = [
    [`${paths.authAssetPath}/index.cjs`, 'module.exports = {};'],
    [`${paths.staticAssetPath}/index.html`, staticIndex],
    [`${paths.staticAssetPath}/assets/index-A1b2c3d4.js`, 'export {};'],
    [`${paths.staticAssetPath}/assets/index-D4c3b2a1.css`, 'body {}'],
    [`${paths.staticAssetPath}/favicon.ico`, 'icon'],
    [`${paths.lambdaAssetPath}/run.sh`, '#!/bin/sh\n'],
    [`${paths.lambdaAssetPath}/requirements.txt`, `not a runtime file ${root}`],
    [`${paths.lambdaAssetPath}/.lock`, ''],
    [`${paths.lambdaAssetPath}/bin/uvicorn`, `#!${root}/python\n`],
    [`${paths.lambdaAssetPath}/fastapi/.agents/SKILL.md`, 'not a runtime file'],
    [
      `${paths.lambdaAssetPath}/pydantic_core/_pydantic_core.cpython-314-x86_64-linux-gnu.so`,
      elf,
    ],
    [
      `${paths.lambdaAssetPath}/wrapt-stubs/__init__.pyi`,
      'def example() -> None: ...',
    ],
  ];
  for (const name of [
    '__init__',
    'init',
    'main',
    'authorizer',
    'origin',
    'authorization',
    'inventory',
    'models',
    'cost',
    'cost_reader',
  ]) {
    files.push([
      `${paths.lambdaAssetPath}/portal_api/${name}.py`,
      '# fixture\n',
    ]);
  }
  for (const name of runtimeEntrypoints) {
    files.push([`${paths.lambdaAssetPath}/${name}`, '# runtime fixture\n']);
  }
  for (const [relative, contents] of reverse ? files.reverse() : files) {
    const file = join(root, relative);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, contents);
    chmodSync(file, reverse ? 0o755 : 0o600);
    utimesSync(file, 42, reverse ? 12345678 : 87654321);
  }
  return root;
}

// Info-ZIP is only a test reader; producer must not depend on a shell zip tool.
function unzip(root: string, name: string, bytes: Buffer, ...args: string[]) {
  const archive = join(root, name);
  writeFileSync(archive, bytes);
  const result = spawnSync(
    'unzip',
    [...args.slice(0, 1), archive, ...args.slice(1)],
    { encoding: 'utf8' },
  );
  expect(result.status, result.stderr).toBe(0);
  return result.stdout;
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of fixtures.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

it('writes interoperable ZIPs with the approved files at archive root', () => {
  const root = fixture();
  const { files } = packPortalAssets(root);
  expect([...files.keys()].sort()).toEqual(baseAssets);
  const auth = files.get('assets/auth.zip')!;
  expect(unzip(root, 'auth.zip', auth, '-Z1').trim()).toBe('index.cjs');
  expect(unzip(root, 'auth.zip', auth, '-p', 'index.cjs')).toBe(
    'module.exports = {};',
  );
  expect(
    unzip(root, 'static.zip', files.get('assets/static.zip')!, '-Z1')
      .trim()
      .split('\n'),
  ).toEqual([
    'assets/index-A1b2c3d4.js',
    'assets/index-D4c3b2a1.css',
    'favicon.ico',
    'index.html',
  ]);
  const python = files.get('assets/python.zip')!;
  expect(unzip(root, 'python.zip', python, '-Z1').trim().split('\n')).toEqual(
    [
      ...runtimeEntrypoints,
      'portal_api/__init__.py',
      'portal_api/authorization.py',
      'portal_api/authorizer.py',
      'portal_api/cost.py',
      'portal_api/cost_reader.py',
      'portal_api/init.py',
      'portal_api/inventory.py',
      'portal_api/main.py',
      'portal_api/models.py',
      'portal_api/origin.py',
      'pydantic_core/_pydantic_core.cpython-314-x86_64-linux-gnu.so',
      'run.sh',
      'wrapt-stubs/__init__.pyi',
    ].sort(),
  );
  expect(unzip(root, 'python.zip', python, '-t')).toMatch(/No errors detected/);
  expect(unzip(root, 'python.zip', python, '-Zl', 'run.sh')).toMatch(
    /^-rwxr-xr-x/m,
  );
});

it('ignores file creation order, metadata, build-only paths and checkout location', () => {
  expect(packPortalAssets(fixture()).files).toEqual(
    packPortalAssets(fixture(true)).files,
  );
});

it.each([
  [`${paths.authAssetPath}/secret.cjs`, 'Unexpected'],
  [`${paths.staticAssetPath}/runtime-config.json`, 'Unsafe'],
  [`${paths.staticAssetPath}/assets/index-CONTAM1.js.map`, 'Unexpected'],
  [`${paths.lambdaAssetPath}/leak.py`, 'Unexpected'],
  [`${paths.lambdaAssetPath}/portal_api/back\\slash.py`, 'Unsafe'],
  [`${paths.lambdaAssetPath}/portal_api/.env`, 'Unsafe'],
  [`${paths.lambdaAssetPath}/pydantic_core/notlinux.so`, 'Linux x86-64'],
])('rejects unapproved or unsafe file %s', (path, error) => {
  const root = fixture();
  writeFileSync(join(root, path), 'contamination');
  expect(() => packPortalAssets(root)).toThrow(error);
});

it.each([
  `${paths.authAssetPath}/index.cjs`,
  `${paths.staticAssetPath}/index.html`,
  `${paths.lambdaAssetPath}/portal_api/cost_reader.py`,
  `${paths.lambdaAssetPath}/pydantic_core/_pydantic_core.cpython-314-x86_64-linux-gnu.so`,
])('rejects an incomplete output missing %s', (path) => {
  const root = fixture();
  rmSync(join(root, path));
  expect(() => packPortalAssets(root)).toThrow(/missing/i);
});

it.each(['portal_api/init.py', ...runtimeEntrypoints])(
  'rejects Python output missing runtime entrypoint %s',
  (path) => {
    const root = fixture();
    rmSync(join(root, paths.lambdaAssetPath, path));
    expect(() => packPortalAssets(root)).toThrow(
      `Missing or empty python asset: ${path}`,
    );
  },
);

it('rejects an empty Python runtime entrypoint', () => {
  const root = fixture();
  writeFileSync(join(root, paths.lambdaAssetPath, 'mangum/__init__.py'), '');
  expect(() => packPortalAssets(root)).toThrow(
    'Missing or empty python asset: mangum/__init__.py',
  );
});

it.each([
  ['/assets/index-A1b2c3d4.js', '/assets/index-Stale123.js'],
  ['/assets/index-D4c3b2a1.css', '/assets/index-Stale123.css'],
  ['/assets/index-A1b2c3d4.js', '//other.example/assets/index-A1b2c3d4.js'],
  ['/assets/index-D4c3b2a1.css', '/assets/../assets/index-D4c3b2a1.css'],
  ['/assets/index-D4c3b2a1.css', '/assets/index-D4c3b2a1.css?variant=1'],
  ['/favicon.ico', '/runtime-config.json'],
  ['<base href="/"', '<base href="https://other.example/"'],
  [
    '</head>',
    '<link rel="preload" href="https://other.example/asset.js"></head>',
  ],
  [
    '<div id="root"></div>',
    '<div id="root"><img src="/unauthorized.png"></div>',
  ],
])('rejects a static index reference changed from %s to %s', (from, to) => {
  const root = fixture();
  writeFileSync(
    join(root, paths.staticAssetPath, 'index.html'),
    staticIndex.replace(from, to),
  );
  expect(() => packPortalAssets(root)).toThrow(/static index/i);
});

it('rejects an unreferenced hashed asset left over from another build', () => {
  const root = fixture();
  writeFileSync(
    join(root, paths.staticAssetPath, 'assets/index-Stale123.js'),
    'export {};',
  );
  expect(() => packPortalAssets(root)).toThrow(/static index/i);
});

it.each(['symlink', 'hardlink'] as const)(
  'rejects a %s at a mandatory input path',
  (kind) => {
    const root = fixture();
    const auth = join(root, paths.authAssetPath, 'index.cjs');
    const outside = join(root, 'outside');
    writeFileSync(outside, 'outside');
    rmSync(auth);
    (kind === 'symlink' ? symlinkSync : linkSync)(outside, auth);
    expect(() => packPortalAssets(root)).toThrow(/unsafe/i);
  },
);

it('rejects symlinked output ancestors before reading otherwise valid output', () => {
  const root = tempDir();
  symlinkSync(join(fixture(), 'dist'), join(root, 'dist'));
  expect(() => packPortalAssets(root)).toThrow(/unsafe/i);
});

it.each([
  [portal, revision, '', /revision/i],
  [portal, revision, 'b'.repeat(40), /revision/i],
  [portal, 'ABC', 'ABC', /revision/i],
  [undefined, revision, revision, /enabled/i],
  [{ enabled: false }, revision, revision, /enabled/i],
  [
    { ...portal, allowedCountries: ['XX'] },
    revision,
    revision,
    /configuration/i,
  ],
  [
    { ...portal, hostname: 'http://invalid.example.org' },
    revision,
    revision,
    /configuration/i,
  ],
] as const)(
  'rejects invalid or disabled release input %#',
  (config, approved, actual, error) => {
    expect(() =>
      parsePortalReleaseRequest(
        { ...coordinates, portal: config },
        approved,
        actual,
      ),
    ).toThrow(error);
  },
);

it('CLI rejects a source mismatch before reading build roots or creating release output', () => {
  const root = tempDir();
  const input = join(root, 'input.json');
  const output = join(root, 'output');
  writeFileSync(input, JSON.stringify({ ...coordinates, portal }));
  expect(() =>
    runPortalReleaseCli(
      [
        '--input',
        input,
        '--approved-revision',
        revision,
        '--source-revision',
        'b'.repeat(40),
        '--out-dir',
        output,
      ],
      root,
    ),
  ).toThrow(/revision/i);
  expect(existsSync(output)).toBe(false);
});

it('CLI rejects duplicate revision options instead of silently choosing one', () => {
  const root = tempDir();
  const input = join(root, 'input.json');
  writeFileSync(input, JSON.stringify({ ...coordinates, portal }));
  expect(() =>
    runPortalReleaseCli(
      [
        '--input',
        input,
        '--approved-revision',
        revision,
        '--source-revision',
        'b'.repeat(40),
        '--source-revision',
        revision,
        '--out-dir',
        join(root, 'out'),
      ],
      root,
    ),
  ).toThrow(/duplicate.*source-revision/i);
});

it.each(['CDK_CONTEXT_JSON', 'CONTEXT_OVERFLOW_LOCATION_ENV'])(
  'CLI rejects inherited %s before accessing its context or assets',
  (variable) => {
    const root = tempDir();
    const input = join(root, 'input.json');
    writeFileSync(input, JSON.stringify({ ...coordinates, portal }));
    vi.stubEnv(variable, 'ambient context');
    expect(() =>
      runPortalReleaseCli(
        [
          '--input',
          input,
          '--approved-revision',
          revision,
          '--source-revision',
          revision,
          '--out-dir',
          join(root, 'out'),
        ],
        root,
      ),
    ).toThrow(/unexpected CDK CLI context/i);
  },
);

function renderFixture(root: string, hostname?: string) {
  const inputs = parsePortalReleaseRequest(
    { ...coordinates, portal: { ...portal, hostname } },
    revision,
    revision,
  );
  const { roots, files } = packPortalAssets(root);
  const assemblyDir = join(root, 'assembly');
  const phases = definePortalReleasePhases(inputs, roots, assemblyDir);
  // Only nested in-process assertions render CDK in this test. Reuse the exact
  // files they produced, not a JSON re-serialization of Template.toJSON().
  for (const stack of phases.stacks.values()) Template.fromStack(stack);
  // A foreign manifest must not redirect one logical phase to another's bytes.
  writeFileSync(
    join(assemblyDir, 'manifest.json'),
    JSON.stringify({
      artifacts: {
        RegionalDefault: {
          type: 'aws:cloudformation:stack',
          properties: { templateFile: 'RegionalClosed.template.json' },
        },
      },
    }),
  );
  return {
    inputs,
    phases,
    files,
    templates: readPortalPhaseBytes(phases, assemblyDir),
  };
}

it.each([undefined, 'Portal.example.org'])(
  'emits and verifies every exact registered phase and ZIP (%s)',
  async (hostname) => {
    const root = fixture();
    const { inputs, phases, files, templates } = renderFixture(root, hostname);
    const outDir = join(root, 'release');
    const result = writePortalRelease(inputs, outDir, templates, files);
    const manifestBytes = readFileSync(join(outDir, 'release.json'));
    const manifest = JSON.parse(manifestBytes.toString('utf8'));
    expect(result.manifest).toEqual(manifest);
    expect(result.digestExport).toEqual({
      name: 'ORG_FORGE_PORTAL_RELEASE_SHA256',
      value: createHash('sha256').update(manifestBytes).digest('hex'),
    });
    const emitted = new Map([['release.json', manifestBytes]]);
    const expectedNames = [
      ...baseAssets,
      ...[...baseTemplates, ...(hostname ? customTemplates : [])]
        .sort()
        .map((name) => `templates/${name}.json`),
    ];
    expect(
      manifest.artifacts.map(({ path }: { path: string }) => path),
    ).toEqual(expectedNames);
    for (const { path, sha256 } of manifest.artifacts) {
      const bytes = readFileSync(join(outDir, path));
      emitted.set(path, bytes);
      expect(sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
      const stack = phases.stacks.get(path);
      if (stack)
        expect(bytes).toEqual(
          readFileSync(join(root, 'assembly', stack.templateFile)),
        );
    }
    const bindings: PortalDeploymentBindings = {
      version: 1,
      ...coordinates,
      revision,
      mode: 'closed',
      ownedStacks: {},
      data: {
        version: 1,
        managementAccountId: '111111111111',
        orgInfraAccountId: '222222222222',
        homeRegion: 'us-west-2',
        organizationPipelineArn:
          'arn:aws:codepipeline:us-west-2:222222222222:OrgForgeOrganizationPipeline',
        projects: [
          {
            key: 'payments',
            name: 'payments',
            environments: [{ key: 'beta', accountId: '666666666666' }],
          },
        ],
        projectPipelines: [],
      },
    };
    expect(
      verifyPortalRelease(
        manifest,
        bindings,
        {
          ...coordinates,
          approvedRevision: revision,
          actualInputRevision: revision,
        },
        (path) => readFileSync(join(outDir, path)),
      ),
    ).toEqual(bindings);
    const bindingBytes = Buffer.from(`${JSON.stringify(bindings)}\n`);
    const handoff = await verifyPortalDeployInput(
      {
        ...coordinates,
        approvedRevision: revision,
        actualInputRevision: revision,
        customTemplates: hostname !== undefined,
        buildArtifactId: 'synthetic-build-version',
        bindingsArtifactId: 'synthetic-bindings-version',
      },
      {
        metadata: { kind: 'build', immutableId: 'synthetic-build-version' },
        async readFile(path, maxBytes) {
          const bytes = emitted.get(path);
          return bytes && bytes.length <= maxBytes ? bytes : undefined;
        },
      },
      {
        metadata: {
          kind: 'bindings',
          immutableId: 'synthetic-bindings-version',
        },
        async readFile(path, maxBytes) {
          return path === 'bindings.json' && bindingBytes.length <= maxBytes
            ? bindingBytes
            : undefined;
        },
      },
    );
    for (const [path, bytes] of emitted) {
      expect(Buffer.from(handoff.copyBuildFile(path))).toEqual(bytes);
    }
    expect(Buffer.from(handoff.copyBindingsFile())).toEqual(bindingBytes);
    const t = (name: string) =>
      JSON.parse(readFileSync(join(outDir, `templates/${name}.json`), 'utf8'));
    expect(t('regional-closed').Parameters).not.toHaveProperty(
      'PortalDistributionId',
    );
    expect(t('regional-bound-closed').Parameters).toHaveProperty(
      'PortalDistributionId.Type',
      'String',
    );
    expect(t('regional-bound-closed').Parameters).not.toHaveProperty(
      'PortalSamlIssuer',
    );
    expect(t('regional-default').Parameters).toMatchObject({
      PortalDefaultHost: { Type: 'String' },
      PortalSamlIssuer: { Type: 'String' },
      PortalPythonZipCodeSha256: { Type: 'String' },
      LambdaAssetObjectVersion: { Type: 'String' },
      AuthLambdaAssetObjectVersion: { Type: 'String' },
    });
    expect(t('regional-default').Parameters.PortalOriginValue).toMatchObject({
      NoEcho: true,
    });
    expect(
      t('regional-default').Parameters.PortalOriginValue,
    ).not.toHaveProperty('Default');
    expect(t('edge-default').Parameters).toHaveProperty(
      'PortalStaticBucketName.Type',
      'String',
    );
    expect(t('edge-default').Parameters).not.toHaveProperty(
      'PortalCertificateArn',
    );
    expect(t('management-readers').Parameters).toHaveProperty(
      'PortalPayerReaderExecutionRoleArn.Type',
      'String',
    );
    if (hostname) {
      expect(t('regional-custom').Parameters).not.toHaveProperty(
        'PortalDefaultHost',
      );
      expect(t('regional-custom').Parameters).toHaveProperty(
        'PortalSamlIssuer',
      );
      expect(t('edge-staged').Parameters).toHaveProperty(
        'PortalCertificateArn.Type',
        'String',
      );
      expect(t('edge-staged').Outputs.CanonicalUrl).toEqual(
        t('edge-default').Outputs.CanonicalUrl,
      );
      expect(t('edge-active').Outputs.CanonicalUrl.Value).toBe(
        'https://portal.example.org',
      );
      for (const phase of ['edge-default', 'edge-staged', 'edge-active']) {
        expect(t(phase).Resources.PortalDistribution.Type).toBe(
          'AWS::CloudFront::Distribution',
        );
        expect(
          t(phase).Resources.PortalFreeSubscription.Properties.PlanTier,
        ).toBe('FREE');
      }
      expect(t('edge-active').Parameters).toHaveProperty(
        'PortalCertificateArn.Type',
        'String',
      );
      expect(t('zone').Resources.PortalZone.Properties.Name).toBe(
        'portal.example.org',
      );
      expect(
        t('certificate').Resources.PortalCertificate.Properties.DomainName,
      ).toBe('portal.example.org');
    }
  },
);

it('publishes the same isolated payer version before either regional opening without changing the closed ingress', () => {
  const { templates } = renderFixture(fixture(), 'portal.example.org');
  function read(name: string) {
    const bytes = templates.get(`templates/${name}.json`);
    expect(bytes, name).toBeDefined();
    return Template.fromJSON(JSON.parse(bytes!.toString('utf8')));
  }
  const initial = read('regional-closed');
  const bound = read('regional-bound-closed');
  const payer = read('regional-payer-closed');
  const versionId = 'PortalPayerReaderVersion';
  const policyId = 'PortalPayerRoleAssumption';
  const billingParameter = 'PortalBillingMetricsReaderRoleArn';
  const hashParameter = 'PortalPythonZipCodeSha256';
  const outputId = 'PortalPayerReaderVersionArn';
  const reader = (template: Template) =>
    template.findResources('AWS::Lambda::Function', {
      Properties: { FunctionName: 'OrgForgePortalPayerReader' },
    });
  const [readerId] = Object.keys(reader(payer));
  const config = reader(payer)[readerId].Properties;
  const roleId = config.Role['Fn::GetAtt'][0];
  expect(config).toMatchObject({
    Runtime: 'python3.14',
    Handler: 'portal_api.cost_reader.lambda_handler',
  });
  expect(config.Environment.Variables).toEqual({
    PORTAL_BILLING_METRICS_ROLE_ARN: { Ref: billingParameter },
  });
  expect(config.Code).toEqual({
    S3Bucket: { Ref: 'LambdaAssetBucket' },
    S3Key: { Ref: 'LambdaAssetKey' },
    S3ObjectVersion: { Ref: 'LambdaAssetObjectVersion' },
  });
  payer.resourceCountIs('AWS::Lambda::Version', 1);
  payer.resourceCountIs('AWS::Lambda::Alias', 0);
  payer.hasResourceProperties('AWS::Lambda::Version', {
    FunctionName: { Ref: readerId },
    CodeSha256: { Ref: hashParameter },
  });
  const staged = payer.toJSON();
  expect(staged.Resources[versionId].DependsOn).toContain(readerId);
  expect(staged.Outputs[outputId]).toEqual({ Value: { Ref: versionId } });
  expect(payer.findResources('AWS::IAM::Policy')).toEqual({
    [policyId]: {
      Type: 'AWS::IAM::Policy',
      Properties: {
        PolicyName: policyId,
        Roles: [{ Ref: roleId }],
        PolicyDocument: {
          Version: '2012-10-17',
          Statement: [
            {
              Effect: 'Allow',
              Action: 'sts:AssumeRole',
              Resource: { Ref: billingParameter },
            },
          ],
        },
      },
    },
  });
  for (const [id, { Properties }] of Object.entries(
    payer.findResources('AWS::Lambda::Function'),
  )) {
    if (id !== readerId) {
      expect(Properties.Environment.Variables).toMatchObject({
        PORTAL_ACCESS_MODE: 'closed',
      });
      expect(JSON.stringify(Properties.Environment.Variables)).not.toMatch(
        /PORTAL_(?:PAYER_READER_VERSION_ARN|BILLING_METRICS_ROLE_ARN|SAML_|BINDING_|IDENTITY_STORE_ID)/,
      );
    }
  }
  expect(
    JSON.stringify(payer.findResources('AWS::Lambda::Permission')),
  ).not.toContain(readerId);
  for (const closed of [initial, bound]) {
    closed.resourceCountIs('AWS::Lambda::Version', 0);
    expect(JSON.stringify(closed.toJSON())).not.toMatch(
      /PortalBillingMetricsReaderRoleArn|PortalPythonZipCodeSha256|PortalPayerRoleAssumption/,
    );
    expect(reader(closed)[readerId].Properties.Environment).toBeUndefined();
  }

  // A whole-template comparison pins the closed API and compliance settings.
  // CDK includes the outer stack's construct ID in authorizer display names
  // and generated permission IDs; compare those permissions by full body.
  function closedIngress(template: ReturnType<Template['toJSON']>) {
    const copy = structuredClone(template);
    const permissions: string[] = [];
    for (const [id, resource] of Object.entries<{
      Type: string;
      Properties: Record<string, unknown>;
    }>(copy.Resources)) {
      if (resource.Type === 'AWS::Lambda::Permission') {
        permissions.push(JSON.stringify(resource));
        delete copy.Resources[id];
      } else if (resource.Type === 'AWS::ApiGateway::Authorizer') {
        delete resource.Properties.Name;
      }
    }
    return { template: copy, permissions: permissions.sort() };
  }
  const normalized = structuredClone(staged);
  delete normalized.Parameters[billingParameter];
  delete normalized.Parameters[hashParameter];
  delete normalized.Resources[versionId];
  delete normalized.Resources[policyId];
  delete normalized.Resources[readerId].Properties.Environment;
  delete normalized.Outputs[outputId];
  expect(closedIngress(normalized)).toEqual(closedIngress(bound.toJSON()));

  for (const phase of ['regional-default', 'regional-custom']) {
    const active = read(phase);
    const activeJson = active.toJSON();
    for (const id of [readerId, roleId, versionId, policyId]) {
      expect(activeJson.Resources[id]).toEqual(staged.Resources[id]);
    }
    for (const id of [
      billingParameter,
      hashParameter,
      'PortalDistributionId',
      'LambdaAssetObjectVersion',
    ]) {
      expect(activeJson.Parameters[id]).toEqual(staged.Parameters[id]);
    }
    for (const id of [
      outputId,
      'PortalRuntimeRoleArn',
      'PortalPayerReaderExecutionRoleArn',
      'SamlAudience',
      'RestApiId',
      'BucketName',
    ]) {
      expect(activeJson.Outputs[id]).toEqual(staged.Outputs[id]);
    }
    expect(active.findResources('AWS::DynamoDB::Table')).toEqual(
      payer.findResources('AWS::DynamoDB::Table'),
    );
    expect(active.findResources('AWS::S3::BucketPolicy')).toEqual(
      payer.findResources('AWS::S3::BucketPolicy'),
    );
    active.resourceCountIs('AWS::Lambda::Version', 1);
    active.resourceCountIs('AWS::Lambda::Alias', 0);
  }
});

it('rejects missing or unexpected artifact paths before creating release output', () => {
  const root = fixture();
  const { inputs, files, templates } = renderFixture(root);
  const outDir = join(root, 'incomplete');
  files.delete('assets/auth.zip');
  files.set('../escape.zip', Buffer.from('no'));
  expect(() => writePortalRelease(inputs, outDir, templates, files)).toThrow(
    /artifact/i,
  );
  expect(existsSync(outDir)).toBe(false);
});

it('does not emit a release missing the payer-closed phase', () => {
  const root = fixture();
  const { inputs, files, templates } = renderFixture(root);
  templates.delete('templates/regional-payer-closed.json');
  const output = join(root, 'no-payer-template');
  expect(() => writePortalRelease(inputs, output, templates, files)).toThrow(
    /artifact/i,
  );
  expect(existsSync(output)).toBe(false);
});

it('does not overwrite an existing release directory', () => {
  const root = fixture();
  const { inputs, files, templates } = renderFixture(root);
  const output = join(root, 'existing-release');
  mkdirSync(output);
  writeFileSync(join(output, 'release.json'), 'previous bytes');
  expect(() => writePortalRelease(inputs, output, templates, files)).toThrow(
    /EEXIST/,
  );
  expect(readFileSync(join(output, 'release.json'), 'utf8')).toBe(
    'previous bytes',
  );
});

it('the digest-only Build entrypoint emits nothing on a producer failure', () => {
  const portalDir = fileURLToPath(new URL('../', import.meta.url));
  const root = tempDir();
  const output = join(root, 'release');
  const run = spawnSync(
    'pnpm',
    [
      '--config.verify-deps-before-run=false',
      'exec',
      'tsx',
      'infra/release-export.ts',
      '--input',
      join(root, 'private-input.json'),
      '--approved-revision',
      revision,
      '--source-revision',
      revision,
      '--out-dir',
      output,
    ],
    { cwd: portalDir, encoding: 'utf8' },
  );
  expect(run.error).toBeUndefined();
  expect(run.status).toBe(1);
  expect(run.stdout).toBe('');
  expect(run.stderr).toBe('Portal release digest producer failed\n');
  expect(existsSync(output)).toBe(false);
});

it('keeps all template and manifest bytes stable across independent fixture builds', () => {
  const root = fixture();
  const otherRoot = fixture(true);
  const first = renderFixture(root, 'portal.example.org');
  const second = renderFixture(otherRoot, 'portal.example.org');
  expect(first.templates).toEqual(second.templates);
  writePortalRelease(
    first.inputs,
    join(root, 'release'),
    first.templates,
    first.files,
  );
  writePortalRelease(
    second.inputs,
    join(otherRoot, 'release'),
    second.templates,
    second.files,
  );
  expect(readFileSync(join(root, 'release', 'release.json'))).toEqual(
    readFileSync(join(otherRoot, 'release', 'release.json')),
  );
});
