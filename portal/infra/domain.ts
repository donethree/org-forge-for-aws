import {
  BootstraplessSynthesizer,
  CfnOutput,
  CfnParameter,
  Fn,
  RemovalPolicy,
  Stack,
} from 'aws-cdk-lib';
import { CfnCertificate } from 'aws-cdk-lib/aws-certificatemanager';
import { CfnHostedZone } from 'aws-cdk-lib/aws-route53';
import { RegionInfo } from 'aws-cdk-lib/region-info';
import type { Construct } from 'constructs';

export const EDGE_REGION = 'us-east-1';

export function requirePortalCoordinates(account: string, homeRegion: string) {
  if (
    !/^\d{12}$/.test(account) ||
    RegionInfo.get(homeRegion).partition !== 'aws'
  ) {
    throw new Error(
      'Expected the approved org-infra account and commercial AWS home Region',
    );
  }
}

/** Exact owned public child zone ID, not a path/ARN or parent zone. */
export function portalHostedZoneId(stack: Stack): string {
  return new CfnParameter(stack, 'PortalHostedZoneId', {
    type: 'String',
    allowedPattern: '^Z[A-Z0-9]{1,31}$',
    description:
      'Verified physical ID of the public child zone owned by OrgForgePortalZone.',
  }).valueAsString;
}

/** Guard the deployment boundary; the operator hostname was already validated. */
export function portalHostname(hostname: string): string {
  if (
    hostname.length > 253 ||
    !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(
      hostname,
    )
  ) {
    throw new Error('Expected a portal DNS hostname');
  }
  return hostname.toLowerCase();
}

export interface PortalDomainInputs {
  account: string;
  homeRegion: string;
  hostname?: string;
  /** Build the certificate phase template. Deploy it only after verifying delegation. */
  includeCertificate?: boolean;
}

/** No parent-zone access and no cross-Region imports or lookups. */
export function portalDomainStacks(
  scope: Construct,
  inputs: PortalDomainInputs,
): {
  zone?: Stack;
  certificate?: Stack;
} {
  const { account, homeRegion, includeCertificate } = inputs;
  if (inputs.hostname === undefined) {
    if (includeCertificate)
      throw new Error('Certificate phase requires an approved hostname');
    return {};
  }
  requirePortalCoordinates(account, homeRegion);
  const hostname = portalHostname(inputs.hostname);
  const zone = new Stack(scope, 'OrgForgePortalZone', {
    stackName: 'OrgForgePortalZone',
    env: { account, region: homeRegion },
    synthesizer: new BootstraplessSynthesizer(),
  });
  const hostedZone = new CfnHostedZone(zone, 'PortalZone', { name: hostname });
  hostedZone.applyRemovalPolicy(RemovalPolicy.RETAIN);
  new CfnOutput(zone, 'HostedZoneId', { value: hostedZone.ref });
  new CfnOutput(zone, 'HostedZoneNameServers', {
    value: Fn.join(',', hostedZone.attrNameServers),
  });
  if (!includeCertificate) return { zone };

  const certificate = new Stack(scope, 'OrgForgePortalCertificate', {
    stackName: 'OrgForgePortalCertificate',
    env: { account, region: EDGE_REGION },
    synthesizer: new BootstraplessSynthesizer(),
  });
  const hostedZoneId = portalHostedZoneId(certificate);
  // ACM/CloudFormation manage the validation CNAME in the child zone. It is
  // not the CloudFront alias record; do not remove the CNAME on alias cutover.
  const viewerCertificate = new CfnCertificate(
    certificate,
    'PortalCertificate',
    {
      domainName: hostname,
      validationMethod: 'DNS',
      domainValidationOptions: [{ domainName: hostname, hostedZoneId }],
    },
  );
  new CfnOutput(certificate, 'CertificateArn', {
    value: viewerCertificate.ref,
  });
  return { zone, certificate };
}
