import { z } from 'zod';
import { parseDeliveryContract } from './contract.js';
import type { InitializationRequest, ProjectDeliveryContract } from './types.js';

const sha = z.string().regex(/^[a-f0-9]{40}$/, 'a concrete 40-hex CodeCommit commit SHA is required');
const readyRequest = z.object({ reason: z.literal('foundation-ready'), projectKey: z.string().min(1), commitId: sha.optional() }).strict();
const eventSchema = z.object({ version: z.literal('0'), id: z.string().min(1), 'detail-type': z.literal('CodeCommit Repository State Change'),
  source: z.literal('aws.codecommit'), account: z.string().regex(/^\d{12}$/), region: z.string().min(1), time: z.string().datetime(),
  resources: z.array(z.string()).length(1), detail: z.object({ event: z.enum(['referenceCreated', 'referenceUpdated']), repositoryName: z.string().min(1),
    repositoryId: z.string().min(1).optional(), referenceType: z.literal('branch'), referenceName: z.string().min(1), referenceFullName: z.string().min(1),
    commitId: sha, oldCommitId: sha.optional(), callerUserArn: z.string().min(1).optional(),
  }).strict(),
}).strict();

export class SupersededRevision extends Error {
  readonly name = 'SupersededRevision';
  constructor(readonly projectKey: string, readonly commitId: string) { super(`project ${projectKey} source revision ${commitId} was superseded; skip this attempt`); }
}

/** Event fields are mapping claims, not permission to execute a revision. */
export function parseInitializationEvent(input: unknown, contract: ProjectDeliveryContract): InitializationRequest {
  const c = parseDeliveryContract(contract);
  const explicit = readyRequest.safeParse(input);
  if (explicit.success) {
    if (explicit.data.projectKey !== c.projectKey) throw new Error('foundation-ready project mapping mismatch');
    return explicit.data;
  }
  const e = eventSchema.parse(input);
  if (c.state !== 'ready' || e.account !== c.source.accountId || e.region !== c.source.homeRegion || e.resources[0] !== c.repository.arn ||
      e.detail.repositoryName !== c.repository.name || e.detail.referenceName !== c.repository.branch || e.detail.referenceFullName !== `refs/heads/${c.repository.branch}`) throw new Error('source event does not match the ready native project/repository/protected branch');
  return { reason: 'source-push', projectKey: c.projectKey, commitId: e.detail.commitId };
}

export async function selectInitialRevision(input: { request: InitializationRequest; contract: ProjectDeliveryContract;
  getBranchHead(query: { repositoryName: string; branchName: string }): Promise<string | null> }): Promise<string | null> {
  const c = parseDeliveryContract(input.contract); const r = input.request;
  if (!['foundation-ready', 'source-push'].includes(r.reason) || r.projectKey !== c.projectKey || r.reason === 'source-push' && !r.commitId) throw new Error('initialization request project/reason/revision mapping mismatch');
  if (r.commitId !== undefined) sha.parse(r.commitId);
  const head = await input.getBranchHead({ repositoryName: c.repository.name, branchName: c.repository.branch });
  if (head !== null) sha.parse(head);
  if (r.commitId && head !== r.commitId) throw new SupersededRevision(c.projectKey, r.commitId);
  return head;
}
