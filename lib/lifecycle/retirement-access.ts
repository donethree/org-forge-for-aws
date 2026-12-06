import {
  DescribeAccountAssignmentCreationStatusCommand, ListAccountAssignmentCreationStatusCommand,
  ListAccountAssignmentsCommand, ListInstancesCommand, ListPermissionSetsProvisionedToAccountCommand, ListRegionsCommand, type SSOAdminClient,
} from '@aws-sdk/client-sso-admin';
import { identityCenterInstanceId, isInstancePermissionSetArn } from '../access/identity-center-arns.js';
import { collectPages } from '../project-access/handler.cjs';

function completePage<T>(items: T[] | undefined, next: string | undefined, action: string) {
  if (!Array.isArray(items)) throw new Error(`incomplete Identity Center ${action} page`);
  return { items, next };
}

/** Run as the management caller in the verified primary Region, with all grant writers paused. */
export async function verifyRetirementAssignmentAbsence(sso: SSOAdminClient, input: {
  accountId: string; managementAccountId: string; homeRegion: string; allowNoOrganizationInstance: boolean;
}): Promise<void> {
  const instances = await collectPages(async (NextToken) => {
    const page = await sso.send(new ListInstancesCommand({ NextToken }));
    return completePage(page.Instances, page.NextToken, 'instance');
  });
  if (!instances.length && input.allowNoOrganizationInstance === true) return;
  const [instance] = instances;
  const InstanceArn = instance?.InstanceArn;
  const instanceId = InstanceArn && identityCenterInstanceId(InstanceArn);
  if (instances.length !== 1 || instance.OwnerAccountId !== input.managementAccountId || instance.Status !== 'ACTIVE' || !instanceId) {
    throw new Error('retirement requires the unambiguous active organization Identity Center instance');
  }
  const regions = await collectPages(async (NextToken) => {
    const page = await sso.send(new ListRegionsCommand({ InstanceArn, NextToken }));
    return completePage(page.Regions, page.NextToken, 'Region');
  });
  const primary = regions.filter((region) => region.IsPrimaryRegion === true);
  if (regions.some((region) => typeof region.IsPrimaryRegion !== 'boolean') || primary.length !== 1 ||
      primary[0].RegionName !== input.homeRegion || primary[0].Status !== 'ACTIVE') {
    throw new Error('retirement requires Identity Center assignment reads in the active primary Region');
  }
  const pending = await collectPages(async (NextToken) => {
    const page = await sso.send(new ListAccountAssignmentCreationStatusCommand({ InstanceArn, Filter: { Status: 'IN_PROGRESS' }, NextToken }));
    return completePage(page.AccountAssignmentsCreationStatus, page.NextToken, 'pending assignment');
  });
  for (const { RequestId } of pending) {
    if (!RequestId) throw new Error('incomplete Identity Center pending assignment request');
    const { AccountAssignmentCreationStatus: status } = await sso.send(new DescribeAccountAssignmentCreationStatusCommand({
      InstanceArn, AccountAssignmentCreationRequestId: RequestId,
    }));
    if (status?.RequestId !== RequestId || status.TargetType !== 'AWS_ACCOUNT' || !status.TargetId || !/^\d{12}$/.test(status.TargetId)) {
      throw new Error('incomplete Identity Center pending assignment target');
    }
    // Treat every request observed pending for this account as unsettled until the next check.
    if (status.TargetId === input.accountId) throw new Error('pending assignment creation for this account; wait for it to settle and check again');
  }

  const AccountId = input.accountId;
  const sets = await collectPages(async (NextToken) => {
    // No provisioning-status filter: a prior version can still have live assignments.
    const page = await sso.send(new ListPermissionSetsProvisionedToAccountCommand({ InstanceArn, AccountId, NextToken }));
    return completePage(page.PermissionSets, page.NextToken, 'provisioned permission set');
  });
  for (const PermissionSetArn of new Set(sets)) {
    if (!isInstancePermissionSetArn(PermissionSetArn, instanceId)) {
      throw new Error('incomplete Identity Center permission-set identity');
    }
    const assignments = await collectPages(async (NextToken) => {
      const page = await sso.send(new ListAccountAssignmentsCommand({ InstanceArn, AccountId, PermissionSetArn, NextToken }));
      return completePage(page.AccountAssignments, page.NextToken, 'live assignment');
    });
    if (assignments.length > 0) throw new Error('live assignment remains in this account; remove it separately before closing');
  }
}
