import { validHelperLogGroup as validLogGroupName } from './pipeline-discovery.js';
import type { PipelineLocation } from './pipeline-inspection.js';

/** A conservative exact-resource subset, not an IAM-policy evaluator. Actual
 * service authorization still applies; never interpret a wildcard as a grant. */
export function grantedLogGroups(policy: unknown, location: Pick<PipelineLocation, 'accountId' | 'region'>): string[] {
  const statements = (policy as { Statement?: unknown } | null)?.Statement;
  if (!Array.isArray(statements)) throw new Error('installed diagnostics policy is malformed');
  const groups = new Set<string>();
  const prefix = `arn:aws:logs:${location.region}:${location.accountId}:log-group:`;
  for (const statement of statements) {
    const actions = Array.isArray(statement.Action) ? statement.Action : [statement.Action];
    if (statement.Effect !== 'Allow' || !actions.includes('logs:GetLogEvents')) continue;
    const resources = Array.isArray(statement.Resource) ? statement.Resource : [statement.Resource];
    for (const resource of resources) if (typeof resource === 'string' && resource.startsWith(prefix) && resource.endsWith(':*')) {
      const group = resource.slice(prefix.length, -2); if (validLogGroupName(group)) groups.add(group);
    }
  }
  return [...groups].sort();
}
