import { expect, it } from 'vitest';
import { SessionStore } from '../auth/session-store.js';
import {
  FakeDynamo,
  correlation,
  session,
  time,
} from './support/auth-fixtures.js';

it('creates at most one session on concurrent request reuse; independent request cannot reuse its assertion', async () => {
  const fake = new FakeDynamo();
  const store = new SessionStore(fake, 'test-table', () => time);
  const second = { ...session, token: 'c'.repeat(43) };
  await store.createRequest(correlation);
  const outcomes = await Promise.allSettled([
    store.completeSignIn(correlation.requestId, 'assertion-one', session),
    store.completeSignIn(correlation.requestId, 'assertion-one', second),
  ]);
  expect(outcomes.map((r) => r.status).sort()).toEqual([
    'fulfilled',
    'rejected',
  ]);
  expect(
    [
      await store.getSession(session.token, time),
      await store.getSession(second.token, time),
    ].filter(Boolean),
  ).toHaveLength(1);
  const request = { ...correlation, requestId: `_${'d'.repeat(43)}` };
  await store.createRequest(request);
  await expect(
    store.completeSignIn(request.requestId, 'assertion-one', second),
  ).rejects.toThrow();
  expect(await store.getRequest(request.requestId, time)).toEqual(request);
});

it('does not rely on delayed TTL deletion for request or session expiration', async () => {
  const fake = new FakeDynamo();
  let now = time;
  const store = new SessionStore(fake, 'test-table', () => now);
  await store.createRequest(correlation);
  expect(
    await store.getRequest(correlation.requestId, correlation.expiresAt),
  ).toBeNull();
  now = correlation.expiresAt;
  await expect(
    store.completeSignIn(correlation.requestId, 'assertion-one', session),
  ).rejects.toThrow();
  now = time;
  await store.completeSignIn(correlation.requestId, 'assertion-one', session);
  expect(await store.getSession(session.token, session.expiresAt)).toBeNull();
  expect(await store.getSession(session.token, time)).toMatchObject({
    principal: session.principal,
  });
  await store.revokeSession(session.token);
  expect(await store.getSession(session.token, time)).toBeNull();
});
