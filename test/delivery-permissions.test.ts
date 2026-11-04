import { expect, test } from 'vitest';
import { deliveryFixture } from './fixtures/delivery.js';
import { policyDecision } from './fixtures/authorization.js';
import { sourceProjectStatements } from '../lib/project-delivery/permissions.js';

const c = deliveryFixture().contract; const other = deliveryFixture('other').contract;
const active = sourceProjectStatements(c).map((s) => s.toStatementJson());
const inactive = sourceProjectStatements({ ...c, state: 'inactive' }).map((s) => s.toStatementJson());

test('the author identity reads and writes only its own protected repository', () => {
  expect(policyDecision(active, 'codecommit:GitPush', c.repository.arn)).toBe('allow');
  expect(policyDecision(active, 'codecommit:GitPull', c.repository.arn)).toBe('allow');
  expect(policyDecision(active, 'codecommit:GitPull', other.repository.arn)).toBe('implicit');
  expect(policyDecision(active, 'codecommit:GitPush', other.repository.arn)).toBe('implicit');
  expect(policyDecision(active, 'codecommit:DeleteRepository', c.repository.arn)).toBe('implicit');
});

test('protected org-forge identity tags cannot be shed through the author identity', () => {
  expect(policyDecision(active, 'iam:UntagRole', 'arn:aws:iam::333333333333:role/Anything', { 'aws:TagKeys': ['cost', 'org-forge:project'] })).toBe('deny');
  expect(policyDecision(active, 'kms:UntagResource', '*', { 'aws:TagKeys': ['org-forge:installation'] })).toBe('deny');
  expect(policyDecision(active, 'iam:UntagRole', 'arn:aws:iam::333333333333:role/Anything', { 'aws:TagKeys': ['cost'] })).toBe('implicit');
});

test('the author identity cannot mutate its own native foundation stack', () => {
  const foundation = `arn:aws:cloudformation:us-west-2:333333333333:stack/${c.source.foundationStackName}/*`;
  expect(policyDecision(active, 'cloudformation:UpdateStack', foundation)).toBe('deny');
  expect(policyDecision(active, 'cloudformation:DeleteStack', foundation)).toBe('deny');
  expect(policyDecision(active, 'cloudformation:DescribeStacks', foundation)).toBe('implicit');
});

test('inactive projects fence every action explicitly, including already-open sessions', () => {
  for (const [action, resource] of [['codecommit:GitPush', c.repository.arn], ['codecommit:GitPull', c.repository.arn], ['sts:AssumeRole', '*']]) {
    expect(policyDecision(inactive, action, resource)).toBe('deny');
  }
});

test('the author policy fits a single IAM inline policy document', () => {
  expect(JSON.stringify({ Version: '2012-10-17', Statement: active }).length).toBeLessThanOrEqual(10240);
});
