import { resolveScpTargets, type ScpEvidence } from '../../lib/policies/evidence.js';
import { scpFixture, root, payments, applications, manual } from './scp-evidence.js';

export function planFixture() {
  const { config, live, inventory } = scpFixture();
  config.projects[1].scps = [];
  config.foundation.dns.enabled = false;
  const policy = { id: 'p-FullAWSAccess', name: 'FullAWSAccess', awsManaged: true };
  const evidence: ScpEvidence = { inventory, hierarchy: live, targets: resolveScpTargets(config, inventory, live),
    policies: new Map([[policy.id, policy]]), observed: new Map([[policy.id, { targets: [root, payments, applications, manual],
      document: { Version: '2012-10-17', Statement: [{ Effect: 'Allow', Action: '*', Resource: '*' }] } }]]),
    direct: new Map([root, payments, applications, manual].map((id) => [id, [policy.id]])),
  };
  return { evidence, config };
}
