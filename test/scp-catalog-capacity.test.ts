import { expect, test } from 'vitest';
import { listScps } from '../lib/policies/catalog/registry.js';
import { scpListSchema } from '../lib/policies/catalog/contracts.js';
import { compileScpTarget, canonicalScpJson } from '../lib/policies/compiler.js';
import { packScpTarget } from '../lib/policies/bundles.js';
import type { ScpTarget } from '../lib/policies/evidence.js';

const targets: readonly ScpTarget[] = [
  { key: 'root', id: 'r-demo', parentId: null, accounts: [] },
  { key: 'project/payments', id: 'ou-demo-payments1', parentId: 'ou-demo-applications', accounts: [] },
];
const options: Record<string, readonly string[]> = {
  accountIds: ['111111111111'],
  alarmArns: ['arn:aws:cloudwatch:us-west-2:111111111111:alarm:Audit'],
  aliasArns: ['arn:aws:kms:us-west-2:111111111111:alias/project'],
  allowedCidrs: ['192.0.2.0/24'],
  allowedInstanceTypes: ['t4g.*'],
  allowedModelIds: ['example-model-v1'],
  allowedRegions: ['us-west-2'],
  allowedVpcIds: ['vpc-0123456789abcdef0'],
  analyzerArns: ['arn:aws:access-analyzer:us-west-2:111111111111:analyzer/Baseline'],
  approvedKeyArns: ['arn:aws:kms:us-west-2:111111111111:key/12345678-abcd-1234-abcd-123456781234'],
  backupArns: ['arn:aws:cloudhsm:us-west-2:111111111111:backup/backup-123example'],
  bucketNames: ['payments-archive'],
  clusterArns: ['arn:aws:cloudhsm:us-west-2:111111111111:cluster/cluster-123example'],
  dashboardArns: ['arn:aws:cloudwatch::111111111111:dashboard/Audit'],
  functionArns: ['arn:aws:lambda:us-west-2:111111111111:function:archive'],
  hostedZoneIds: ['Z0123456EXAMPLE'],
  inferenceProfileArns: ['arn:aws:bedrock:us-west-2:111111111111:inference-profile/us.example-model-v1:0'],
  keyArns: ['arn:aws:kms:us-west-2:111111111111:key/12345678-abcd-1234-abcd-123456781234'],
  logGroupArns: ['arn:aws:logs:us-west-2:111111111111:log-group:/audit/logs'],
  mappingArns: ['arn:aws:lambda:us-west-2:111111111111:event-source-mapping:12345678-abcd-1234-abcd-123456781234'],
  modelArns: ['arn:aws:bedrock:us-west-2::foundation-model/example-model-v1:0'],
  mutationPrincipalArns: ['arn:aws:iam::111111111111:role/security/recovery'],
  policyArns: ['arn:aws:iam::111111111111:policy/permissions'],
  roleArns: ['arn:aws:iam::111111111111:role/worker'],
  serviceNames: ['bedrock.amazonaws.com'],
  stackArns: ['arn:aws:cloudformation:us-west-2:111111111111:stack/Audit/12345678-abcd-1234-abcd-123456781234'],
  stackNames: ['Audit'],
  stackSetArns: ['arn:aws:cloudformation:us-west-2:111111111111:stackset/Members:12345678-abcd-1234-abcd-123456781234'],
  topicArns: ['arn:aws:sns:us-west-2:111111111111:audit.fifo'],
  trailArns: ['arn:aws:cloudtrail:us-west-2:111111111111:trail/audit'],
};
const selections = listScps().map(({ id, parameters }) => ({ id, selection: parameters.length === 0 ? id : {
  id, ...Object.fromEntries(parameters.map((parameter) => [parameter, options[parameter]])),
} }));
const usage = { directIds: ['p-FullAWSAccess', 'p-external'], totalPolicies: 2 };

test.each(selections)('$id compiles and fits individually at both supported targets', ({ id, selection }) => {
  for (const target of targets) {
    const scope = target.key === 'root' ? 'root' : 'project';
    const selected = scpListSchema(scope).parse([selection]);
    const result = packScpTarget({ compiled: compileScpTarget(target, selected), before: [], usage });
    expect(result.after).toHaveLength(1);
    expect(result.after[0].controlSids[id]).not.toHaveLength(0);
    expect(result.after[0].document.Statement.every((statement) => statement.Effect === 'Deny')).toBe(true);
    expect(Buffer.byteLength(canonicalScpJson(result.after[0].document), 'utf8')).toBeLessThanOrEqual(5_120);
    expect(result.counts.final).toBe(3);
  }
});

test('multi-family additions pack deterministically without changing configured scope or legacy stack placement', () => {
  const ids = ['compute.restrict-instance-types', 'compute.require-imdsv2', 'cost.restrict-billing-writes',
    'deny-gpu-instances', 'deny-unencrypted-s3-uploads', 'identity.restrict-identity-center-network',
    'network.restrict-transit-gateways', 'security.protect-cloudtrail', 'sharing.restrict-ram-external-shares',
    'storage.deny-s3-public-bucket-acl-headers'];
  const inputs = selections.filter(({ id }) => ids.includes(id)).map(({ selection }) => selection);
  const build = (target: ScpTarget, values: unknown[]) => packScpTarget({
    compiled: compileScpTarget(target, scpListSchema(target.key === 'root' ? 'root' : 'project').parse(values)), before: [], usage,
  });
  for (const target of targets) {
    const plan = build(target, inputs);
    expect(plan).toEqual(build(target, [...inputs].reverse()));
    expect(plan.after.every((bundle) => bundle.targetId === target.id)).toBe(true);
    expect(plan.after.flatMap(({ controlSids }) => Object.keys(controlSids)).sort()).toEqual([...ids].sort());
    const legacySlots = plan.after.map((bundle) => bundle.slot).filter((slot) => typeof slot === 'string');
    expect(legacySlots).toEqual(target.key === 'root' ? ['deny-gpu-instances', 'deny-unencrypted-s3-uploads'] : []);
    expect(build(target, []).ops).toEqual([]);
  }
});
