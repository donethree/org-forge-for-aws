import {
  BootstraplessSynthesizer,
  CfnOutput,
  CfnParameter,
  Stack,
} from 'aws-cdk-lib';
import {
  CachePolicy,
  CfnDistribution,
  CfnOriginAccessControl,
  OriginRequestPolicy,
} from 'aws-cdk-lib/aws-cloudfront';
import { CfnSubscription } from 'aws-cdk-lib/aws-pricingplanmanager';
import { CfnRecordSet } from 'aws-cdk-lib/aws-route53';
import { CfnWebACL } from 'aws-cdk-lib/aws-wafv2';
import type { Construct } from 'constructs';
import { PORTAL_API_STAGE } from '../packages/common/constructs/src/app/apis/portal-api.js';
import {
  EDGE_REGION,
  portalHostedZoneId,
  portalHostname,
  requirePortalCoordinates,
} from './domain.js';
import { portalOriginParameter, PORTAL_ORIGIN_HEADER } from './origin-input.js';

export interface EdgeInputs {
  homeRegion: string;
  /** Validated at the approved configuration boundary, in the original order. */
  allowedCountries: readonly string[];
  /** The approved custom hostname, never an endpoint or ownership readback. */
  hostname?: string;
  /** Build-time template variants; they do not attest to readiness to deploy. */
  aliasPhase?: 'default' | 'staged' | 'active';
}

const scopeMetrics = (metricName: string) => ({
  metricName,
  cloudWatchMetricsEnabled: true,
  sampledRequestsEnabled: false,
});

function managedRule(
  name: string,
  group: string,
  priority: number,
): CfnWebACL.RuleProperty {
  return {
    name,
    priority,
    overrideAction: { none: {} },
    visibilityConfig: scopeMetrics(name),
    statement: {
      managedRuleGroupStatement: { name: group, vendorName: 'AWS' },
    },
  };
}

function allowedCountryMatch(
  countries: readonly string[],
): CfnWebACL.StatementProperty {
  const chunks: CfnWebACL.StatementProperty[] = [];
  // WAF supports at most 50 country codes per GeoMatchStatement. Keep the
  // union under the same negated block so it consumes only one rule slot.
  for (let offset = 0; offset < countries.length; offset += 50) {
    chunks.push({
      geoMatchStatement: { countryCodes: countries.slice(offset, offset + 50) },
    });
  }
  return chunks.length === 1
    ? chunks[0]
    : { orStatement: { statements: chunks } };
}

/** Commercial AWS edge; origin, certificate, and zone readbacks are supplied by deployment. */
export class PortalEdgeStack extends Stack {
  constructor(
    scope: Construct,
    id: string,
    inputs: EdgeInputs & { account: string },
  ) {
    const {
      account,
      homeRegion,
      allowedCountries,
      aliasPhase = 'default',
    } = inputs;
    requirePortalCoordinates(account, homeRegion);
    if (!['default', 'staged', 'active'].includes(aliasPhase))
      throw new Error('Expected a valid portal alias phase');
    super(scope, id, {
      stackName: 'OrgForgePortalEdge',
      env: { account, region: EDGE_REGION },
      synthesizer: new BootstraplessSynthesizer(),
    });
    if (
      !allowedCountries.length ||
      new Set(allowedCountries).size !== allowedCountries.length ||
      allowedCountries.some(
        (country) =>
          !/^[A-Z]{2}$/.test(country) || ['XX', 'EU'].includes(country),
      )
    ) {
      throw new Error('Expected the approved nonempty WAF country allowlist');
    }
    const hostname =
      inputs.hostname === undefined
        ? undefined
        : portalHostname(inputs.hostname);
    if (aliasPhase !== 'default' && !hostname)
      throw new Error('Alias phase requires an approved hostname');
    const alias = aliasPhase === 'default' ? undefined : hostname;
    const activeHost = aliasPhase === 'active' ? alias : undefined;
    const zoneId = alias ? portalHostedZoneId(this) : undefined;
    const certificateArn = alias
      ? new CfnParameter(this, 'PortalCertificateArn', {
          type: 'String',
          allowedPattern: `^arn:aws:acm:${EDGE_REGION}:${account}:certificate/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$`,
          description:
            'Verified issued certificate ARN from OrgForgePortalCertificate for this hostname.',
        }).valueAsString
      : undefined;

    // Bind only the owned regional resources' IDs, not arbitrary origin URLs.
    const bucket = new CfnParameter(this, 'PortalStaticBucketName', {
      type: 'String',
      allowedPattern:
        '^(?!(?:xn--|sthree-|amzn-s3-demo-))(?!.*(?:-s3alias|--ol-s3|--x-s3|--table-s3)$)[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$',
      description:
        'Verified dotless name of the private REST bucket owned by OrgForgePortal.',
    }).valueAsString;
    const api = new CfnParameter(this, 'PortalRestApiId', {
      type: 'String',
      allowedPattern: '^[a-z0-9]{10}$',
      description: 'Verified Regional REST API ID owned by OrgForgePortal.',
    }).valueAsString;

    const originValue = portalOriginParameter(this);
    const waf = new CfnWebACL(this, 'PortalWebAcl', {
      scope: 'CLOUDFRONT',
      defaultAction: { allow: {} },
      visibilityConfig: scopeMetrics('OrgForgePortal'),
      rules: [
        {
          name: 'BlockUnlistedCountries',
          priority: 0,
          action: { block: {} },
          statement: {
            notStatement: {
              statement: allowedCountryMatch(allowedCountries),
            },
          },
          visibilityConfig: scopeMetrics('BlockUnlistedCountries'),
        },
        managedRule(
          'AmazonIpReputation',
          'AWSManagedRulesAmazonIpReputationList',
          1,
        ),
        managedRule(
          'KnownBadInputs',
          'AWSManagedRulesKnownBadInputsRuleSet',
          2,
        ),
        {
          name: 'ViewerRateLimit',
          priority: 3,
          action: { block: {} },
          statement: {
            rateBasedStatement: {
              aggregateKeyType: 'IP',
              evaluationWindowSec: 300,
              limit: 1000,
            },
          },
          visibilityConfig: scopeMetrics('ViewerRateLimit'),
        },
      ],
    });

    const oac = new CfnOriginAccessControl(this, 'PortalOac', {
      originAccessControlConfig: {
        name: 'OrgForgePortalOac',
        originAccessControlOriginType: 's3',
        signingBehavior: 'always',
        signingProtocol: 'sigv4',
      },
    });
    const distribution = new CfnDistribution(this, 'PortalDistribution', {
      distributionConfig: {
        enabled: true,
        defaultRootObject: 'index.html',
        webAclId: waf.attrArn,
        ...(alias && certificateArn
          ? {
              aliases: [alias],
              viewerCertificate: {
                acmCertificateArn: certificateArn,
                minimumProtocolVersion: 'TLSv1.2_2021',
                sslSupportMethod: 'sni-only',
              },
            }
          : { viewerCertificate: { cloudFrontDefaultCertificate: true } }),
        origins: [
          {
            id: 'Static',
            domainName: `${bucket}.s3.${homeRegion}.amazonaws.com`,
            originAccessControlId: oac.ref,
            s3OriginConfig: { originAccessIdentity: '' },
          },
          {
            id: 'Gateway',
            domainName: `${api}.execute-api.${homeRegion}.amazonaws.com`,
            originPath: `/${PORTAL_API_STAGE}`,
            originCustomHeaders: [
              { headerName: PORTAL_ORIGIN_HEADER, headerValue: originValue },
            ],
            customOriginConfig: {
              originProtocolPolicy: 'https-only',
              originSslProtocols: ['TLSv1.2'],
            },
          },
        ],
        defaultCacheBehavior: {
          targetOriginId: 'Static',
          viewerProtocolPolicy: 'https-only',
          cachePolicyId: CachePolicy.CACHING_OPTIMIZED.cachePolicyId,
          compress: true,
        },
        cacheBehaviors: ['/auth', '/auth/*', '/api', '/api/*'].map(
          (pathPattern) => ({
            pathPattern,
            targetOriginId: 'Gateway',
            viewerProtocolPolicy: 'https-only',
            allowedMethods: [
              'GET',
              'HEAD',
              'OPTIONS',
              'PUT',
              'PATCH',
              'POST',
              'DELETE',
            ],
            cachePolicyId: CachePolicy.CACHING_DISABLED.cachePolicyId,
            originRequestPolicyId:
              OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER
                .originRequestPolicyId,
          }),
        ),
      },
    });

    const distributionArn = `arn:aws:cloudfront::${account}:distribution/${distribution.ref}`;
    const subscription = new CfnSubscription(this, 'PortalFreeSubscription', {
      planFamily: 'CloudFront',
      planTier: 'FREE',
      usageLevel: 'DEFAULT',
      resourceArns: [
        distributionArn,
        waf.attrArn,
        ...(zoneId ? [`arn:aws:route53:::hostedzone/${zoneId}`] : []),
      ],
    });
    if (alias && zoneId) {
      new CfnRecordSet(this, 'PortalApexAlias', {
        hostedZoneId: zoneId,
        name: `${alias}.`,
        type: 'A',
        aliasTarget: {
          dnsName: distribution.attrDomainName,
          hostedZoneId: 'Z2FDTNDATAQYW2',
          evaluateTargetHealth: false,
        },
      });
    }
    const canonicalUrl = `https://${activeHost ?? distribution.attrDomainName}`;
    new CfnOutput(this, 'DistributionId', { value: distribution.ref });
    new CfnOutput(this, 'DistributionDomain', {
      value: distribution.attrDomainName,
    });
    new CfnOutput(this, 'DistributionArn', { value: distributionArn });
    new CfnOutput(this, 'WebAclArn', { value: waf.attrArn });
    new CfnOutput(this, 'SubscriptionArn', { value: subscription.attrArn });
    new CfnOutput(this, 'CanonicalUrl', { value: canonicalUrl });
    new CfnOutput(this, 'AcsUrl', { value: `${canonicalUrl}/auth/saml/acs` });
  }
}
