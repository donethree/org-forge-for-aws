import { CreateOrganizationCommand, DescribeOrganizationCommand, type OrganizationsClient } from '@aws-sdk/client-organizations';
import { GetCallerIdentityCommand, type STSClient } from '@aws-sdk/client-sts';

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

export async function prepareManagement(deps: ManagementPreparationClients, input: { allowCreateOrganization: boolean }): Promise<{
  organizationId: string; managementAccountId: string; created: boolean;
}> {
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
    validate(await deps.createAllFeatures()); created = true;
    if (await deps.caller() !== caller) throw new Error('live STS caller changed during organization creation: inspect management ownership before retrying');
    org = await deps.describe();
  }
  const verified = validate(org);
  return { organizationId: verified.id, managementAccountId: verified.managementAccountId, created };
}
