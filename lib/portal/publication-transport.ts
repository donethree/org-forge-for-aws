import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  GetBucketVersioningCommand, GetObjectCommand, PutObjectCommand, type GetObjectCommandOutput, type S3Client,
  type $Command,
} from '@aws-sdk/client-s3';
import { z } from 'zod';

export type PortalPublicationSender = Pick<S3Client, 'send'>;
export type PortalPublicationBucket = { Bucket: string; ExpectedBucketOwner: string };
export type PortalPublishedObjectReceipt = Readonly<{
  bucket: string; key: string; versionId: string; checksumSHA256: string; contentLength: number;
}>;

type Denial = 'invalid-request' | 'bucket-versioning' | 'write-uncertain' | 'readback-failed';
export class PublicationDenied extends Error {
  declare readonly reason: Denial;
  constructor(reason: Denial) {
    super(`portal published object: ${reason}`);
    Object.defineProperty(this, 'reason', { value: reason });
  }
}

const BODY_READ_TIMEOUT_MS = 60_000;
const version = z.string().min(1).max(1024).refine((id) => id.toLowerCase() !== 'null' && !/[^\x21-\x7e]/.test(id));
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('base64');
export function singlePortalResponseOk(reply: { $metadata?: { httpStatusCode?: number; attempts?: number; totalRetryDelay?: number } } | undefined) {
  const m = reply?.$metadata;
  return m?.httpStatusCode === 200 && (m.attempts === undefined || m.attempts === 1) &&
    (m.totalRetryDelay === undefined || m.totalRetryDelay === 0);
}

// Downstream of the pinned SDK's retry and Region redirect middleware, as in checkpoint-store.
const transportStep = { step: 'deserialize', priority: 'low', name: 'portalPublishedObjectSingleDispatch' } as const;
// The pinned SDK merges the command stack onto a fresh client-stack copy. Its named initialize logger would
// otherwise log the private Body on success and the unredacted native exception on failure before our checks.
const loggerStep = { step: 'initialize', name: 'loggerMiddleware', override: true } as const;
function suppressDiagnostics<Handler>(next: Handler, context: { logger?: unknown }): Handler {
  context.logger = undefined; // This context is local to the command, not the client's logger configuration.
  return next;
}

function singleDispatch() {
  let dispatched = false;
  return <Args, Result>(next: (args: Args) => Promise<Result>) => async (args: Args) => {
    if (dispatched) throw new Error('portal object transport already dispatched');
    dispatched = true;
    return next(args);
  };
}

export function guardedPortalPublicationCommand<I extends object, O extends Pick<GetObjectCommandOutput, '$metadata'>, C>(
  command: C & Pick<$Command<I, O, unknown>, 'middlewareStack'>,
): C {
  command.middlewareStack.add(suppressDiagnostics, loggerStep);
  command.middlewareStack.add(singleDispatch(), transportStep);
  return command;
}

export async function requirePortalBucketVersioning(sender: PortalPublicationSender, owner: PortalPublicationBucket): Promise<void> {
  // An HTTP options object forces a fresh per-command stack even with client middleware caching enabled.
  try {
    const reply = await sender.send(guardedPortalPublicationCommand(new GetBucketVersioningCommand(owner)), {});
    if (!singlePortalResponseOk(reply) || reply.Status !== 'Enabled') throw new Error();
  } catch {
    throw new PublicationDenied('bucket-versioning');
  }
}

function closeUnused(body: unknown) {
  try {
    if (body instanceof Readable) {
      // An unused Node body can fail during destruction before any consumer has installed an error handler.
      body.on('error', () => {});
      body.destroy();
    } else if (body instanceof ReadableStream) {
      void body.cancel().catch(() => {});
    }
  } catch { /* Do not surface cleanup diagnostics. */ }
}

async function verifyReadback(reply: GetObjectCommandOutput, versionId: string, checksum: string, expected: Buffer,
  contentType: string, cacheControl: string | undefined) {
  let body: unknown;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    body = reply?.Body;
    if (!singlePortalResponseOk(reply) || reply.VersionId !== versionId || reply.ContentLength !== expected.length || reply.ChecksumSHA256 !== checksum ||
        (reply.ChecksumType !== undefined && reply.ChecksumType !== 'FULL_OBJECT') ||
        (reply.DeleteMarker !== undefined && reply.DeleteMarker !== false) || reply.ContentRange !== undefined || reply.ContentEncoding !== undefined ||
        (cacheControl !== undefined && (reply.ContentType !== contentType || reply.CacheControl !== cacheControl ||
          reply.WebsiteRedirectLocation !== undefined || reply.ContentDisposition !== undefined)) ||
        !(body instanceof Readable)) throw new Error();

    // Node's HTTP request timeout need not cover the response body. This budget does not reset on progress,
    // and applies until validated EOF even when every expected byte has already arrived.
    const deadline = performance.now() + BODY_READ_TIMEOUT_MS;
    const expired = new Promise<never>((_resolve, reject) => {
      timeout = setTimeout(() => reject(new Error()), BODY_READ_TIMEOUT_MS);
    });
    await Promise.race([compareBody(body, checksum, expected, deadline), expired]);
  } catch {
    closeUnused(body);
    throw new PublicationDenied('readback-failed');
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

async function compareBody(body: Readable, checksum: string, expected: Buffer, deadline: number) {
  const hash = createHash('sha256');
  let length = 0;
  for await (const chunk of body) {
    if (performance.now() >= deadline || !(chunk instanceof Uint8Array) || !chunk.byteLength || chunk.byteLength > expected.length - length ||
        !expected.subarray(length, length + chunk.byteLength).equals(chunk)) throw new Error();
    hash.update(chunk);
    length += chunk.byteLength;
  }
  if (length !== expected.length || hash.digest('base64') !== checksum || performance.now() >= deadline) throw new Error();
}

/** Internal transport for the two portal publication adapters. Call only after authorization and native preflight. */
export async function putPortalObjectOnce(sender: PortalPublicationSender, owner: PortalPublicationBucket, key: string,
  body: Buffer, contentType: string, cacheControl?: string): Promise<PortalPublishedObjectReceipt> {
  const object = { ...owner, Key: key };
  const checksumSHA256 = sha256(body);
  const contentLength = body.length;

  let versionId: string;
  try {
    const command = new PutObjectCommand({ ...object, IfNoneMatch: '*', Body: body,
      ContentType: contentType, ContentLength: contentLength, ChecksumSHA256: checksumSHA256,
      ...(cacheControl === undefined ? {} : { CacheControl: cacheControl }) });
    const reply = await sender.send(guardedPortalPublicationCommand(command), {});
    if (!singlePortalResponseOk(reply) || reply.ChecksumSHA256 !== checksumSHA256 ||
        (reply.ChecksumType !== undefined && reply.ChecksumType !== 'FULL_OBJECT')) throw new Error();
    versionId = version.parse(reply.VersionId);
  } catch {
    throw new PublicationDenied('write-uncertain');
  }

  let reply;
  try {
    const command = new GetObjectCommand({ ...object, VersionId: versionId, ChecksumMode: 'ENABLED' });
    reply = await sender.send(guardedPortalPublicationCommand(command), {});
  } catch {
    throw new PublicationDenied('readback-failed');
  }
  await verifyReadback(reply, versionId, checksumSHA256, body, contentType, cacheControl);
  return Object.freeze({ bucket: owner.Bucket, key, versionId, checksumSHA256, contentLength });
}
