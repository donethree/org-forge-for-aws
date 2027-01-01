import { addAbortListener } from 'node:events';
import { Readable } from 'node:stream';
import { GetSubscriptionCommand, type PricingPlanManagerClient } from '@aws-sdk/client-pricing-plan-manager';
import { z } from 'zod';
import type { PortalDeploymentEvidence } from './transitions.js';

const region = 'us-east-1';
const deadlineMs = 5_000;
const maxBodyBytes = 16 * 1024;
const unavailable = () => new Error('portal subscription readiness unavailable');
type Sender = Pick<PricingPlanManagerClient, 'send'> & { config: Pick<PricingPlanManagerClient['config'], 'region'> };
type Observation = Extract<Extract<PortalDeploymentEvidence, { installation: 'installed' }>['subscription'], { outcome: 'observed' }>;

const approval = z.strictObject({
  region: z.literal(region),
  orgInfraAccountId: z.string().regex(/^\d{12}$/),
  subscriptionArn: z.string().max(256),
  distributionArn: z.string().max(128),
  webAclArn: z.string().max(256),
  hostedZoneArn: z.string().regex(/^arn:aws:route53:::hostedzone\/Z[A-Z0-9]{1,31}$/).optional(),
  sender: z.custom<Sender>(),
});

/** The trusted host independently verifies current approval, exact owned stack and resources
 * (including optional zone ownership/readiness), and this sender's effective account, Region,
 * and native endpoint. It must pin the SDK's Region explicitly and use maxAttempts: 1 and a
 * private transport that preserves middleware/options and does not log provider data.
 * The adapter does not establish principal identity or stack ownership. */
export type PortalSubscriptionReadinessAuthorization = Readonly<z.infer<typeof approval>>;

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function assertUniqueTopLevelMembers(json: string): void {
  // JSON.parse has already validated the bounded object. Only string tokens followed
  // by a colon at depth one are member names; parse those tokens to resolve escapes.
  const seen = new Set<string>();
  let depth = 0;
  for (const [token, name, colon] of json.matchAll(/("(?:[^"\\]|\\.)*")(?:[ \t\r\n]*(:))?|[{}\[\]]/g)) {
    if (token === '{' || token === '[') ++depth;
    else if (token === '}' || token === ']') --depth;
    else if (depth === 1 && colon) {
      const key: string = JSON.parse(name);
      if (seen.has(key)) throw unavailable();
      seen.add(key);
    }
  }
}

async function boundedBody(body: unknown, signal: AbortSignal): Promise<Uint8Array> {
  if (body instanceof Uint8Array && body.byteLength <= maxBodyBytes) return body;
  if (!(body instanceof Readable)) throw unavailable();
  if (signal.aborted) {
    body.destroy();
    throw unavailable();
  }
  const abort = addAbortListener(signal, () => { body.destroy(unavailable()); });
  try {
    let size = 0;
    const chunks: Uint8Array[] = [];
    for await (const chunk of body) {
      if (!(chunk instanceof Uint8Array) || (size += chunk.byteLength) > maxBodyBytes) throw unavailable();
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, size);
  } finally {
    abort[Symbol.dispose]();
  }
}

function exactRead(arn: string, signal: AbortSignal) {
  const command = new GetSubscriptionCommand({ arn });
  command.middlewareStack.add((next, context) => { context.logger = undefined; return next; },
    { step: 'initialize', name: 'loggerMiddleware', override: true });
  let dispatched = false;
  command.middlewareStack.add(next => async args => {
    const { request } = args;
    if (dispatched || signal.aborted || !object(request) || request.protocol !== 'https:' ||
        request.hostname !== 'pricingplanmanager.us-east-1.api.aws' || (request.port !== undefined && request.port !== 443) ||
        request.method !== 'POST' || request.path !== '/v1/GetSubscription') throw unavailable();
    dispatched = true;
    const result = await next(args);
    const response = result.response;
    if (!object(response) || response.statusCode !== 200) {
      if (object(response) && response.body instanceof Readable) response.body.destroy();
      throw unavailable();
    }
    // The SDK drops null members and silently uses the last value for duplicate keys.
    // Reject either ambiguity before handing the original bytes back to the SDK.
    const bytes = await boundedBody(response.body, signal);
    const json = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const wire: unknown = JSON.parse(json);
    if (!object(wire) || Object.hasOwn(wire, 'scheduledChange')) throw unavailable();
    assertUniqueTopLevelMembers(json);
    response.body = bytes;
    return result;
  }, { step: 'deserialize', priority: 'low', name: 'portalSubscriptionSingleDispatch' });
  return command;
}

/** Read the independently pinned subscription once; return observation only, never activation authority. */
export async function readPortalSubscriptionReadiness(
  candidateArn: unknown, sender: Sender, authorized: unknown,
): Promise<Observation> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const a = approval.parse(authorized);
    const account = a.orgInfraAccountId;
    if (candidateArn !== a.subscriptionArn || sender !== a.sender || typeof sender.send !== 'function' ||
        !new RegExp(`^arn:aws:pricingplanmanager:${region}:${account}:subscription/[A-Za-z0-9-]{1,128}$`).test(a.subscriptionArn) ||
        !new RegExp(`^arn:aws:cloudfront::${account}:distribution/E[A-Z0-9]{1,31}$`).test(a.distributionArn) ||
        !new RegExp(`^arn:aws:wafv2:${region}:${account}:global/webacl/[A-Za-z0-9_-]{1,128}/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$`).test(a.webAclArn)) throw unavailable();
    const resourceArns = [a.distributionArn, a.webAclArn];
    if (a.hostedZoneArn !== undefined) resourceArns.push(a.hostedZoneArn);

    const { signal } = controller;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(unavailable()); }, deadlineMs);
    });
    const reply = await Promise.race([deadline, (async () => {
      if (await sender.config.region() !== region || signal.aborted) throw unavailable();
      // Options disable SDK middleware caching for this command's one-shot handler.
      return sender.send(exactRead(a.subscriptionArn, signal), { abortSignal: signal });
    })()]);
    const metadata = reply?.$metadata;
    const sub = reply?.subscription;
    if (metadata?.httpStatusCode !== 200 || metadata.attempts !== 1 ||
        (metadata.totalRetryDelay !== undefined && metadata.totalRetryDelay !== 0) || !sub ||
        sub.arn !== a.subscriptionArn || sub.planFamily !== 'CloudFront' || sub.planTier !== 'FREE' ||
        sub.status !== 'ACTIVE' || sub.scheduledChange !== undefined || !Array.isArray(sub.resourceArns) ||
        sub.resourceArns.length !== resourceArns.length) throw unavailable();
    const observedArns = new Set(sub.resourceArns);
    if (!resourceArns.every(arn => observedArns.has(arn))) throw unavailable();

    return { outcome: 'observed', region, arn: a.subscriptionArn, status: sub.status, currentTier: sub.planTier, resourceArns };
  } catch {
    throw unavailable();
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
