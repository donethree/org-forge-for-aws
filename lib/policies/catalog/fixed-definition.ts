import type { DenyStatement } from './registry.js';

export interface FixedScpDefinition {
  readonly coverage: string;
  readonly limitations: string;
  readonly prerequisites: string;
  readonly references: readonly string[];
  readonly statements: readonly DenyStatement[];
}

export function fixedDeny(sid: string, actions: readonly string[], reference: string,
  coverage: string, limitations: string, prerequisites = ''): FixedScpDefinition {
  return { coverage, limitations, prerequisites, references: [reference],
    statements: [{ Sid: sid, Effect: 'Deny', Action: actions, Resource: '*' }] };
}
