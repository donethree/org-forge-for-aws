// Only the operator runs these tests: they synthesize and bundle CDK stacks.
export default { test: { include: ['test/import-control-template.test.ts', 'test/import-pipeline-template.test.ts',
  'test/project-access-pipeline-template.test.ts'] } };
