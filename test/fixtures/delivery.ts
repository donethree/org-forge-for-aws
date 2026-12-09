import { nativeContext } from './native-context.js';
import { generatedFromInventory } from '../../lib/config/live-context.js';
import { validateOrganizationConfig } from '../../lib/config/schema.js';
import { selectActiveAccounts } from '../../lib/inventory/reconcile.js';
import { buildDeliveryContract } from '../../lib/project-delivery/contract.js';

export function deliveryFixture(projectKey = 'payments') {
  const f = nativeContext();
  const inventory = f.context.inventory;
  const beta = inventory.accounts['project/payments/beta'];
  delete inventory.accounts['project/payments/beta'];
  const owner = inventory.manifest.stacks[beta.stackName];
  owner.accountKeys = [];
  const config = validateOrganizationConfig({ ...f.config, projects: [{ key: projectKey, templateVersion: '0.1', repository: projectKey, scps: [],
    environments: { beta: { enabled: true, accountName: `${projectKey}-beta`, email: `aws+${projectKey}-beta@example.com`, deployRegions: ['eu-west-1'] },
      prod: { enabled: true, accountName: `${projectKey}-prod`, email: `aws+${projectKey}-prod@example.com`, deployRegions: ['us-east-1'] },
      sandbox: [{ name: 'dev', enabled: true, accountName: `${projectKey}-dev`, email: `aws+${projectKey}-dev@example.com`, deployRegions: ['eu-west-1'] }] } }] });
  for (const [envKey, accountId] of [['beta', '666666666666'], ['prod', '777777777777'], ['dev', '888888888888']]) {
    const key = `project/${projectKey}/${envKey}`;
    const accountName = `${projectKey}-${envKey}`;
    const logicalId = `${envKey}Account`; const outputKey = `${envKey}AccountId`;
    inventory.accounts[key] = { ...beta, key, projectKey, envKey, accountName, email: `aws+${accountName}@example.com`, accountId, logicalId, outputKey };
    owner.accountKeys.push(key);
    const stack = inventory.stacks[beta.stackName];
    stack.template.Resources[logicalId] = { Type: 'AWS::Organizations::Account', Properties: { AccountName: accountName, Email: `aws+${accountName}@example.com` } };
    stack.physicalIds[logicalId] = accountId; stack.outputs[outputKey] = accountId;
    inventory.accountStates![accountId] = 'ACTIVE';
  }
  inventory.manifest.accounts = inventory.accounts;
  const context = { ...f.context, inventory, active: selectActiveAccounts(config, inventory),
    generated: generatedFromInventory({ config, inventory, identityCenter: f.context.generated.identityCenter }) };
  return { config, context, contract: buildDeliveryContract({ config, context, projectKey, state: 'active' }) };
}
