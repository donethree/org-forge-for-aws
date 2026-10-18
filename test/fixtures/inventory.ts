/** Synthetic native ownership records; never point at live AWS resources. */
export function inventoryFixture() {
  return {
    version: 1,
    installation: {
      installationId: 'org-forge:111111111111:o-example',
      managementAccountId: '111111111111', organizationId: 'o-example',
      organizationName: 'example-org', homeRegion: 'us-west-2',
    },
    stacks: {
      OrgForgeProjectPaymentsStack: {
        state: 'owned', accountKeys: ['project/payments/beta'],
      },
    },
    accounts: {
      'foundation/org-infra': {
        key: 'foundation/org-infra', kind: 'foundation', stackName: 'OrgForgeBootstrapStack',
        logicalId: 'OrgInfraAccountA123', outputKey: 'OrgInfraAccountId',
        accountName: 'org-infra', email: 'aws+org-infra@example.com', accountId: '222222222222',
      },
      'foundation/source': {
        key: 'foundation/source', kind: 'foundation', stackName: 'OrgForgeBootstrapStack',
        logicalId: 'SourceAccountB456', outputKey: 'SourceAccountId',
        accountName: 'source', email: 'aws+source@example.com', accountId: '333333333333',
      },
      'project/payments/beta': {
        key: 'project/payments/beta', kind: 'project', projectKey: 'payments', envKey: 'beta',
        stackName: 'OrgForgeProjectPaymentsStack', logicalId: 'BetaAccountC789', outputKey: 'BetaAccountId',
        accountName: 'payments-beta', email: 'AWS+payments-beta@Example.com', accountId: '666666666666',
      },
    },
  };
}
