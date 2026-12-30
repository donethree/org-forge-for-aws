import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type {
  AttributeValue,
  DeleteItemCommandInput,
  GetItemCommandInput,
  GetItemCommandOutput,
  PutItemCommandInput,
  TransactWriteItemsCommandInput,
} from '@aws-sdk/client-dynamodb';
import {
  directoryId,
  identityStoreId,
  type Principal,
} from './entitlements.js';

export const REQUEST_SECONDS = 300;
export const SESSION_SECONDS = 3600;
const REPLAY_SECONDS = 600;

export type PortalSession = {
  token: string;
  csrf: string;
  principal: Principal;
  origin: string;
  expiresAt: number;
};

export type SignInRequest = {
  requestId: string;
  browserHash: string;
  origin: string;
  issuedAt: number;
  expiresAt: number;
};

export interface StateAccess {
  getItem(
    input: GetItemCommandInput,
  ): Promise<Pick<GetItemCommandOutput, 'Item'>>;
  putItem(input: PutItemCommandInput): Promise<unknown>;
  deleteItem(input: DeleteItemCommandInput): Promise<unknown>;
  transactWriteItems(input: TransactWriteItemsCommandInput): Promise<unknown>;
}

export const opaqueToken = () => randomBytes(32).toString('base64url');
export const digest = (value: string) =>
  createHash('sha256').update(value).digest('hex');
export const opaque = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length === 43 &&
  /^[A-Za-z0-9_-]+$/u.test(value);
export const isRequestId = (value: string) =>
  value[0] === '_' && opaque(value.slice(1));
export const unixTime = () => Math.floor(Date.now() / 1000);
export function sameSecret(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

const key = (pk: string) => ({ pk: { S: pk } });
const requestKey = (requestId: string) => key(`request#${requestId}`);
const sessionKey = (token: string) => key(`session#${digest(token)}`);
const absent = 'attribute_not_exists(pk)';
const number = (value?: AttributeValue) => Number(value?.N ?? Number.NaN);
const sha256 = (value?: string): value is string =>
  typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);

export class SessionStore {
  constructor(
    private readonly db: StateAccess,
    private readonly table: string,
    private readonly now = unixTime,
  ) {}

  async createRequest(request: SignInRequest): Promise<void> {
    if (
      !isRequestId(request.requestId) ||
      !sha256(request.browserHash) ||
      !Number.isSafeInteger(request.issuedAt) ||
      request.expiresAt !== request.issuedAt + REQUEST_SECONDS ||
      request.expiresAt <= this.now()
    )
      throw Error('Invalid sign-in state');
    await this.db.putItem({
      TableName: this.table,
      ConditionExpression: absent,
      Item: {
        ...requestKey(request.requestId),
        browserHash: { S: request.browserHash },
        origin: { S: request.origin },
        issuedAt: { N: String(request.issuedAt) },
        expiresAt: { N: String(request.expiresAt) },
      },
    });
  }

  async getRequest(
    requestId: string,
    now: number,
  ): Promise<SignInRequest | null> {
    if (!isRequestId(requestId)) return null;
    const { Item } = await this.db.getItem({
      TableName: this.table,
      Key: requestKey(requestId),
      ConsistentRead: true,
    });
    const browserHash = Item?.browserHash?.S;
    const origin = Item?.origin?.S;
    const issuedAt = number(Item?.issuedAt);
    const expiresAt = number(Item?.expiresAt);
    if (
      !sha256(browserHash) ||
      !origin ||
      !Number.isSafeInteger(issuedAt) ||
      issuedAt > now ||
      expiresAt !== issuedAt + REQUEST_SECONDS ||
      expiresAt <= now
    )
      return null;
    return { browserHash, origin, issuedAt, expiresAt, requestId };
  }

  async getSession(token: string, now: number): Promise<PortalSession | null> {
    if (!opaque(token)) return null;
    const { Item } = await this.db.getItem({
      TableName: this.table,
      Key: sessionKey(token),
      ConsistentRead: true,
    });
    const expiresAt = number(Item?.expiresAt);
    const origin = Item?.origin?.S;
    const csrf = Item?.csrf?.S;
    const directory = Item?.identityStoreId?.S;
    const userId = Item?.userId?.S;
    if (
      !Number.isSafeInteger(expiresAt) ||
      expiresAt <= now ||
      expiresAt > now + SESSION_SECONDS ||
      !origin ||
      !opaque(csrf) ||
      !identityStoreId(directory) ||
      !directoryId(userId)
    )
      return null;
    return {
      token,
      origin,
      csrf,
      expiresAt,
      principal: { identityStoreId: directory, userId },
    };
  }

  async completeSignIn(
    requestId: string,
    assertionId: string,
    session: PortalSession,
  ): Promise<void> {
    const now = this.now();
    if (
      !isRequestId(requestId) ||
      !assertionId ||
      assertionId.length > 256 ||
      !opaque(session.token) ||
      !opaque(session.csrf) ||
      !directoryId(session.principal.userId) ||
      !identityStoreId(session.principal.identityStoreId) ||
      !Number.isSafeInteger(session.expiresAt) ||
      session.expiresAt <= now ||
      session.expiresAt > now + SESSION_SECONDS
    )
      throw Error('Invalid session state');
    await this.db.transactWriteItems({
      TransactItems: [
        {
          Delete: {
            TableName: this.table,
            Key: requestKey(requestId),
            ConditionExpression: 'expiresAt > :now AND origin = :origin',
            ExpressionAttributeValues: {
              ':now': { N: String(now) },
              ':origin': { S: session.origin },
            },
          },
        },
        {
          Put: {
            TableName: this.table,
            ConditionExpression: absent,
            Item: {
              ...key(`assertion#${digest(assertionId)}`),
              expiresAt: { N: String(now + REPLAY_SECONDS) },
            },
          },
        },
        {
          Put: {
            TableName: this.table,
            ConditionExpression: absent,
            Item: {
              ...sessionKey(session.token),
              expiresAt: { N: String(session.expiresAt) },
              origin: { S: session.origin },
              csrf: { S: session.csrf },
              identityStoreId: { S: session.principal.identityStoreId },
              userId: { S: session.principal.userId },
            },
          },
        },
      ],
    });
  }

  async revokeSession(token: string): Promise<void> {
    if (opaque(token))
      await this.db.deleteItem({
        TableName: this.table,
        Key: sessionKey(token),
      });
  }
}
