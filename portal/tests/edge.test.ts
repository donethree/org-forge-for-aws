import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { expect, it } from 'vitest';
import { portalDomainStacks } from '../infra/domain.js';
import { type EdgeInputs, PortalEdgeStack } from '../infra/edge.js';

const account = '111122223333';
const homeRegion = 'us-west-2';
const identityCenterRegion = 'eu-west-1';
const edgeRegion = 'us-east-1';
const hostname = 'forge.example.com';
const zoneRef = { Ref: 'PortalHostedZoneId' };
const zoneArn = {
  'Fn::Join': ['', ['arn:aws:route53:::hostedzone/', zoneRef]],
};
const approved = {
  account,
  homeRegion,
  allowedCountries: ['US', 'DE'],
};

function edge(options: Partial<EdgeInputs> = {}) {
  const app = new App({
    context: { '@aws-cdk/core:validateAgainstDefaultRules': true },
  });
  const stack = new PortalEdgeStack(app, 'TestEdge', {
    ...approved,
    ...options,
  });
  expect(stack.region).toBe(edgeRegion);
  expect(stack.stackName).toBe('OrgForgePortalEdge');
  return Template.fromStack(stack);
}

function distributionConfig(template: Template) {
  const [distribution] = Object.values(
    template.findResources('AWS::CloudFront::Distribution'),
  );
  return distribution.Properties.DistributionConfig;
}

function webAclProperties(template: Template) {
  const [acl] = Object.values(template.findResources('AWS::WAFv2::WebACL'));
  return acl.Properties;
}

it('subscribes only the owned distribution and dedicated ACL and preserves their IDs across cutover', () => {
  function enrollment(
    template: Template,
    includeZone = false,
    canonicalAlias?: string,
  ) {
    template.resourceCountIs('AWS::CloudFront::Distribution', 1);
    template.resourceCountIs('AWS::CloudFront::OriginAccessControl', 1);
    template.resourceCountIs('AWS::WAFv2::WebACL', 1);
    template.resourceCountIs('AWS::PricingPlanManager::Subscription', 1);
    const [distribution] = Object.keys(
      template.findResources('AWS::CloudFront::Distribution'),
    );
    const [acl] = Object.keys(template.findResources('AWS::WAFv2::WebACL'));
    const [subscription] = Object.keys(
      template.findResources('AWS::PricingPlanManager::Subscription'),
    );
    const distributionArn = {
      'Fn::Join': [
        '',
        [`arn:aws:cloudfront::${account}:distribution/`, { Ref: distribution }],
      ],
    };
    template.hasResourceProperties('AWS::PricingPlanManager::Subscription', {
      PlanFamily: 'CloudFront',
      PlanTier: 'FREE',
      UsageLevel: 'DEFAULT',
      ResourceArns: [
        distributionArn,
        { 'Fn::GetAtt': [acl, 'Arn'] },
        ...(includeZone ? [zoneArn] : []),
      ],
    });
    template.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: { WebACLId: { 'Fn::GetAtt': [acl, 'Arn'] } },
    });
    const domain = { 'Fn::GetAtt': [distribution, 'DomainName'] };
    expect(template.toJSON().Outputs).toEqual({
      DistributionId: { Value: { Ref: distribution } },
      DistributionDomain: { Value: domain },
      DistributionArn: { Value: distributionArn },
      WebAclArn: { Value: { 'Fn::GetAtt': [acl, 'Arn'] } },
      SubscriptionArn: { Value: { 'Fn::GetAtt': [subscription, 'Arn'] } },
      CanonicalUrl: {
        Value: canonicalAlias
          ? `https://${canonicalAlias}`
          : { 'Fn::Join': ['', ['https://', domain]] },
      },
      AcsUrl: {
        Value: canonicalAlias
          ? `https://${canonicalAlias}/auth/saml/acs`
          : { 'Fn::Join': ['', ['https://', domain, '/auth/saml/acs']] },
      },
    });
    const [oac] = Object.keys(
      template.findResources('AWS::CloudFront::OriginAccessControl'),
    );
    return { distribution, subscription, acl, oac };
  }
  const initial = edge();
  const ids = enrollment(initial);
  expect(initial.toJSON().Parameters).not.toHaveProperty('PortalHostedZoneId');
  expect(initial.toJSON().Parameters).not.toHaveProperty(
    'PortalCertificateArn',
  );
  initial.resourceCountIs('AWS::Route53::RecordSet', 0);

  const staged = edge({ aliasPhase: 'staged', hostname });
  expect(enrollment(staged, true)).toEqual(ids);
  expect(enrollment(edge({ aliasPhase: 'default', hostname }))).toEqual(ids);
  for (const [name, accept, reject] of [
    [
      'PortalHostedZoneId',
      'Z01234567890123456',
      '/hostedzone/Z01234567890123456',
    ],
    [
      'PortalCertificateArn',
      `arn:aws:acm:us-east-1:${account}:certificate/00000000-0000-4000-8000-000000000000`,
      `arn:aws:acm:us-west-2:${account}:certificate/00000000-0000-4000-8000-000000000000`,
    ],
    [
      'PortalCertificateArn',
      `arn:aws:acm:us-east-1:${account}:certificate/00000000-0000-4000-8000-000000000000`,
      'arn:aws:acm:us-east-1:000011112222:certificate/00000000-0000-4000-8000-000000000000',
    ],
  ]) {
    const { Type, AllowedPattern, Default } = staged.toJSON().Parameters[name];
    expect(Type).toBe('String');
    expect(Default).toBeUndefined();
    expect(accept).toMatch(new RegExp(AllowedPattern));
    expect(reject).not.toMatch(new RegExp(AllowedPattern));
  }
  staged.hasResourceProperties('AWS::CloudFront::Distribution', {
    DistributionConfig: {
      Aliases: [hostname],
      ViewerCertificate: {
        AcmCertificateArn: { Ref: 'PortalCertificateArn' },
        MinimumProtocolVersion: 'TLSv1.2_2021',
        SslSupportMethod: 'sni-only',
      },
    },
  });
  staged.hasResourceProperties('AWS::Route53::RecordSet', {
    Name: `${hostname}.`,
    HostedZoneId: zoneRef,
    Type: 'A',
    AliasTarget: {
      DNSName: { 'Fn::GetAtt': [ids.distribution, 'DomainName'] },
      HostedZoneId: 'Z2FDTNDATAQYW2',
      EvaluateTargetHealth: false,
    },
  });
  const active = edge({ aliasPhase: 'active', hostname: 'Forge.Example.Com' });
  expect(enrollment(active, true, 'forge.example.com')).toEqual(ids);
  expect(distributionConfig(active)).toEqual(distributionConfig(staged));
  expect(active.findResources('AWS::Route53::RecordSet')).toEqual(
    staged.findResources('AWS::Route53::RecordSet'),
  );
});

const fifty =
  'AF AX AL DZ AS AD AO AI AQ AG AR AM AW AU AT AZ BS BH BD BB BY BE BZ BJ BM BT BO BQ BA BW BV BR IO BN BG BF BI KH CM CA CV KY CF TD CL CN CX CC CO KM'.split(
    ' ',
  );

it.each([50, 51])(
  'keeps exactly one negated country rule for %s approved country codes',
  (size) => {
    expect(fifty).toHaveLength(50);
    const allowedCountries = size === 50 ? fifty : [...fifty, 'CG'];
    const [acl] = Object.values(
      edge({ allowedCountries }).findResources('AWS::WAFv2::WebACL'),
    );
    const { Rules } = acl.Properties;
    expect(Rules).toHaveLength(4);
    const firstChunk = { GeoMatchStatement: { CountryCodes: fifty } };
    expect(Rules[0]).toMatchObject({ Action: { Block: {} }, Priority: 0 });
    expect(Rules[0].Statement).toEqual({
      NotStatement: {
        Statement:
          size === 50
            ? firstChunk
            : {
                OrStatement: {
                  Statements: [
                    firstChunk,
                    { GeoMatchStatement: { CountryCodes: ['CG'] } },
                  ],
                },
              },
      },
    });
  },
);

it('attaches exactly four Free-compatible, distribution-wide WAF rules in evaluation order', () => {
  const template = edge({ hostname });
  const { Scope, DefaultAction, Rules, CustomResponseBodies } =
    webAclProperties(template);
  expect(Scope).toBe('CLOUDFRONT');
  expect(DefaultAction).toEqual({ Allow: {} });
  expect(CustomResponseBodies).toBeUndefined();
  expect(distributionConfig(template).Aliases).toBeUndefined();
  expect(
    Rules.map(
      ({ Name, VisibilityConfig, ...rule }: Record<string, unknown>) => rule,
    ),
  ).toEqual([
    {
      Priority: 0,
      Action: { Block: {} },
      Statement: {
        NotStatement: {
          Statement: { GeoMatchStatement: { CountryCodes: ['US', 'DE'] } },
        },
      },
    },
    {
      Priority: 1,
      OverrideAction: { None: {} },
      Statement: {
        ManagedRuleGroupStatement: {
          Name: 'AWSManagedRulesAmazonIpReputationList',
          VendorName: 'AWS',
        },
      },
    },
    {
      Priority: 2,
      OverrideAction: { None: {} },
      Statement: {
        ManagedRuleGroupStatement: {
          Name: 'AWSManagedRulesKnownBadInputsRuleSet',
          VendorName: 'AWS',
        },
      },
    },
    {
      Priority: 3,
      Action: { Block: {} },
      Statement: {
        RateBasedStatement: {
          AggregateKeyType: 'IP',
          EvaluationWindowSec: 300,
          Limit: 1000,
        },
      },
    },
  ]);
  expect(
    Rules.every(
      (rule: { VisibilityConfig: { SampledRequestsEnabled: boolean } }) =>
        !rule.VisibilityConfig.SampledRequestsEnabled,
    ),
  ).toBe(true);
});

it.each(['staged', 'active'] as const)(
  'keeps the same four WAF entries with no hostname block in the %s phase',
  (aliasPhase) => {
    expect(webAclProperties(edge({ aliasPhase, hostname }))).toEqual(
      webAclProperties(edge()),
    );
  },
);

it.each(['staged', 'active'] as const)(
  'adds only the certificate and zone pins to the origin inputs in the %s phase',
  (aliasPhase) => {
    expect(
      Object.keys(edge({ aliasPhase, hostname }).toJSON().Parameters).sort(),
    ).toEqual([
      'PortalCertificateArn',
      'PortalHostedZoneId',
      'PortalOriginValue',
      'PortalRestApiId',
      'PortalStaticBucketName',
    ]);
  },
);

it.each(['default', 'staged', 'active'] as const)(
  'uses no edge code or error rewrites in the %s phase',
  (aliasPhase) => {
    const template = edge({ aliasPhase, hostname });
    const config = distributionConfig(template);
    expect(config.CustomErrorResponses).toBeUndefined();
    for (const behavior of [
      config.DefaultCacheBehavior,
      ...config.CacheBehaviors,
    ]) {
      expect(behavior).not.toHaveProperty('FunctionAssociations');
      expect(behavior).not.toHaveProperty('LambdaFunctionAssociations');
    }
    template.resourceCountIs('AWS::CloudFront::Function', 0);
    template.resourceCountIs('AWS::Lambda::Function', 0);
    template.resourceCountIs('AWS::Lambda::Version', 0);
  },
);

it('serves index.html at the distribution root and uses the private static origin for explicit object paths', () => {
  const config = distributionConfig(edge());
  expect(config.DefaultRootObject).toBe('index.html');
  expect(config.ViewerCertificate).toEqual({
    CloudFrontDefaultCertificate: true,
  });
  expect(config.DefaultCacheBehavior).toMatchObject({
    TargetOriginId: 'Static',
    ViewerProtocolPolicy: 'https-only',
    CachePolicyId: '658327ea-f89d-4fab-a63d-7e88639e58f6',
  });
});

it.each(['default', 'staged', 'active'] as const)(
  'uses the same static and uncached HTTPS Gateway origins and routing in the %s phase',
  (aliasPhase) => {
    const template = edge({ aliasPhase, hostname });
    const config = distributionConfig(template);
    expect(config.Enabled).toBe(true);
    expect(config.DefaultRootObject).toBe('index.html');
    expect(
      config.CacheBehaviors.map(
        (behavior: { PathPattern: string }) => behavior.PathPattern,
      ).sort(),
    ).toEqual(['/api', '/api/*', '/auth', '/auth/*']);
    expect(config.DefaultCacheBehavior).toMatchObject({
      TargetOriginId: 'Static',
      ViewerProtocolPolicy: 'https-only',
      CachePolicyId: '658327ea-f89d-4fab-a63d-7e88639e58f6',
    });
    for (const behavior of config.CacheBehaviors) {
      expect(behavior).toMatchObject({
        TargetOriginId: 'Gateway',
        CachePolicyId: '4135ea2d-6df8-44a3-9df3-4b5a84be39ad',
        OriginRequestPolicyId: 'b689b0a8-53d0-40ab-baf2-68738e2966ac',
        ViewerProtocolPolicy: 'https-only',
        AllowedMethods: [
          'GET',
          'HEAD',
          'OPTIONS',
          'PUT',
          'PATCH',
          'POST',
          'DELETE',
        ],
      });
    }
    const [oac] = Object.keys(
      template.findResources('AWS::CloudFront::OriginAccessControl'),
    );
    template.hasResourceProperties('AWS::CloudFront::OriginAccessControl', {
      OriginAccessControlConfig: {
        OriginAccessControlOriginType: 's3',
        SigningBehavior: 'always',
        SigningProtocol: 'sigv4',
      },
    });
    expect(config.OriginGroups).toBeUndefined();
    expect(config.Origins).toEqual([
      {
        Id: 'Static',
        DomainName: {
          'Fn::Join': [
            '',
            [{ Ref: 'PortalStaticBucketName' }, '.s3.us-west-2.amazonaws.com'],
          ],
        },
        S3OriginConfig: { OriginAccessIdentity: '' },
        OriginAccessControlId: { Ref: oac },
      },
      {
        Id: 'Gateway',
        DomainName: {
          'Fn::Join': [
            '',
            [
              { Ref: 'PortalRestApiId' },
              '.execute-api.us-west-2.amazonaws.com',
            ],
          ],
        },
        OriginPath: '/prod',
        CustomOriginConfig: {
          OriginProtocolPolicy: 'https-only',
          OriginSSLProtocols: ['TLSv1.2'],
        },
        OriginCustomHeaders: [
          {
            HeaderName: 'X-Portal-Origin',
            HeaderValue: { Ref: 'PortalOriginValue' },
          },
        ],
      },
    ]);
  },
);

it('requires only the scoped origin inputs by default and provisions no paid or unrelated edge resources', () => {
  const template = edge();
  expect(Object.keys(template.toJSON().Parameters).sort()).toEqual([
    'PortalOriginValue',
    'PortalRestApiId',
    'PortalStaticBucketName',
  ]);
  for (const [name, valid, denied] of [
    [
      'PortalRestApiId',
      'abcde12345',
      [
        'abcde12345.example.com',
        'https://other.example',
        'abcde12345/stage',
        'abcde123456',
      ],
    ],
    [
      'PortalStaticBucketName',
      'orgforgeportal-example',
      [
        'evil.example.com',
        'portal/path',
        'xx',
        'portal-s3alias',
        'a'.repeat(64),
      ],
    ],
  ] as const) {
    const { Type, AllowedPattern, Default } =
      template.toJSON().Parameters[name];
    expect(Type).toBe('String');
    expect(Default).toBeUndefined();
    expect(valid).toMatch(new RegExp(AllowedPattern));
    for (const value of denied)
      expect(value).not.toMatch(new RegExp(AllowedPattern));
  }
  expect(distributionConfig(template).Logging).toBeUndefined();
  template.hasParameter('PortalOriginValue', { Type: 'String', NoEcho: true });
  for (const type of [
    'AWS::CloudFront::CachePolicy',
    'AWS::CloudFront::OriginRequestPolicy',
    'AWS::WAFv2::LoggingConfiguration',
    'AWS::Logs::Delivery',
    'AWS::Cognito::UserPool',
    'AWS::Route53::HostedZone',
    'AWS::CertificateManager::Certificate',
  ]) {
    template.resourceCountIs(type, 0);
  }
  expect(JSON.stringify(template.toJSON())).not.toContain(identityCenterRegion);
  expect(JSON.stringify(template.toJSON())).not.toContain('BootstrapVersion');
});

it('only creates the owned public zone, then requests an exact DNS challenge after delegation verification', () => {
  const props = { account, homeRegion };
  expect(portalDomainStacks(new App(), props)).toEqual({});
  const pending = portalDomainStacks(new App(), { ...props, hostname });
  expect(pending.zone?.stackName).toBe('OrgForgePortalZone');
  expect(pending.zone?.region).toBe(homeRegion);
  expect(pending.certificate).toBeUndefined();
  const zone = Template.fromStack(pending.zone!);
  expect(JSON.stringify(zone.toJSON())).not.toContain('BootstrapVersion');
  const [zoneLogicalId] = Object.keys(
    zone.findResources('AWS::Route53::HostedZone'),
  );
  zone.hasResource('AWS::Route53::HostedZone', {
    DeletionPolicy: 'Retain',
    UpdateReplacePolicy: 'Retain',
    Properties: { Name: hostname },
  });
  zone.resourceCountIs('AWS::Route53::RecordSet', 0);
  zone.hasOutput('HostedZoneId', { Value: { Ref: zoneLogicalId } });
  zone.hasOutput('HostedZoneNameServers', {
    Value: {
      'Fn::Join': [',', { 'Fn::GetAtt': [zoneLogicalId, 'NameServers'] }],
    },
  });
  const ready = portalDomainStacks(new App(), {
    ...props,
    hostname,
    includeCertificate: true,
  });
  expect(
    Object.keys(
      Template.fromStack(ready.zone!).findResources('AWS::Route53::HostedZone'),
    ),
  ).toEqual([zoneLogicalId]);
  expect(ready.certificate?.region).toBe(edgeRegion);
  expect(ready.certificate?.stackName).toBe('OrgForgePortalCertificate');
  const certificate = Template.fromStack(ready.certificate!);
  expect(JSON.stringify(certificate.toJSON())).not.toContain(
    'BootstrapVersion',
  );
  const [certLogicalId] = Object.keys(
    certificate.findResources('AWS::CertificateManager::Certificate'),
  );
  certificate.hasResourceProperties('AWS::CertificateManager::Certificate', {
    DomainName: hostname,
    ValidationMethod: 'DNS',
    DomainValidationOptions: [{ DomainName: hostname, HostedZoneId: zoneRef }],
  });
  certificate.hasOutput('CertificateArn', { Value: { Ref: certLogicalId } });
  certificate.hasParameter('PortalHostedZoneId', {
    Type: 'String',
    AllowedPattern: '^Z[A-Z0-9]{1,31}$',
  });
  expect(certificate.toJSON().Parameters.PortalHostedZoneId).not.toHaveProperty(
    'Default',
  );
  certificate.resourceCountIs('AWS::Route53::RecordSet', 0);
  expect(() =>
    portalDomainStacks(new App(), {
      ...props,
      includeCertificate: true,
    }),
  ).toThrow();
});

it('refuses alias phases without an approved hostname and empty or invalid rule input', () => {
  expect(() => edge({ aliasPhase: 'staged' })).toThrow(/hostname/i);
  expect(() => edge({ aliasPhase: 'active' })).toThrow(/hostname/i);
  expect(() =>
    edge({ aliasPhase: 'unknown' as EdgeInputs['aliasPhase'], hostname }),
  ).toThrow(/alias phase/i);
  expect(() => edge({ allowedCountries: [] })).toThrow();
  expect(() => edge({ allowedCountries: ['XX'] })).toThrow();
});

it.each(['staged', 'active'] as const)(
  'accepts a DNS-valid alias longer than 200 bytes in the %s phase',
  (aliasPhase) => {
    const alias = `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(61)}.example.com`;
    expect(alias).toHaveLength(201);
    expect(
      distributionConfig(edge({ aliasPhase, hostname: alias })).Aliases,
    ).toEqual([alias]);
  },
);
