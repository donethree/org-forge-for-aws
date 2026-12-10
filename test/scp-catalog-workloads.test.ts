import { expect, test } from 'vitest';
import { scpListSchema } from '../lib/policies/catalog/contracts.js';
import { renderScp } from '../lib/policies/catalog/registry.js';

const render = (input: unknown) => renderScp(scpListSchema('project').parse([input])[0]);

test('only enumerated EC2 instance types and family patterns satisfy the RunInstances allowlist', () => {
  const id = 'compute.restrict-instance-types';
  expect(render({ id, allowedInstanceTypes: ['t4g.*', 't3.micro'] })).toEqual([{
    Sid: 'DenyUnapprovedInstanceTypes', Effect: 'Deny', Action: ['ec2:RunInstances'],
    Resource: 'arn:aws:ec2:*:*:instance/*',
    Condition: { StringNotLike: { 'ec2:InstanceType': ['t3.micro', 't4g.*'] } },
  }]);
  for (const values of [[], ['*'], ['t*.*'], ['t3.micro', 't3.micro'], ['t3.micro', 't3.*'], ['t3.?']]) {
    expect(scpListSchema('root').safeParse([{ id, allowedInstanceTypes: values }]).success).toBe(false);
  }
});

test('NAT restriction denies creation but does not interfere with deleting an existing gateway', () => {
  expect(render('network.restrict-nat-gateways')).toEqual([{
    Sid: 'DenyNatGatewayCreation', Effect: 'Deny', Action: ['ec2:CreateNatGateway'], Resource: '*',
  }]);
});

test('volume creation encryption targets only newly created volumes with an unencrypted context', () => {
  expect(render('storage.require-ebs-encryption')).toEqual([{
    Sid: 'DenyUnencryptedEbsVolumeCreation', Effect: 'Deny', Action: ['ec2:CreateVolume'],
    Resource: 'arn:aws:ec2:*:*:volume/*', Condition: { Bool: { 'ec2:Encrypted': 'false' } },
  }]);
});

test('encryption at instance launch is independent of CreateVolume and launch-template writes', () => {
  expect(render('storage.require-ebs-encryption-at-launch')).toEqual([{
    Sid: 'DenyUnencryptedEbsVolumeAtLaunch', Effect: 'Deny', Action: ['ec2:RunInstances'],
    Resource: 'arn:aws:ec2:*:*:volume/*', Condition: { Bool: { 'ec2:Encrypted': 'false' } },
  }]);
});

test('IMDSv2 launch and downgrade restrictions act on different request paths', () => {
  const resource = 'arn:aws:ec2:*:*:instance/*';
  expect(render('compute.require-imdsv2')).toEqual([{
    Sid: 'DenyInstanceLaunchWithoutImdsv2', Effect: 'Deny', Action: ['ec2:RunInstances'], Resource: resource,
    Condition: { StringNotEquals: { 'ec2:MetadataHttpTokens': 'required' } },
  }]);
  expect(render('compute.deny-imdsv2-downgrade')).toEqual([{
    Sid: 'DenyImdsv2Downgrade', Effect: 'Deny', Action: ['ec2:ModifyInstanceMetadataOptions'], Resource: resource,
    Condition: { StringEquals: { 'ec2:MetadataHttpTokens': 'optional' } },
  }]);
});

test.each([
  ['network.deny-default-vpc-creation', ['ec2:CreateDefaultSubnet', 'ec2:CreateDefaultVpc']],
  ['network.deny-flow-log-deletion', ['ec2:DeleteFlowLogs']],
  ['storage.protect-ebs-encryption-default', ['ec2:DisableEbsEncryptionByDefault']],
  ['compute.protect-ami-public-access-block', ['ec2:DisableImageBlockPublicAccess']],
  ['compute.deny-serial-console-enable', ['ec2:EnableSerialConsoleAccess']],
] as const)('%s confines its deny to the named operation set', (id, actions) => {
  expect(render(id)).toEqual([{ Sid: expect.any(String), Effect: 'Deny', Action: actions, Resource: '*' }]);
});

test('credential delivery protection denies only requests using IMDSv1 role credentials', () => {
  expect(render('compute.deny-imdsv1-credentials')).toEqual([{
    Sid: 'DenyImdsv1RoleCredentials', Effect: 'Deny', Resource: '*', Action: ['*'],
    Condition: { NumericLessThan: { 'ec2:RoleDelivery': '2.0' } },
  }]);
});

test('metadata hop-limit restriction does not deny requests whose context does not contain a hop limit', () => {
  expect(render('compute.limit-imds-hop-count')).toEqual([{
    Sid: 'DenyImdsHopCountAboveTwo', Effect: 'Deny', Resource: 'arn:aws:ec2:*:*:instance/*',
    Action: ['ec2:RunInstances', 'ec2:ModifyInstanceMetadataOptions'],
    Condition: { NumericGreaterThan: { 'ec2:MetadataHttpPutResponseHopLimit': '2' } },
  }]);
});

test.each([
  ['network.restrict-internet-gateways', ['ec2:AttachInternetGateway', 'ec2:CreateEgressOnlyInternetGateway', 'ec2:CreateInternetGateway']],
  ['network.restrict-internet-gateway-removal', ['ec2:DeleteEgressOnlyInternetGateway', 'ec2:DeleteInternetGateway', 'ec2:DetachInternetGateway']],
  ['network.restrict-carrier-gateways', ['ec2:CreateCarrierGateway', 'ec2:DeleteCarrierGateway']],
  ['network.restrict-local-gateway-routing', ['ec2:CreateLocalGatewayRoute', 'ec2:CreateLocalGatewayRouteTableVpcAssociation', 'ec2:DeleteLocalGatewayRoute', 'ec2:DeleteLocalGatewayRouteTableVpcAssociation']],
  ['network.restrict-vpc-peering', ['ec2:AcceptVpcPeeringConnection', 'ec2:CreateVpcPeeringConnection']],
  ['cost.deny-ec2-reserved-commitments', ['ec2:AcceptReservedInstancesExchangeQuote', 'ec2:PurchaseHostReservation', 'ec2:PurchaseReservedInstancesOffering']],
  ['network.restrict-vpc-endpoint-admission', ['ec2:AcceptVpcEndpointConnections', 'ec2:RejectVpcEndpointConnections']],
  ['network.restrict-network-insights-paths', ['ec2:CreateNetworkInsightsPath', 'ec2:DeleteNetworkInsightsPath']],
  ['network.restrict-nat-gateway-deletion', ['ec2:DeleteNatGateway']],
  ['network.restrict-vpc-peering-removal', ['ec2:DeleteVpcPeeringConnection', 'ec2:RejectVpcPeeringConnection']],
] as const)('%s does not deny unrelated lifecycle operations', (id, actions) => {
  expect(render(id)).toEqual([{ Sid: expect.any(String), Effect: 'Deny', Action: actions, Resource: '*' }]);
});

test('a fail-closed encryption option denies absent evidence only on the RunInstances volume', () => {
  expect(render('storage.require-ebs-encryption-context-at-launch')).toEqual([{
    Sid: 'DenyEbsLaunchWithoutEncryptionEvidence', Effect: 'Deny', Action: ['ec2:RunInstances'],
    Resource: 'arn:aws:ec2:*:*:volume/*', Condition: { BoolIfExists: { 'ec2:Encrypted': 'false' } },
  }]);
});

test.each([
  ['network.restrict-vpc-management', 'ec2:CreateVpc', 'ec2:CreateNatGateway'],
  ['network.restrict-transit-gateways', 'ec2:AcceptTransitGatewayVpcAttachment', 'ec2:CreateVpc'],
  ['network.restrict-site-to-site-vpn', 'ec2:CreateVpnConnection', 'ec2:CreateClientVpnEndpoint'],
  ['network.restrict-client-vpn', 'ec2:CreateClientVpnEndpoint', 'ec2:CreateVpnConnection'],
  ['network.restrict-global-accelerator', 'globalaccelerator:CreateAccelerator', 'globalaccelerator:DeleteAccelerator'],
] as const)('%s scopes network governance by service and feature', (id, denied, outOfScope) => {
  const actions = render(id).flatMap((statement) => statement.Action ?? []);
  expect(actions).toContain(denied);
  expect(actions).not.toContain(outOfScope);
  expect(actions.every((action) => !action.includes('*'))).toBe(true);
});
