import { z } from 'zod';
import { fixedDeny, type FixedScpDefinition } from './fixed-definition.js';

export const ec2Reference = 'https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazonec2.html';
export const ec2Instance = 'arn:aws:ec2:*:*:instance/*';
const ec2Volume = 'arn:aws:ec2:*:*:volume/*';
const globalAcceleratorReference = 'https://docs.aws.amazon.com/service-authorization/latest/reference/list_awsglobalaccelerator.html';
const ec2Actions = (...actions: string[]) => actions.map((action) => `ec2:${action}`);
export const instanceTypesScpId = 'compute.restrict-instance-types';
export const instanceTypesSelection = z.strictObject({
  id: z.literal(instanceTypesScpId),
  allowedInstanceTypes: z.array(z.string().regex(/^[a-z][a-z0-9-]*\.(?:[a-z0-9][a-z0-9-]*|\*)$/, 'use an EC2 instance type or a family.* pattern')).min(1)
    .refine((types) => {
      const patterns = new Set(types);
      return patterns.size === types.length && !types.some((type) => !type.endsWith('.*') && patterns.has(`${type.split('.')[0]}.*`));
    }, 'avoid duplicate or overlapping EC2 instance-type patterns'),
});

function denyUnencryptedVolume(sid: string, action: 'CreateVolume' | 'RunInstances', coverage: string): FixedScpDefinition {
  return { coverage, limitations: 'Applies only when AWS supplies ec2:Encrypted=false for the volume. No retroactive encryption.',
    prerequisites: 'Configure encryption for legitimate volume creation.', references: [ec2Reference],
    statements: [{ Sid: sid, Effect: 'Deny', Action: [`ec2:${action}`], Resource: ec2Volume,
      Condition: { Bool: { 'ec2:Encrypted': 'false' } } }] };
}

export const workloadControls = {
  'network.restrict-nat-gateways': fixedDeny('DenyNatGatewayCreation', ['ec2:CreateNatGateway'], ec2Reference,
    'Deny NAT gateway creation.', 'Does not block deletion, other egress paths, or existing NAT use.'),
  'network.restrict-nat-gateway-deletion': fixedDeny('DenyNatGatewayDeletion', ['ec2:DeleteNatGateway'], ec2Reference,
    'Deny deleting NAT gateways.', 'Does not deny creation or protect routes through a NAT gateway.'),
  'storage.require-ebs-encryption': denyUnencryptedVolume('DenyUnencryptedEbsVolumeCreation', 'CreateVolume',
    'Deny CreateVolume when the new EBS volume is evaluated as unencrypted.'),
  'storage.require-ebs-encryption-at-launch': denyUnencryptedVolume('DenyUnencryptedEbsVolumeAtLaunch', 'RunInstances',
    'Deny RunInstances when a new EBS volume is evaluated as unencrypted.'),
  'storage.require-ebs-encryption-context-at-launch': {
    coverage: 'Deny RunInstances unless the authorization context reports the new EBS volume is encrypted.',
    limitations: 'Also denies absent encryption context, which can block launches relying on defaults. Does not retrofit volumes or constrain launch-template APIs.',
    prerequisites: 'Choose this instead of the less strict launch encryption control.', references: [ec2Reference],
    statements: [{ Sid: 'DenyEbsLaunchWithoutEncryptionEvidence', Effect: 'Deny', Action: ['ec2:RunInstances'], Resource: ec2Volume,
      Condition: { BoolIfExists: { 'ec2:Encrypted': 'false' } } }],
  },
  'compute.require-imdsv2': {
    coverage: 'Deny RunInstances unless metadata token mode is required in the request context.',
    limitations: 'Does not modify existing instances or block other launch APIs.', prerequisites: 'Workloads that use instance metadata must support IMDSv2.',
    references: [ec2Reference], statements: [{ Sid: 'DenyInstanceLaunchWithoutImdsv2', Effect: 'Deny', Action: ['ec2:RunInstances'],
      Resource: ec2Instance, Condition: { StringNotEquals: { 'ec2:MetadataHttpTokens': 'required' } } }],
  },
  'compute.deny-imdsv2-downgrade': {
    coverage: 'Deny setting instance metadata token mode to optional.', limitations: 'Does not retrofit instances or set account defaults.',
    prerequisites: '', references: [ec2Reference], statements: [{ Sid: 'DenyImdsv2Downgrade', Effect: 'Deny', Action: ['ec2:ModifyInstanceMetadataOptions'],
      Resource: ec2Instance, Condition: { StringEquals: { 'ec2:MetadataHttpTokens': 'optional' } } }],
  },
  'compute.deny-imdsv1-credentials': {
    coverage: 'Deny requests made with EC2 role credentials delivered through IMDSv1.',
    limitations: 'Only requests where ec2:RoleDelivery is present and below 2.0 are denied; this does not configure the metadata service.',
    prerequisites: 'Workloads must retrieve credentials through IMDSv2.', references: [ec2Reference],
    statements: [{ Sid: 'DenyImdsv1RoleCredentials', Effect: 'Deny', Action: ['*'], Resource: '*',
      Condition: { NumericLessThan: { 'ec2:RoleDelivery': '2.0' } } }],
  },
  'compute.limit-imds-hop-count': {
    coverage: 'Deny launch and metadata option changes with a metadata PUT response hop limit above two.',
    limitations: 'Applies only when AWS provides the hop limit in the request context; no retrofit or credential restriction.',
    prerequisites: '', references: [ec2Reference],
    statements: [{ Sid: 'DenyImdsHopCountAboveTwo', Effect: 'Deny', Action: ['ec2:RunInstances', 'ec2:ModifyInstanceMetadataOptions'],
      Resource: ec2Instance, Condition: { NumericGreaterThan: { 'ec2:MetadataHttpPutResponseHopLimit': '2' } } }],
  },
  'network.deny-default-vpc-creation': fixedDeny('DenyDefaultNetworkCreation', ['ec2:CreateDefaultSubnet', 'ec2:CreateDefaultVpc'], ec2Reference,
    'Deny requests to create default VPCs and subnets.', 'Does not remove defaults, prevent custom networks or alter AWS-created default state.'),
  'network.deny-flow-log-deletion': fixedDeny('DenyVpcFlowLogDeletion', ['ec2:DeleteFlowLogs'], ec2Reference,
    'Deny deletion of EC2 VPC flow log subscriptions.', 'Does not protect logs in their delivery destination or require subscriptions.'),
  'storage.protect-ebs-encryption-default': fixedDeny('DenyDisablingDefaultEbsEncryption', ['ec2:DisableEbsEncryptionByDefault'], ec2Reference,
    'Deny disabling EBS encryption by default.', 'Does not enable encryption or change existing volumes.', 'Enable the intended Region defaults separately.'),
  'compute.protect-ami-public-access-block': fixedDeny('DenyDisablingAmiPublicAccessBlock', ['ec2:DisableImageBlockPublicAccess'], ec2Reference,
    'Deny disabling AMI Block Public Access.', 'Does not enable the setting or make previously public AMIs private.'),
  'compute.deny-serial-console-enable': fixedDeny('DenyEc2SerialConsoleEnable', ['ec2:EnableSerialConsoleAccess'], ec2Reference,
    'Deny enabling the EC2 serial console at account level.', 'Does not disable existing serial console access.'),
  'cost.deny-ec2-reserved-commitments': fixedDeny('DenyNewEc2ReservedCommitments',
    ec2Actions('AcceptReservedInstancesExchangeQuote', 'PurchaseHostReservation', 'PurchaseReservedInstancesOffering'), ec2Reference,
    'Deny accepting EC2 Reserved Instance exchange quotes and buying EC2 Reserved Instances or Dedicated Host reservations.',
    'Does not cancel contracts or cover Savings Plans, on-demand use or other service reservations.'),
  'network.restrict-internet-gateways': fixedDeny('DenyInternetGatewayExpansion',
    ec2Actions('AttachInternetGateway', 'CreateEgressOnlyInternetGateway', 'CreateInternetGateway'), ec2Reference,
    'Deny creating internet gateways and attaching ordinary internet gateways to VPCs.',
    'Does not affect existing gateways or guarantee no public connectivity.'),
  'network.restrict-internet-gateway-removal': fixedDeny('DenyInternetGatewayRemoval',
    ec2Actions('DeleteEgressOnlyInternetGateway', 'DeleteInternetGateway', 'DetachInternetGateway'), ec2Reference,
    'Deny deleting internet gateways and detaching ordinary internet gateways from VPCs.',
    'Can block network teardown. Does not prevent creating gateways or changing routes.'),
  'network.restrict-carrier-gateways': fixedDeny('DenyCarrierGatewayManagement',
    ec2Actions('CreateCarrierGateway', 'DeleteCarrierGateway'), ec2Reference,
    'Deny creating and deleting carrier gateways.', 'Does not change existing carrier gateway routes or prevent other gateway types.'),
  'network.restrict-local-gateway-routing': fixedDeny('DenyLocalGatewayRoutingChanges',
    ec2Actions('CreateLocalGatewayRoute', 'CreateLocalGatewayRouteTableVpcAssociation', 'DeleteLocalGatewayRoute', 'DeleteLocalGatewayRouteTableVpcAssociation'), ec2Reference,
    'Deny adding and removing Outposts local gateway routes and route table VPC associations.',
    'Does not deny ModifyLocalGatewayRoute, interrupt traffic on existing routes, or govern ordinary VPC route tables.'),
  'network.restrict-vpc-peering': fixedDeny('DenyVpcPeeringExpansion', ec2Actions('AcceptVpcPeeringConnection', 'CreateVpcPeeringConnection'), ec2Reference,
    'Deny creating and accepting VPC peering connections.', 'Does not delete existing peers, deny their deletion, or restrict other network links.'),
  'network.restrict-vpc-peering-removal': fixedDeny('DenyVpcPeeringRemoval', ec2Actions('DeleteVpcPeeringConnection', 'RejectVpcPeeringConnection'), ec2Reference,
    'Deny deleting or rejecting VPC peering connections.', 'Does not deny creating or accepting peers or restrict other network links.'),
  'network.restrict-vpc-endpoint-admission': fixedDeny('DenyVpcEndpointConnectionAdmissionChanges',
    ec2Actions('AcceptVpcEndpointConnections', 'RejectVpcEndpointConnections'), ec2Reference,
    'Deny accepting or rejecting requested VPC endpoint service connections.', 'Does not delete existing endpoints or restrict endpoint creation.'),
  'network.restrict-network-insights-paths': fixedDeny('DenyNetworkInsightsPathLifecycle',
    ec2Actions('CreateNetworkInsightsPath', 'DeleteNetworkInsightsPath'), ec2Reference,
    'Deny creating and deleting EC2 Network Insights paths.', 'Does not disable networking or change paths that already exist.'),
  'network.restrict-vpc-management': fixedDeny('DenyVpcNetworkManagement', ec2Actions(
    'AssociateRouteTable', 'AssociateSubnetCidrBlock', 'AssociateVpcCidrBlock', 'CreateDhcpOptions', 'CreateManagedPrefixList',
    'CreateNetworkAcl', 'CreateNetworkAclEntry', 'CreateRoute', 'CreateRouteTable', 'CreateSubnet', 'CreateVpc', 'DeleteDhcpOptions',
    'DeleteManagedPrefixList', 'DeleteNetworkAcl', 'DeleteNetworkAclEntry', 'DeleteRoute', 'DeleteRouteTable', 'DeleteSubnet', 'DeleteVpc',
    'DisassociateRouteTable', 'DisassociateSubnetCidrBlock', 'DisassociateVpcCidrBlock', 'ModifyManagedPrefixList', 'ModifyVpcAttribute',
    'ReplaceNetworkAclAssociation', 'ReplaceNetworkAclEntry', 'ReplaceRoute', 'ReplaceRouteTableAssociation'), ec2Reference,
    'Deny managing ordinary VPCs, subnets, routes, route tables, network ACLs, DHCP options and managed prefix lists.',
    'Not a ban on every VPC feature; gateway and peering operations have separate controls.'),
  'network.restrict-transit-gateways': fixedDeny('DenyTransitGatewayManagement', ec2Actions(
    'AcceptTransitGatewayMulticastDomainAssociations', 'AcceptTransitGatewayPeeringAttachment', 'AcceptTransitGatewayVpcAttachment',
    'AssociateTransitGatewayMulticastDomain', 'AssociateTransitGatewayRouteTable', 'CreateTransitGateway', 'CreateTransitGatewayConnect',
    'CreateTransitGatewayConnectPeer', 'CreateTransitGatewayMulticastDomain', 'CreateTransitGatewayPeeringAttachment',
    'CreateTransitGatewayPrefixListReference', 'CreateTransitGatewayRoute', 'CreateTransitGatewayRouteTable', 'CreateTransitGatewayVpcAttachment',
    'DeleteTransitGateway', 'DeleteTransitGatewayConnect', 'DeleteTransitGatewayConnectPeer', 'DeleteTransitGatewayMulticastDomain',
    'DeleteTransitGatewayPeeringAttachment', 'DeleteTransitGatewayPrefixListReference', 'DeleteTransitGatewayRoute',
    'DeleteTransitGatewayRouteTable', 'DeleteTransitGatewayVpcAttachment', 'DisassociateTransitGatewayMulticastDomain',
    'DisassociateTransitGatewayRouteTable', 'ModifyTransitGateway', 'ModifyTransitGatewayPrefixListReference', 'ModifyTransitGatewayVpcAttachment',
    'RejectTransitGatewayMulticastDomainAssociations', 'RejectTransitGatewayPeeringAttachment', 'RejectTransitGatewayVpcAttachment',
    'ReplaceTransitGatewayRoute'), ec2Reference,
    'Deny selected Transit Gateway, attachment, route, multicast and Connect lifecycle operations.',
    'May prevent maintenance or teardown; does not interrupt forwarding through existing resources.'),
  'network.restrict-site-to-site-vpn': fixedDeny('DenySiteToSiteVpnManagement', ec2Actions(
    'AttachVpnGateway', 'CreateCustomerGateway', 'CreateVpnConnection', 'CreateVpnConnectionRoute', 'CreateVpnGateway', 'DeleteCustomerGateway',
    'DeleteVpnConnection', 'DeleteVpnConnectionRoute', 'DeleteVpnGateway', 'DetachVpnGateway', 'ModifyVpnConnection', 'ModifyVpnConnectionOptions'),
    ec2Reference, 'Deny managing Site-to-Site VPN connections, routes and gateways.', 'Does not affect Client VPN or interrupt established tunnels.'),
  'network.restrict-client-vpn': fixedDeny('DenyClientVpnManagement', ec2Actions(
    'ApplySecurityGroupsToClientVpnTargetNetwork', 'AssociateClientVpnTargetNetwork', 'AuthorizeClientVpnIngress', 'CreateClientVpnEndpoint',
    'CreateClientVpnRoute', 'DeleteClientVpnEndpoint', 'DeleteClientVpnRoute', 'DisassociateClientVpnTargetNetwork', 'ModifyClientVpnEndpoint',
    'RevokeClientVpnIngress', 'TerminateClientVpnConnections'), ec2Reference,
    'Deny managing Client VPN endpoints, networks, ingress, routes, and session termination.',
    'Does not disconnect existing clients or affect Site-to-Site VPN.'),
  'network.restrict-global-accelerator': fixedDeny('DenyGlobalAcceleratorExpansion', [
    'globalaccelerator:AddEndpoints', 'globalaccelerator:CreateAccelerator', 'globalaccelerator:CreateCrossAccountAttachment',
    'globalaccelerator:CreateCustomRoutingAccelerator', 'globalaccelerator:CreateCustomRoutingEndpointGroup',
    'globalaccelerator:CreateCustomRoutingListener', 'globalaccelerator:CreateEndpointGroup', 'globalaccelerator:CreateListener',
    'globalaccelerator:UpdateAccelerator', 'globalaccelerator:UpdateAcceleratorAttributes', 'globalaccelerator:UpdateCrossAccountAttachment',
    'globalaccelerator:UpdateCustomRoutingAccelerator', 'globalaccelerator:UpdateCustomRoutingAcceleratorAttributes',
    'globalaccelerator:UpdateCustomRoutingListener', 'globalaccelerator:UpdateEndpointGroup', 'globalaccelerator:UpdateListener',
  ], globalAcceleratorReference, 'Deny selected creation and update operations for Global Accelerator resources.',
  'Does not remove existing accelerators or control other public endpoints.'),
} as const satisfies Record<string, FixedScpDefinition>;
