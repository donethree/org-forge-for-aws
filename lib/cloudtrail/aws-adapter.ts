import { isDeepStrictEqual } from 'node:util';
import type { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { CloudTrailClient, GetEventSelectorsCommand, GetTrailCommand, GetTrailStatusCommand,
  type CloudTrailClientConfig, type Trail } from '@aws-sdk/client-cloudtrail';
import { IAMClient, type IAMClientConfig } from '@aws-sdk/client-iam';
import { DescribeOrganizationCommand, EnableAWSServiceAccessCommand, ListAWSServiceAccessForOrganizationCommand,
  type OrganizationsClient } from '@aws-sdk/client-organizations';
import { GetBucketPolicyCommand, S3Client, type S3ClientConfig } from '@aws-sdk/client-s3';
import { cloudTrailNames, type CloudTrailTarget } from './names.js';
import { applyOwnedCloudTrailStack, assertCloudTrailStackPreflight, CloudTrailNativeRecoveryError, createCloudTrailNativeDriver, preflightCloudTrailStack,
  type CloudTrailNativeDeps, type CloudTrailNativePreflight, type CloudTrailStackIntent } from './native-deploy.js';
import { cloudFormationStackPartition } from './ownership.js';
import type { CloudTrailReconcileDeps } from './reconcile.js';
import { ensureCloudTrailServiceLinkedRole } from './service-linked-role.js';
import { renderArchiveTemplate, renderTrailTemplate } from './templates.js';

type ClientSource<Client extends { send: unknown }, Credentials> = { sender: Pick<Client, 'send'> } | { credentials: NonNullable<Credentials> };

export interface CloudTrailAwsAdapterOptions {
  /** Verified installation coordinates. Set identityCenterRegion only for a verified org-infra OrgAdmins binding. */
  target: CloudTrailTarget;
  /** Already checked against the approved source revision. */
  revision: string;
  ownership: Pick<CloudTrailNativeDeps, 'readOwnership' | 'persistOwnership'>;
  management: {
    cloudFormation: Pick<CloudFormationClient, 'send'>;
    organizations: Pick<OrganizationsClient, 'send'>;
    cloudTrail: ClientSource<CloudTrailClient, CloudTrailClientConfig['credentials']>;
    iam: ClientSource<IAMClient, IAMClientConfig['credentials']>;
  };
  archive: {
    cloudFormation: Pick<CloudFormationClient, 'send'>;
    s3: ClientSource<S3Client, S3ClientConfig['credentials']>;
  };
  report: CloudTrailReconcileDeps['report'];
  now?: () => Date;
}

const servicePrincipal = 'cloudtrail.amazonaws.com';
const statusDeadlineMs = 10_000;
const isError = (error: unknown, name: string) => error instanceof Error && error.name === name;
class TrailUnreadableError extends Error {}

function parseLiveArchivePolicy(policy: string): unknown {
  const document = JSON.parse(policy) as { Statement?: {
    Sid?: string;
    Condition?: { ArnNotLike?: Record<string, unknown> };
  }[] } | null;
  if (Array.isArray(document?.Statement)) {
    for (const statement of document.Statement) {
      // S3 returns these singleton condition arrays as scalars. Keep all other policy checks exact.
      if (statement?.Sid !== 'DenyArchiveObjectReads' && statement?.Sid !== 'DenyArchiveListingsAndExports') continue;
      const condition = statement.Condition?.ArnNotLike;
      const principal = condition?.['aws:PrincipalArn'];
      if (condition && typeof principal === 'string') condition['aws:PrincipalArn'] = [principal];
    }
  }
  return document;
}

/** Existing callers are account/Region-verified by approved Reconcile. New SDK clients are lazy and Region-bound. */
export function createCloudTrailAwsAdapter(options: CloudTrailAwsAdapterOptions): CloudTrailReconcileDeps {
  const target = { ...options.target };
  const { management, archive, ownership, revision, now, report } = options;
  const organizations = management.organizations;
  const archiveNative = { ...ownership, now, driver: createCloudTrailNativeDriver(archive.cloudFormation) };
  const trailNative = { ...ownership, now, driver: createCloudTrailNativeDriver(management.cloudFormation) };
  let ct: Pick<CloudTrailClient, 'send'> | undefined;
  let iam: Pick<IAMClient, 'send'> | undefined;
  let s3: Pick<S3Client, 'send'> | undefined;
  const cloudTrailClient = () => ct ??= ('sender' in management.cloudTrail ? management.cloudTrail.sender :
    new CloudTrailClient({ region: target.homeRegion, credentials: management.cloudTrail.credentials, maxAttempts: 1 }));
  const iamClient = () => iam ??= ('sender' in management.iam ? management.iam.sender :
    new IAMClient({ region: target.homeRegion, credentials: management.iam.credentials, maxAttempts: 1 }));
  const s3Client = () => s3 ??= ('sender' in archive.s3 ? archive.s3.sender :
    new S3Client({ region: target.homeRegion, credentials: archive.s3.credentials }));

  const archiveIntent = (names: ReturnType<typeof cloudTrailNames>, retentionDays: number): CloudTrailStackIntent => ({
    kind: 'archive', accountId: target.orgInfraAccountId, region: target.homeRegion, partition: target.partition,
    installationId: `org-forge:${target.managementAccountId}:${target.organizationId}`, revision, stackName: names.archiveStack,
    template: renderArchiveTemplate(target, retentionDays), logicalResourceId: 'AuditBucket', expectedPhysicalId: names.bucket,
    expectedOutput: { key: 'BucketName', value: names.bucket },
  });
  const trailIntent = (names: ReturnType<typeof cloudTrailNames>, archiveBucket: string): CloudTrailStackIntent => ({
    kind: 'trail', accountId: target.managementAccountId, region: target.homeRegion, partition: target.partition,
    installationId: `org-forge:${target.managementAccountId}:${target.organizationId}`, revision, stackName: names.trailStack,
    template: renderTrailTemplate(target, archiveBucket), logicalResourceId: 'OrganizationTrail', expectedPhysicalId: names.trailName,
    expectedOutput: { key: 'TrailArn', value: names.trailArn },
  });

  async function readTrail({ trailArn, trailName }: ReturnType<typeof cloudTrailNames>): Promise<Trail | undefined> {
    let trail: Trail | undefined;
    try {
      ({ Trail: trail } = await cloudTrailClient().send(new GetTrailCommand({ Name: trailArn })));
    } catch (error) {
      if (isError(error, 'TrailNotFoundException')) return undefined;
      throw new TrailUnreadableError(`CloudTrail ${trailArn}: exact trail unreadable; operator recovery required`);
    }
    if (trail?.TrailARN !== trailArn || trail.Name !== trailName || trail.HomeRegion !== target.homeRegion) {
      throw new Error(`CloudTrail ${trailArn}: exact trail identity or home Region mismatch; operator recovery required`);
    }
    return trail;
  }

  const getBucketPolicy = (bucket: string) => s3Client().send(new GetBucketPolicyCommand({
    Bucket: bucket, ExpectedBucketOwner: target.orgInfraAccountId,
  }));

  async function preflightBucket(bucket: string, expected: boolean) {
    let exists: boolean;
    try {
      await getBucketPolicy(bucket);
      exists = true;
    } catch (error) {
      if (isError(error, 'NoSuchBucket')) exists = false;
      else if (isError(error, 'NoSuchBucketPolicy')) exists = true;
      else throw new Error(`CloudTrail archive s3://${bucket}: archive bucket ownership unreadable; operator recovery required`);
    }
    if (exists !== expected) {
      throw new Error(`CloudTrail archive s3://${bucket}: ${expected ? 'missing recorded bucket' : 'unrecorded bucket'}; operator recovery required`);
    }
  }

  // Evidence belongs to this run's returned target, not a mutable adapter-wide current checkpoint.
  const preflights = new WeakMap<CloudTrailTarget, { archive: CloudTrailNativePreflight; trail?: CloudTrailNativePreflight }>();
  function pinned(runTarget: CloudTrailTarget) {
    const evidence = preflights.get(runTarget);
    if (!evidence) throw new Error('CloudTrail mutation requires matching native preflight evidence');
    return evidence;
  }

  function pinnedForDeployment(runTarget: CloudTrailTarget) {
    const { archive, trail } = pinned(runTarget);
    if (!trail) throw new Error('CloudTrail deployment requires both native preflight pins');
    return { archive, trail };
  }

  async function confirmTrailStillAbsent(names: ReturnType<typeof cloudTrailNames>, evidence: CloudTrailNativePreflight) {
    if (!evidence.physicalExists && await readTrail(names)) {
      throw new Error(`CloudTrail ${names.trailArn}: trail presence changed since preflight; operator recovery required`);
    }
  }

  async function recheckTrail(evidence: CloudTrailNativePreflight) {
    const names = cloudTrailNames(target);
    await assertCloudTrailStackPreflight(trailIntent(names, names.bucket), trailNative, await ownership.readOwnership(), evidence);
    await confirmTrailStillAbsent(names, evidence);
  }

  async function verifyBucketPolicy(bucket: string, expected: unknown) {
    let actual: unknown;
    try {
      const { Policy } = await getBucketPolicy(bucket);
      actual = Policy && parseLiveArchivePolicy(Policy);
    } catch {
      throw new Error(`CloudTrail archive bucket policy unreadable for s3://${bucket}; operator recovery required`);
    }
    if (!isDeepStrictEqual(actual, expected)) {
      throw new Error(`CloudTrail archive bucket policy does not match the approved policy for s3://${bucket}; operator recovery required`);
    }
  }

  return {
    async preflight({ retentionDays }) {
      const names = cloudTrailNames(target);
      const org = await organizations.send(new DescribeOrganizationCommand({})).catch(() => {
        throw new Error('CloudTrail organization unreadable; verify the management deployment caller');
      });
      if (org.Organization?.Id !== target.organizationId || org.Organization.MasterAccountId !== target.managementAccountId ||
          org.Organization.FeatureSet !== 'ALL') throw new Error('CloudTrail requires the bound organization with all features enabled');
      const checkpoint = await ownership.readOwnership();
      const archive = await preflightCloudTrailStack(archiveIntent(names, retentionDays), archiveNative, checkpoint);
      const runTarget = { ...target };
      const deferTrailFailure = async (error: Error) => {
        if (target.identityCenterRegion !== undefined || !archive.physicalExists || archive.pending) throw error;
        try {
          await preflightBucket(names.bucket, true);
        } catch {
          return { target: runTarget, trailFailure: { error, archiveProven: false } };
        }
        preflights.set(runTarget, { archive });
        return { target: runTarget, trailFailure: { error, archiveProven: true } };
      };

      const intent = trailIntent(names, names.bucket);
      let trail: CloudTrailNativePreflight;
      try {
        trail = await preflightCloudTrailStack(intent, trailNative, checkpoint);
      } catch (error) {
        // A corrupted checkpoint, unrecorded stack or invalid pending CREATE is not a failed owned-trail check.
        const receipt = checkpoint.state?.trail;
        if (receipt?.state !== 'owned' || receipt.accountId !== intent.accountId || receipt.region !== intent.region ||
            receipt.physicalId !== intent.expectedPhysicalId || cloudFormationStackPartition(receipt.stackId, intent) !== target.partition) throw error;
        return deferTrailFailure(error instanceof CloudTrailNativeRecoveryError ? error :
          new Error(`CloudTrail ${names.trailArn}: native trail evidence unreadable; operator recovery required`));
      }
      let liveTrail: Trail | undefined;
      try {
        liveTrail = await readTrail(names);
      } catch (error) {
        // An unreadable absence check is inconclusive; a returned wrong identity with no native trail is a collision.
        if (!(error instanceof Error) || (!trail.physicalExists && !(error instanceof TrailUnreadableError))) throw error;
        return deferTrailFailure(error);
      }
      if (Boolean(liveTrail) !== trail.physicalExists) {
        const error = new Error(`CloudTrail ${names.trailArn}: ${trail.physicalExists ? 'missing recorded trail' : 'unrecorded trail'}; operator recovery required`);
        if (liveTrail) throw error;
        return deferTrailFailure(error);
      }
      await preflightBucket(names.bucket, archive.physicalExists);
      preflights.set(runTarget, { archive, trail });
      return { target: runTarget, existingTrail: trail.physicalExists, pendingOwnership: archive.pending || trail.pending };
    },
    async applyArchive(runTarget, retentionDays) {
      const evidence = pinnedForDeployment(runTarget);
      const { physicalId, changed } = await applyOwnedCloudTrailStack(archiveIntent(cloudTrailNames(target), retentionDays),
        archiveNative, { expected: evidence.archive, beforeFirstMutation: () => recheckTrail(evidence.trail) });
      return { bucket: physicalId, changed };
    },
    async tightenArchivePolicy(runTarget, retentionDays) {
      const { archive: evidence } = pinned(runTarget);
      if (target.identityCenterRegion !== undefined || !evidence.physicalExists || evidence.pending) {
        throw new Error('CloudTrail policy-only tightening requires the pinned owned archive and an unverified admin binding');
      }
      const names = cloudTrailNames(target);
      const intent = archiveIntent(names, retentionDays);
      const stack = await assertCloudTrailStackPreflight(intent, archiveNative, await ownership.readOwnership(), evidence);
      const current = stack?.template;
      const properties = current?.Resources.AuditBucket?.Properties;
      const lifecycle = properties?.LifecycleConfiguration as { Rules?: { ExpirationInDays?: number }[] } | undefined;
      const appliedDays = lifecycle?.Rules?.[0]?.ExpirationInDays;
      if (appliedDays === undefined) throw new Error('CloudTrail archive applied retention is unverified');
      const denyAll = renderArchiveTemplate(target, appliedDays);
      if (isDeepStrictEqual(current, denyAll)) return false;

      // Verify the whole installed template is ours with only the historical admin exception.
      // Never replace an unknown live policy: it could contain stricter denies.
      const previousPolicy = current?.Resources.AuditBucketPolicy?.Properties?.PolicyDocument as
        { Statement?: { Sid?: string; Condition?: { ArnNotLike?: { 'aws:PrincipalArn'?: string[] } } }[] } | undefined;
      const previousRole = previousPolicy?.Statement?.find(s => s.Sid === 'DenyArchiveObjectReads')?.Condition?.ArnNotLike?.['aws:PrincipalArn']?.[0];
      const role = /^arn:[^:]+:iam::\d{12}:role\/aws-reserved\/sso\.amazonaws\.com\/(?:(?<region>[^/]+)\/)?AWSReservedSSO_OrganizationAdmin_\?{16}$/.exec(previousRole ?? '');
      if (!role || !isDeepStrictEqual(current, renderArchiveTemplate({ ...target, identityCenterRegion: role.groups?.region ?? 'us-east-1' }, appliedDays))) {
        throw new Error('CloudTrail archive native policy is not a known admin-exception policy');
      }
      const verifyPreviousPolicy = () => verifyBucketPolicy(names.bucket, previousPolicy);
      await verifyPreviousPolicy();
      return (await applyOwnedCloudTrailStack({ ...intent, template: denyAll }, archiveNative,
        { expected: evidence, archivePolicyOnly: verifyPreviousPolicy })).changed;
    },
    async verifyArchivePolicy({ archiveBucket }, retentionDays) {
      const { bucket } = cloudTrailNames(target);
      if (archiveBucket !== bucket) throw new Error('CloudTrail archive bucket does not match the bound destination');
      const expected = renderArchiveTemplate(target, retentionDays).Resources.AuditBucketPolicy.Properties?.PolicyDocument;
      await verifyBucketPolicy(archiveBucket, expected);
    },
    async ensureTrustedAccess(runTarget) {
      const evidence = pinnedForDeployment(runTarget);
      try {
        const seen = new Set<string>();
        let NextToken: string | undefined;
        do {
          const page = await organizations.send(new ListAWSServiceAccessForOrganizationCommand(NextToken ? { NextToken } : {}));
          if (page.EnabledServicePrincipals?.some(service => service.ServicePrincipal === servicePrincipal)) return false;
          NextToken = page.NextToken;
          if (NextToken && seen.has(NextToken)) throw new Error('incomplete Organizations pagination');
          if (NextToken) seen.add(NextToken);
        } while (NextToken);
      } catch {
        throw new Error('CloudTrail trusted access could not be verified; operator recovery required');
      }
      await recheckTrail(evidence.trail);
      await organizations.send(new EnableAWSServiceAccessCommand({ ServicePrincipal: servicePrincipal })).catch(() => {
        throw new Error('CloudTrail trusted access could not be enabled; operator recovery required');
      });
      return true;
    },
    async applyTrail({ target: runTarget, archiveBucket }) {
      const { trail } = pinnedForDeployment(runTarget);
      const names = cloudTrailNames(target);
      if (!trail.physicalExists) await ensureCloudTrailServiceLinkedRole(iamClient(), target, () => recheckTrail(trail));
      // Native evidence can lead or lag CloudTrail's exact response; check both before a CREATE write.
      return (await applyOwnedCloudTrailStack(trailIntent(names, archiveBucket), trailNative,
        { expected: trail, beforeFirstMutation: () => confirmTrailStillAbsent(names, trail) })).changed;
    },
    async verifyOwnedTrail() {
      const names = cloudTrailNames(target);
      const trail = await readTrail(names);
      if (!trail || trail.S3BucketName !== names.bucket || trail.IncludeGlobalServiceEvents !== true ||
          trail.IsMultiRegionTrail !== true || trail.IsOrganizationTrail !== true || trail.LogFileValidationEnabled !== true ||
          trail.S3KeyPrefix || trail.KmsKeyId || trail.SnsTopicARN || trail.SnsTopicName || trail.CloudWatchLogsLogGroupArn ||
          trail.CloudWatchLogsRoleArn || trail.HasInsightSelectors) throw new Error('CloudTrail settings do not match the approved organization trail');
      const { TrailARN, AdvancedEventSelectors, EventSelectors } = await cloudTrailClient().send(new GetEventSelectorsCommand({ TrailName: names.trailArn }));
      const selector = EventSelectors?.[0];
      if (TrailARN !== names.trailArn || AdvancedEventSelectors?.length || EventSelectors?.length !== 1 ||
          selector?.IncludeManagementEvents !== true || selector.ReadWriteType !== 'All' || selector.DataResources?.length ||
          selector.ExcludeManagementEventSources?.length) throw new Error('CloudTrail selectors must capture all read/write management events only');
    },
    async getTrailStatus() {
      const { trailArn } = cloudTrailNames(target);
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error('CloudTrail status request deadline exceeded'));
        }, statusDeadlineMs);
      });
      // Bound the whole call, including SDK work before the HTTP handler observes the abort signal.
      try {
        return await Promise.race([deadline, cloudTrailClient().send(new GetTrailStatusCommand({ Name: trailArn }), { abortSignal: controller.signal })]);
      } finally {
        clearTimeout(timer);
      }
    },
    report,
    now,
  };
}
