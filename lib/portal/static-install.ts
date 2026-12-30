import type { Stack } from '@aws-sdk/client-cloudformation';
import {
  GetBucketAclCommand, GetBucketOwnershipControlsCommand, GetBucketPolicyStatusCommand, GetPublicAccessBlockCommand,
} from '@aws-sdk/client-s3';
import { RegionInfo } from 'aws-cdk-lib/region-info';
import { z } from 'zod';
import { cloudFormationStackPartition } from '../cloudtrail/ownership.js';
import { portalDeployArtifactSizeLimit, type VerifiedPortalDeployInput } from './deploy-input.js';
import {
  guardedPortalPublicationCommand, PublicationDenied, putPortalObjectOnce, requirePortalBucketVersioning, singlePortalResponseOk,
  type PortalPublicationBucket, type PortalPublicationSender, type PortalPublishedObjectReceipt,
} from './publication-transport.js';
import { copyPortalStaticMembers } from './release-store-zip.js';
import { PORTAL_ZIP_PATHS, portalReleaseCoordinatesSchema, portalReleaseRevisionSchema } from './release.js';
import { PORTAL_STACK_TARGETS } from './stack-ownership.js';
import { portalStaticCss, portalStaticJs } from './static-layout.js';

const stackName = PORTAL_STACK_TARGETS.regional.stackName;
// The regional producer's only website bucket output; not the edge input or a domain output.
const bucketOutput = 'BucketName';
const printable = (value: string) => !/[^\x21-\x7e]/.test(value);
const scopeSchema = portalReleaseCoordinatesSchema.extend({
  installationId: portalReleaseCoordinatesSchema.shape.installationId.max(128).refine(printable),
  homeRegion: portalReleaseCoordinatesSchema.shape.homeRegion.max(32).refine(printable),
  phase: z.literal('initial-closed-static'),
  approvedRevision: portalReleaseRevisionSchema,
  pipelineExecutionId: z.string().length(36).regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/),
  firstInstallEvidenceId: z.string().length(64).regex(/^[0-9a-f]{64}$/),
  stackId: z.string().max(512).refine(printable),
  // Only general-purpose bucket names in the producer's nondotted shape, not S3 aliases or ARNs.
  bucket: z.string().min(3).max(63).regex(/^[a-z0-9][a-z0-9-]*[a-z0-9]$/).refine(printable)
    .refine(name => !/^(?:xn--|sthree-|amzn-s3-demo-)|(?:-s3alias|--ol-s3|--x-s3|--table-s3|--op-s3)$/.test(name)),
  input: z.custom<VerifiedPortalDeployInput>(), sender: z.custom<PortalPublicationSender>(),
});

export type PortalInitialStaticInstallScope = Readonly<z.infer<typeof scopeSchema>>;
type RegionalReadback = Pick<Stack, 'StackName' | 'StackId' | 'StackStatus' | 'Outputs'>;
type VerifyCurrent = (scope: PortalInitialStaticInstallScope, remainingKeys: readonly string[]) => Promise<RegionalReadback | undefined>;
const authorization = z.strictObject({ scope: scopeSchema, verifyCurrent: z.custom<VerifyCurrent>(value => typeof value === 'function') });

/** Trusted host only, not a config or content claim. On each call, verifyCurrent must independently confirm the
 * current approved initial closed run and retained input, owned stack pin, and live exact stack/output/website
 * resource. Read live CloudFormation evidence only after verifying durable ownership; never infer a pin from
 * DescribeStacks. Independently confirm the bucket is still a closed REST origin (no website endpoint, serving
 * path or unauthorized policy grants) and none of the remaining exact keys has a version or delete-marker history.
 * The host must hold exclusive authority over the run, bucket controls, policy and four keys throughout; point
 * readbacks are not locks. Pin the sender's effective principal, AWS endpoint and Region independently. Bound
 * the verifier and sender's own request work, preserve command middleware/options, and suppress out-of-stack logs. */
export type PortalInitialStaticInstallAuthorization = Readonly<z.infer<typeof authorization>>;

type Denial = 'invalid-request' | 'scope-unverified' | 'bucket-unverified' | 'write-uncertain' | 'readback-failed';
const deny = (reason: Denial) => new Error(`portal static install: ${reason}`);

function prepare(input: VerifiedPortalDeployInput, sender: PortalPublicationSender, authorized: unknown) {
  try {
    const { scope: parsed, verifyCurrent } = authorization.parse(authorized);
    const scope = Object.freeze(parsed);
    const { installationId, orgInfraAccountId, homeRegion, stackId, approvedRevision } = scope;
    if (scope.input !== input || scope.sender !== sender || typeof sender.send !== 'function' ||
        installationId.split(':')[1] === orgInfraAccountId || RegionInfo.get(homeRegion).partition !== 'aws' ||
        cloudFormationStackPartition(stackId, { stackName, accountId: orgInfraAccountId, region: homeRegion }) !== 'aws') throw new Error();
    const bindings = input.copyBindings();
    if (bindings.mode !== 'closed' || bindings.installationId !== installationId || bindings.orgInfraAccountId !== orgInfraAccountId ||
        bindings.homeRegion !== homeRegion || bindings.revision !== approvedRevision) throw new Error();
    const path = PORTAL_ZIP_PATHS.static;
    const bytes = input.copyBuildFile(path);
    const limit = portalDeployArtifactSizeLimit('build', path, false)!;
    if (!(bytes instanceof Uint8Array) || !bytes.byteLength || bytes.byteLength > limit) throw new Error();
    return { scope, verifyCurrent, files: copyPortalStaticMembers(bytes) };
  } catch {
    throw deny('invalid-request');
  }
}

async function requireCurrent(scope: PortalInitialStaticInstallScope, verify: VerifyCurrent, remainingKeys: readonly string[]) {
  try {
    const live = await verify(scope, Object.freeze(remainingKeys));
    if (live?.StackId !== scope.stackId || live.StackName !== stackName || live.StackStatus !== 'CREATE_COMPLETE' ||
        !Array.isArray(live.Outputs) || live.Outputs.length > 200) throw new Error();
    const seen = new Set<string>();
    for (const row of live.Outputs) {
      const name = row?.OutputKey;
      if (typeof name !== 'string' || name.length > 255 || !/^[A-Za-z0-9]+$/.test(name) || !printable(name) || seen.has(name) ||
          typeof row.OutputValue !== 'string' || !row.OutputValue.length || row.OutputValue.length > 4096) throw new Error();
      if (name === bucketOutput && (row.OutputValue !== scope.bucket || row.ExportName !== undefined)) throw new Error();
      seen.add(name);
    }
    if (!seen.has(bucketOutput)) throw new Error();
  } catch {
    throw deny('scope-unverified');
  }
}

async function requireClosedBucket(sender: PortalPublicationSender, owner: PortalPublicationBucket) {
  try {
    await requirePortalBucketVersioning(sender, owner);
    const block = await sender.send(guardedPortalPublicationCommand(new GetPublicAccessBlockCommand(owner)), {});
    const config = block?.PublicAccessBlockConfiguration;
    if (!singlePortalResponseOk(block) || config?.BlockPublicAcls !== true || config.IgnorePublicAcls !== true ||
        config.BlockPublicPolicy !== true || config.RestrictPublicBuckets !== true) throw new Error();
    const ownership = await sender.send(guardedPortalPublicationCommand(new GetBucketOwnershipControlsCommand(owner)), {});
    const rules = ownership?.OwnershipControls?.Rules;
    if (!singlePortalResponseOk(ownership) || !Array.isArray(rules) || rules.length !== 1 ||
        rules[0]?.ObjectOwnership !== 'BucketOwnerEnforced') throw new Error();
    const acl = await sender.send(guardedPortalPublicationCommand(new GetBucketAclCommand(owner)), {});
    const canonicalOwner = acl?.Owner?.ID;
    const grants = acl?.Grants;
    if (!singlePortalResponseOk(acl) || typeof canonicalOwner !== 'string' || canonicalOwner.length !== 64 ||
        !/^[a-f0-9]+$/i.test(canonicalOwner) || !Array.isArray(grants) || grants.length !== 1 ||
        grants[0]?.Permission !== 'FULL_CONTROL' || grants[0].Grantee?.Type !== 'CanonicalUser' ||
        grants[0].Grantee.ID !== canonicalOwner || grants[0].Grantee.URI !== undefined || grants[0].Grantee.EmailAddress !== undefined) throw new Error();
    // The closed template emits an SSL-deny policy. Missing/unreadable status is not proof of a closed bucket.
    const policy = await sender.send(guardedPortalPublicationCommand(new GetBucketPolicyStatusCommand(owner)), {});
    if (!singlePortalResponseOk(policy) || policy?.PolicyStatus?.IsPublic !== false) throw new Error();
  } catch {
    throw deny('bucket-unverified');
  }
}

function metadata(name: string): readonly [string, string] {
  const immutable = 'private, max-age=31536000, immutable';
  if (portalStaticJs.test(name)) return ['text/javascript; charset=utf-8', immutable];
  if (portalStaticCss.test(name)) return ['text/css; charset=utf-8', immutable];
  if (name === 'favicon.ico') return ['image/x-icon', 'no-cache'];
  if (name === 'index.html') return ['text/html; charset=utf-8', 'no-cache'];
  throw deny('invalid-request');
}

/** Initial storage publication only. Failure may leave versions behind. Do not replay, adopt or use any result
 * as approval to activate/serve. Conditional PUT cannot itself distinguish a never-written key from a delete marker. */
export async function installInitialPortalStatic(input: VerifiedPortalDeployInput, sender: PortalPublicationSender,
  authorized: unknown): Promise<readonly PortalPublishedObjectReceipt[]> {
  const { scope, verifyCurrent, files } = prepare(input, sender, authorized);
  const owner = { Bucket: scope.bucket, ExpectedBucketOwner: scope.orgInfraAccountId };
  const objects = files.map(({ name, bytes }) => ({ name, bytes, metadata: metadata(name) }));
  const keys = objects.map(({ name }) => name);
  await requireCurrent(scope, verifyCurrent, keys);
  await requireClosedBucket(sender, owner);

  const receipts: PortalPublishedObjectReceipt[] = [];
  // The parser returns JS, CSS, favicon, index. Complete version-specific readback before advancing.
  for (const [index, { name, bytes, metadata: [type, cache] }] of objects.entries()) {
    await requireCurrent(scope, verifyCurrent, keys.slice(index));
    try {
      receipts.push(await putPortalObjectOnce(sender, owner, name, bytes, type, cache));
    } catch (error) {
      throw deny(error instanceof PublicationDenied && error.reason === 'readback-failed' ? 'readback-failed' : 'write-uncertain');
    }
  }
  return Object.freeze(receipts);
}
