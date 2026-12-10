import { legacyScpNames, scpListSchema, scpSelectionId, type LegacyScpName, type ScpControlId, type ScpSelection } from './catalog/contracts.js';
import { renderScp, type DenyStatement } from './catalog/registry.js';
import type { ScpTarget } from './evidence.js';

export interface ScpDocument { Version: '2012-10-17'; Statement: readonly DenyStatement[] }
export interface ScpGroup<Id extends ScpControlId = ScpControlId> { controlId: Id; statements: readonly DenyStatement[] }
export interface CompiledScpTarget { target: ScpTarget; groups: ScpGroup[]; legacyRoot: ScpGroup<LegacyScpName>[] }

export function canonicalScpJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalScpJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().flatMap((key) => {
      const entry = (value as Record<string, unknown>)[key];
      return entry === undefined ? [] : [`${JSON.stringify(key)}:${canonicalScpJson(entry)}`];
    }).join(',')}}`;
  }
  if (value === undefined) throw new Error('SCP state must be serializable');
  return JSON.stringify(value);
}

export function compileScpTarget(target: ScpTarget, selections: readonly ScpSelection[]): CompiledScpTarget {
  const scope = target.key === 'root' ? 'root' : 'project';
  const groups: ScpGroup[] = [], legacyRoot: ScpGroup<LegacyScpName>[] = [];
  for (const selection of scpListSchema(scope).parse(selections).sort((a, b) => scpSelectionId(a).localeCompare(scpSelectionId(b)))) {
    const controlId = scpSelectionId(selection);
    const statements = renderScp(selection);
    const legacy = legacyScpNames.find((id) => id === controlId);
    if (scope === 'root' && legacy) legacyRoot.push({ controlId: legacy, statements });
    else groups.push({ controlId, statements });
  }
  return { target, groups, legacyRoot };
}

export function assertDenyDocument(value: unknown): asserts value is ScpDocument {
  const document = value as ScpDocument | undefined;
  if (document?.Version !== '2012-10-17' || !Array.isArray(document.Statement) || !document.Statement.length ||
      Object.keys(document).some((k) => k !== 'Version' && k !== 'Statement')) throw new Error('invalid owned SCP document');
  const sids = new Set<string>();
  for (const stmt of document.Statement) {
    const resources = stmt?.Resource ?? stmt?.NotResource;
    if (!stmt || stmt.Effect !== 'Deny' || typeof stmt.Sid !== 'string' || !/^[A-Za-z0-9]+$/.test(stmt.Sid) || sids.has(stmt.Sid) ||
        Object.keys(stmt).some((k) => !['Sid', 'Effect', 'Action', 'NotAction', 'Resource', 'NotResource', 'Condition'].includes(k)) ||
        ('Action' in stmt) === ('NotAction' in stmt) || !Array.isArray(stmt.Action ?? stmt.NotAction) ||
        !(stmt.Action ?? stmt.NotAction).length || (stmt.Action ?? stmt.NotAction).some((a: unknown) => typeof a !== 'string' || !a) ||
        ('Resource' in stmt) === ('NotResource' in stmt) ||
        (typeof resources === 'string' ? !resources : !Array.isArray(resources) || !resources.length || resources.some((r: unknown) => typeof r !== 'string' || !r))) {
      throw new Error('invalid, duplicate Sid or non-deny statement in owned SCP');
    }
    sids.add(stmt.Sid);
  }
}
