import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { expect, test } from 'vitest';
import { resolveEcrAccess } from '../lib/images/ecr-access.js';
import { ImagesStack } from '../lib/images/images-stack.js';
import { MemberBaselineStack } from '../lib/members/member-baseline-stack.js';
import { composeMemberStacks } from '../lib/pipeline/member-composition.js';
import { desiredMemberTargets } from '../lib/pipeline/deployment-manifest.js';
import { projectBuildRoleArns } from '../lib/infrastructure/project-pipeline-stack.js';
import { validateOrganizationConfig } from '../lib/config/schema.js';
import type { ActiveAccount } from '../lib/inventory/types.js';
import { nativeContext } from './fixtures/native-context.js';

const install = 'org-forge:111111111111:o-example';
function fixture() {
  const f = nativeContext();
  const config = structuredClone(f.config) as any; config.foundation.images.enabled = true;
  config.projects[0].environments.beta.runtimePullRoleNames = ['service-role/AppExecutionRole'];
  config.projects.push({ ...structuredClone(config.projects[0]), key: 'ledger', repository: 'ledger',
    environments: { beta: { ...config.projects[0].environments.beta, accountName: 'ledger-beta', email: 'ledger@example.com' } } });
  const active: ActiveAccount[] = [{ key: 'project/payments/beta', projectKey: 'payments', envKey: 'beta', accountId: '666666666666', regions: ['us-west-2', 'eu-west-1'] },
    { key: 'project/ledger/beta', projectKey: 'ledger', envKey: 'beta', accountId: '777777777777', regions: ['us-west-2'] }];
  return { config, active, generated: { ...f.context.generated, accountIds: { ...f.context.generated.accountIds, images: '555555555555', projects: { payments: { beta: '666666666666' }, ledger: { beta: '777777777777' } } } } };
}
function allows(statements: any[], role: string, action: string): boolean {
  const account = role.split(':')[4];
  const list = (v: any) => Array.isArray(v) ? v : [v];
  const literal = (value: any): string => typeof value === 'string' ? value : value?.Ref === 'AWS::Partition' ? 'aws'
    : value?.['Fn::Join'] ? value['Fn::Join'][1].map(literal).join(value['Fn::Join'][0]) : JSON.stringify(value);
  return statements.some((s) => s.Effect === 'Allow' && list(s.Action).includes(action) && list(s.Principal?.AWS).map(literal).includes(`arn:aws:iam::${account}:root`) && list(s.Condition?.StringEquals?.['aws:PrincipalArn']).includes(role));
}
test('real repository and member identity policies admit only same-project publishers and exact declared runtime pulls', () => {
  const f = fixture(); const config = validateOrganizationConfig(f.config);
  const access = resolveEcrAccess({ config, active: f.active, orgInfraAccountId: '222222222222', partition: 'aws' });
  const app = new App({ context: { '@aws-cdk/core:versionReporting': false } });
  const stack = new ImagesStack(app, 'Images', { access, installationId: install } as never);
  const template = Template.fromStack(stack).toJSON();
  const repo = Object.values(template.Resources).find((r: any) => r.Type === 'AWS::ECR::Repository' && r.Properties.RepositoryName.startsWith('org-forge/payments-')) as any;
  const statements = repo.Properties.RepositoryPolicyText.Statement;
  const member = 'arn:aws:iam::666666666666:role/OrgForgeMemberDeployRole';
  const runtime = 'arn:aws:iam::666666666666:role/service-role/AppExecutionRole';
  for (const action of ['ecr:PutImage', 'ecr:InitiateLayerUpload', 'ecr:BatchGetImage']) expect(allows(statements, member, action)).toBe(true);
  for (const build of access.payments.buildRoleArns) expect(allows(statements, build, 'ecr:PutImage')).toBe(true);
  for (const action of ['ecr:BatchGetImage', 'ecr:GetDownloadUrlForLayer']) expect(allows(statements, runtime, action)).toBe(true);
  for (const action of ['ecr:PutImage', 'sts:AssumeRole', 'ecr:GetAuthorizationToken']) expect(allows(statements, runtime, action)).toBe(false);
  for (const foreign of [...access.ledger.buildRoleArns, ...access.ledger.memberRoleArns, ...access.ledger.runtimeRoleArns,
    'arn:aws:iam::666666666666:role/AppTaskRole', 'arn:aws:iam::999999999999:role/service-role/AppExecutionRole',
    'arn:aws:sts::666666666666:assumed-role/AppExecutionRole/session']) {
    expect(allows(statements, foreign, 'ecr:BatchGetImage')).toBe(false); expect(allows(statements, foreign, 'ecr:PutImage')).toBe(false);
  }
  expect(JSON.stringify(statements)).not.toContain('ecr:GetAuthorizationToken');
  expect(statements.every((s: any) => !JSON.stringify(s.Principal).includes(':role/'))).toBe(true);
  const memberApp = new App({ context: { '@aws-cdk/core:versionReporting': false } });
  const baseline = new MemberBaselineStack(memberApp, 'Baseline', { initializationMode: 'project', projectKey: 'payments', orgInfraAccountId: '222222222222',
    buildRoleArnsByProject: { payments: access.payments.buildRoleArns }, imagesAccountId: '555555555555', imagesRegion: 'us-west-2', env: { account: '666666666666', region: 'us-west-2' } } as never);
  const policies = JSON.stringify(Template.fromStack(baseline).findResources('AWS::IAM::Policy'));
  expect(policies).toContain('ecr:PutImage'); expect(policies).toContain('repository/org-forge/payments-'); expect(policies).not.toContain('repository/org-forge/ledger-');
});
test('inactive recipients have no new member/runtime/build grants', () => {
  const f = fixture();
  f.config.projects[1].environments.beta.enabled = false;
  const access = resolveEcrAccess({ config: validateOrganizationConfig(f.config), active: f.active, orgInfraAccountId: '222222222222', partition: 'aws' });
  expect(access.ledger).toBeUndefined();
  expect(JSON.stringify(access)).not.toContain('777777777777');
});
test.each(['*', 'service-role/*', 'arn:aws:iam::999999999999:role/App', 'arn:aws:sts::666666666666:assumed-role/App/session', 'service-role/' + 'a'.repeat(65), '/App', 'a//App', 'a'.repeat(513) + '/App'])('rejects invalid runtime role declaration %s', (role) => {
  const f = fixture(); f.config.projects[0].environments.beta.runtimePullRoleNames = [role];
  expect(() => validateOrganizationConfig(f.config)).toThrow();
});
test.each(['${aws:PrincipalTag/pullPath}/AppExecutionRole', 'literal/${aws:userid}/AppExecutionRole'])('policy variables cannot become runtime principal fences: %s', (role) => {
  const f = fixture(); f.config.projects[0].environments.beta.runtimePullRoleNames = [role];
  expect(() => validateOrganizationConfig(f.config)).toThrow();
});
test.each(['${aws:PrincipalTag/pullPath}/AppExecutionRole', 'literal/${aws:userid}/AppExecutionRole'])('direct repository synthesis refuses variable principal ARNs before creating resources: %s', (role) => {
  const app = new App({ context: { '@aws-cdk/core:versionReporting': false } });
  expect(() => new ImagesStack(app, 'Images', { installationId: install,
    access: { payments: { buildRoleArns: [], memberRoleArns: [], runtimeRoleArns: [`arn:aws:iam::666666666666:role/${role}`] } },
  })).toThrow(/exact.*role/i);
  expect(app.node.findChild('Images').node.children.some((child) => child.constructor.name === 'Repository')).toBe(false);
});
test('the real composer preserves each environment account and runtime role path in its repository admission', () => {
  const f = fixture(); const config = validateOrganizationConfig(f.config);
  const app = new App({ context: { '@aws-cdk/core:versionReporting': false } });
  const stacks = composeMemberStacks(app, { config, generated: f.generated, active: f.active, installationId: install, targets: desiredMemberTargets({ config, generated: f.generated }) } as never);
  const images = stacks.find((s) => s.stackName === 'ImagesStack')!;
  const text = JSON.stringify(Template.fromStack(images).toJSON());
  expect(text).toContain('arn:aws:iam::666666666666:role/service-role/AppExecutionRole');
  expect(text).toContain('arn:aws:iam::777777777777:role/service-role/AppExecutionRole');
});
