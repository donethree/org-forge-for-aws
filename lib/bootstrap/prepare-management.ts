import { CreateOrganizationCommand, DescribeOrganizationCommand, type OrganizationsClient } from '@aws-sdk/client-organizations';
import { GetCallerIdentityCommand, type STSClient } from '@aws-sdk/client-sts';
import type { CreatedOrganization } from '../inventory/manifest.js';
import { installationIdentity, type InstallationIdentity } from '../inventory/types.js';
import type { PreflightResult } from './preflight.js';

interface OrganizationDescription { id: string; managementAccountId: string; featureSet: string }
export interface ManagementPreparationClients {
  caller(): Promise<string>;
  describe(): Promise<OrganizationDescription | null>;
  createAllFeatures(): Promise<OrganizationDescription>;
}

/** Only the service's positive not-in-use exception is absence; denied/unknown data never permits creation. */
export function createManagementPreparationClients(input: { orgs: OrganizationsClient; sts: STSClient }): ManagementPreparationClients {
  const description = (o: { Id?: string; MasterAccountId?: string; FeatureSet?: string } | undefined): OrganizationDescription => ({
    id: o?.Id ?? '', managementAccountId: o?.MasterAccountId ?? '', featureSet: o?.FeatureSet ?? '',
  });
  return {
    async caller() { return (await input.sts.send(new GetCallerIdentityCommand({}))).Account ?? ''; },
    async describe() {
      try { return description((await input.orgs.send(new DescribeOrganizationCommand({}))).Organization); }
      catch (error) { if (error instanceof Error && error.name === 'AWSOrganizationsNotInUseException') return null; throw error; }
    },
    async createAllFeatures() { return description((await input.orgs.send(new CreateOrganizationCommand({ FeatureSet: 'ALL' }))).Organization); },
  };
}

interface ManagementPreparation {
  organizationId: string; managementAccountId: string; created: boolean;
}

export async function prepareManagement(deps: ManagementPreparationClients, input: { allowCreateOrganization: boolean }): Promise<ManagementPreparation> {
  const caller = await deps.caller();
  if (!/^\d{12}$/.test(caller)) throw new Error('management preparation requires a valid live STS caller account');
  const validate = (org: OrganizationDescription | null) => {
    if (!org || !/^o-[a-z0-9]+$/.test(org.id)) throw new Error('organization identity unavailable: inspect Organizations and retry before stack deployment');
    if (!/^\d{12}$/.test(org.managementAccountId) || org.managementAccountId !== caller) throw new Error('STS caller is not the organization management account; member/workload-account adoption is unsupported');
    if (org.featureSet !== 'ALL') throw new Error('organization requires ALL features; an existing billing-only organization is not upgraded implicitly');
    return org;
  };
  let org = await deps.describe(); let created = false;
  if (org === null) {
    if (input.allowCreateOrganization !== true) throw new Error('no organization exists: creation is a separate explicit mutation; run bootstrap with --create-organization to consent to ALL features');
    const newOrganization = validate(await deps.createAllFeatures());
    if (await deps.caller() !== caller) throw new Error('live STS caller changed during organization creation: inspect management ownership before retrying');
    org = validate(await deps.describe());
    if (org.id !== newOrganization.id) throw new Error('organization changed after creation: inspect management ownership before retrying');
    created = true;
  }
  const verified = validate(org);
  return { organizationId: verified.id, managementAccountId: verified.managementAccountId, created };
}

/** Gate the existing post-preflight root handoff. No creation eligibility survives a prerequisite stop. */
export async function prepareManagementStackHandoff(input: {
  preparation: ManagementPreparation;
  preflight: PreflightResult;
  hasExistingInventory: boolean;
  installation: Pick<InstallationIdentity, 'organizationName' | 'homeRegion'>;
  readOrganization(): Promise<{ Id?: string; MasterAccountId?: string } | undefined>;
}): Promise<{ status: 'awaiting-prerequisites'; pending: string[] } | {
  status: 'ready'; stack: { rootId: string; installation: InstallationIdentity; createdOrganization?: CreatedOrganization };
}> {
  const { preparation, preflight } = input;
  if (!preflight.failures.length && preflight.pending?.length) return { status: 'awaiting-prerequisites', pending: preflight.pending };
  if (!preflight.ok) {
    throw new Error(`preflight failed before stack mutation: fix the items above, then rerun${preparation.created ? `; organization ${preparation.organizationId} was already explicitly created` : ' (no changes were made)'}`);
  }
  const { callerAccountId, rootId } = preflight;
  if (!rootId) throw new Error('organization root identity is unavailable after bootstrap preflight');
  const org = await input.readOrganization();
  if (org?.Id !== preparation.organizationId || org.MasterAccountId !== preparation.managementAccountId ||
      callerAccountId !== preparation.managementAccountId) throw new Error('organization management identity changed during bootstrap preparation');
  const { organizationName, homeRegion } = input.installation;
  const installation = installationIdentity({ managementAccountId: callerAccountId, organizationId: org.Id, organizationName, homeRegion });
  return { status: 'ready', stack: { rootId, installation,
    ...(preparation.created === true && !input.hasExistingInventory ? { createdOrganization: {
      organizationId: preparation.organizationId, managementAccountId: preparation.managementAccountId, rootId,
    } } : {}),
  } };
}
