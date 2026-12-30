import type { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { DescribeAccountCommand, DescribeOrganizationCommand, type OrganizationsClient } from '@aws-sdk/client-organizations';
import { GetCallerIdentityCommand, type STSClient } from '@aws-sdk/client-sts';
import { z } from 'zod';
import { OrganizationConfig } from '../config/schema.js';
import { createInventoryReader } from '../inventory/cfn-adapter.js';
import { installationIdentity } from '../inventory/types.js';
import { readPortalFoundationData } from './bindings.js';
import type { PortalDeploymentBindings } from './contracts.js';
import { writePrivatePortalBindingsEnvelope, type PortalProducerDigestExport } from './producer-envelope.js';
import { portalReleaseRevisionSchema } from './release.js';

/** Privileged code supplies these already scoped clients separately from source input. No default clients, credentials or fallback roles. */
export type PortalNativeClients = {
  managementSts: Pick<STSClient, 'send'>;
  organizations: Pick<OrganizationsClient, 'send'>;
  managementCfn: Pick<CloudFormationClient, 'send'>;
  orgInfraCfn: Pick<CloudFormationClient, 'send'>;
};

const sourceSchema = z.strictObject({ config: OrganizationConfig, approvedRevision: portalReleaseRevisionSchema, actualInputRevision: portalReleaseRevisionSchema });

/**
 * Returns the exact UTF-8 bytes for a private bindings.json. Revision agreement is
 * not provenance: a future caller must pin approval, source checkout, action and
 * client scopes independently. The adapter cannot authorize activation or install.
 */
export async function produceClosedPortalBindings(source: unknown, clients: PortalNativeClients): Promise<Uint8Array> {
  const input = sourceSchema.safeParse(source);
  if (!input.success || input.data.approvedRevision !== input.data.actualInputRevision) throw new Error('invalid portal bindings input or revision');
  const { config, approvedRevision: revision } = input.data;
  if (!config.portal.enabled) throw new Error('portal bindings refused for disabled portal');

  try {
    const caller = await clients.managementSts.send(new GetCallerIdentityCommand({}));
    const { Organization: org } = await clients.organizations.send(new DescribeOrganizationCommand({}));
    const managementAccountId = org?.MasterAccountId;
    const organizationId = org?.Id;
    if (!managementAccountId || !organizationId || managementAccountId !== caller.Account ||
        org?.Arn !== `arn:aws:organizations::${managementAccountId}:organization/${organizationId}`) {
      throw new Error('management caller or organization mismatch');
    }

    // The approved name and regional route must be confirmed by steady native inventory.
    const installation = installationIdentity({ managementAccountId, organizationId, organizationName: config.organizationName, homeRegion: config.homeRegion });
    const orgInfra = createInventoryReader(clients.orgInfraCfn);
    const data = await readPortalFoundationData({
      config, installation, inventoryReader: createInventoryReader(clients.managementCfn),
      readMemberStack: (target) => orgInfra.readStack(target.stackName),
      async readAccount(id) {
        const { Account: account } = await clients.organizations.send(new DescribeAccountCommand({ AccountId: id }));
        return { accountId: account?.Id ?? '', state: account?.State ?? '' };
      },
    });
    // No runtime principal/readback contract exists yet. Never substitute management visibility or guess a primary Region.
    const binding = {
      version: 1, mode: 'closed', installationId: installation.installationId, orgInfraAccountId: data.orgInfraAccountId,
      homeRegion: installation.homeRegion, revision, ownedStacks: {}, data,
    } satisfies PortalDeploymentBindings;
    return Buffer.from(`${JSON.stringify(binding)}\n`, 'utf8');
  } catch {
    // Never include SDK errors, raw outputs, policies, user data, or pagination tokens in diagnostics.
    throw new Error('portal native foundation evidence is unavailable');
  }
}

/** Write the private artifact into a fresh directory under a trusted parent. No output or export on failed evidence. */
export async function writeClosedPortalBindings(
  source: unknown, clients: PortalNativeClients, output: string,
): Promise<PortalProducerDigestExport<'bindings'>> {
  const bytes = await produceClosedPortalBindings(source, clients);
  return writePrivatePortalBindingsEnvelope(output, bytes);
}
