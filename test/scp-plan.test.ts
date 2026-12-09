import { expect, test } from 'vitest';
import { buildScpPlan } from '../lib/policies/plan.js';
import { LEGACY_SCP_STACK, scpBundleStackName } from '../lib/policies/scp-names.js';
import { root, payments, retained, source, applications } from './fixtures/scp-evidence.js';
import { planFixture } from './fixtures/scp-plan.js';

test('plans exact root legacy and project shard writes, including real OU membership and unchanged inherited policies', () => {
  const { evidence, config } = planFixture();
  config.security.scps = ['deny-gpu-instances'];
  const plan = buildScpPlan({ config, evidence });
  expect(plan.changes.map((c) => [c.stackName, c.target.id])).toEqual([[LEGACY_SCP_STACK, root], [scpBundleStackName('project/payments'), payments]]);
  expect(plan.changes[1].after).toMatchObject([{ document: { Statement: [{ Action: ['iam:CreateUser'] }] } }]);
  expect(plan.targets.find((t) => t.target.id === payments)).toMatchObject({ target: { accounts: expect.arrayContaining([retained]) },
    inherited: [{ id: root, policies: ['p-FullAWSAccess'] }, { id: applications, policies: ['p-FullAWSAccess'] }], counts: { peak: 2, final: 2 } });
  expect(plan.targets.find((t) => t.target.id === payments)?.target.accounts).not.toContain(source);
  expect(buildScpPlan({ config: { ...config, projects: [...config.projects].reverse() }, evidence })).toEqual(plan);
});

test('blocks missing native OU or planned affected topology, but reports it without writes when no policies change', () => {
  const { config, evidence } = planFixture();
  config.projects.push({ ...config.projects[0], key: 'new' });
  expect(() => buildScpPlan({ config, evidence })).toThrow(/new.*topology|topology.*new/i);
  config.projects[2].scps = [];
  config.security.scps = ['identity.deny-iam-user-create'];
  expect(() => buildScpPlan({ config, evidence })).toThrow(/topology/i);
  config.security.scps = []; config.projects[0].scps = [];
  config.importedAccounts = [{ key: 'waiting', accountId: '999999999999', ouName: 'Pending' }];
  const plan = buildScpPlan({ config, evidence });
  expect(plan.changes).toEqual([]);
  expect(plan.impact.pending.map((x) => x.key)).toEqual(expect.arrayContaining(['project/new', 'imported/waiting']));
});

test('Region restrictions include the home and enabled deploy Regions and cannot contradict root selection', () => {
  const { config, evidence } = planFixture();
  const restrict = (...allowedRegions: string[]) => ({ id: 'region.restrict-requested-regions' as const, allowedRegions });
  config.projects[0].scps = [restrict('us-east-1')];
  expect(() => buildScpPlan({ config, evidence })).toThrow(/us-west-2/);
  config.security.scps = [restrict('us-west-2')];
  config.projects[0].scps = [restrict('us-west-2', 'us-east-1')];
  expect(() => buildScpPlan({ config, evidence })).toThrow(/root.*us-east-1|us-east-1.*root/);
  config.projects[0].scps = [];
  config.projects[0].environments.beta = { enabled: true, accountName: 'beta', email: 'beta@example.com', deployRegions: ['eu-west-1'] };
  expect(() => buildScpPlan({ config, evidence })).toThrow(/eu-west-1/);
});
