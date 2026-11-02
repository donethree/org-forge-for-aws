/** Deliberately independent IAM subset evaluator; not an AWS IAM simulator. */
type Context = Record<string, string | string[]>;
const list = (v: any): any[] => v === undefined ? [] : Array.isArray(v) ? v : [v];
function expand(value: string, context: Context): string | undefined {
  let absent = false;
  const result = value.replace(/\$\{([^}]+)\}/g, (_, key) => { const v = context[key]; if (!v || Array.isArray(v)) { absent = true; return ''; } return v; });
  return absent ? undefined : result;
}
const glob = (pattern: string, value: string, insensitive = false) => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, insensitive ? 'i' : '').test(value);
function conditions(input: Record<string, any> = {}, context: Context): boolean {
  return Object.entries(input).every(([operator, entries]) => Object.entries(entries).every(([key, expected]) => {
    const actual = list(context[key]); const exists = actual.length > 0;
    const values = list(expected).map((v) => expand(String(v), context)).filter((v) => v !== undefined);
    if (operator === 'Null') return String(!exists) === String(values[0]);
    if (operator.endsWith('IfExists') && !exists) return true;
    const op = operator.replace(/^For(AllValues|AnyValue):/, '').replace(/IfExists$/, '');
    const negative = ['StringNotEquals', 'StringNotLike', 'ArnNotEquals', 'ArnNotLike'].includes(op);
    if (!exists) return operator.startsWith('ForAllValues:') || negative;
    const one = (a: string) => {
      const hit = values.some((v) => /Like$/.test(op) ? glob(v!, a) : a === v);
      if (!['StringEquals', 'StringNotEquals', 'ArnEquals', 'ArnNotEquals', 'StringLike', 'StringNotLike', 'ArnLike', 'ArnNotLike', 'Bool'].includes(op)) throw new Error(`unimplemented IAM condition ${operator}`);
      return negative ? !hit : hit;
    };
    return operator.startsWith('ForAllValues:') || negative && !operator.startsWith('ForAnyValue:') ? actual.every(one) : actual.some(one);
  }));
}
export function policyDecision(statements: any[], action: string, resource: string, context: Context = {}): 'allow' | 'deny' | 'implicit' {
  let allowed = false;
  for (const s of statements) {
    const match = (patterns: any, value: string, insensitive = false) => list(patterns).some((p) => { const v = expand(p, context); return v !== undefined && glob(v, value, insensitive); });
    if (!(s.NotAction ? !match(s.NotAction, action, true) : match(s.Action, action, true)) ||
        !(s.NotResource ? !match(s.NotResource, resource) : match(s.Resource ?? '*', resource)) || !conditions(s.Condition, context)) continue;
    if (s.Effect === 'Deny') return 'deny';
    allowed = true;
  }
  return allowed ? 'allow' : 'implicit';
}
export function effectiveAllow(identity: any[], boundary: any[] | undefined, action: string, resource: string, context: Context = {}): boolean {
  return policyDecision(identity, action, resource, context) === 'allow' && (!boundary || policyDecision(boundary, action, resource, context) === 'allow');
}
export function trustAllows(document: any, principal: string, context: Context = {}): boolean {
  const accountRoot = `arn:aws:iam::${principal.split(':')[4]}:root`;
  const statements = list(document.Statement).filter((s) => list(s.Principal?.AWS).some((p) => p === principal || p === accountRoot || p === '*'));
  return policyDecision(statements, 'sts:AssumeRole', '*', { ...context, 'aws:PrincipalArn': principal }) === 'allow';
}
