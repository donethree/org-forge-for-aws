const limit = 4096;
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const own = (v: unknown, key: string): unknown => record(v) && Object.hasOwn(v, key) ? v[key] : undefined;

type Inputs = {
  /** Only values vetted by the binding and immutable asset verification path. */
  parameters?: Readonly<Record<string, string>>;
  /** Physical references (not attributes) vetted against exact native resource ownership. */
  resourceRefs?: Readonly<Record<string, string>>;
  lambdaVersionScope?: { accountId: string; region: string };
};

/** Preflight the exact regional template bytes selected for an active change set. */
export function assertPortalLambdaEnvironment(template: unknown, input: Inputs): Record<string, number> {
  const resources = own(template, 'Resources');
  if (!record(resources)) throw new Error('invalid portal Lambda environment template');
  const resolveRef = (ref: string): string => {
    const parameter = own(own(template, 'Parameters'), ref);
    const resource = own(resources, ref);
    const scope = input.lambdaVersionScope;
    let value: unknown;
    if (parameter && !resource && own(parameter, 'Type') === 'String') {
      value = own(input.parameters, ref);
    } else if (resource && !parameter) {
      const type = own(resource, 'Type');
      value = own(input.resourceRefs, ref);
      if (type === 'AWS::Lambda::Version') {
        const target = own(own(resource, 'Properties'), 'FunctionName');
        const targetRef = own(target, 'Ref');
        const fn = typeof targetRef === 'string' ? own(resources, targetRef) : undefined;
        const name = record(target) && Object.keys(target).length === 1 && own(fn, 'Type') === 'AWS::Lambda::Function'
          ? own(own(fn, 'Properties'), 'FunctionName') : target;
        if (!scope || !/^\d{12}$/.test(scope.accountId) || !/^[a-z]{2}(?:-[a-z0-9]+)+-[0-9]+$/.test(scope.region) ||
            typeof name !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(name)) throw new Error();
        const prefix = `arn:aws:lambda:${scope.region}:${scope.accountId}:function:${name}:`;
        if (typeof value !== 'string' || !value.startsWith(prefix) || !/^[1-9]\d*$/.test(value.slice(prefix.length))) throw new Error();
      } else if (type === 'AWS::DynamoDB::Table') {
        if (typeof value !== 'string' || !/^[a-zA-Z0-9_.-]{3,255}$/.test(value)) throw new Error();
      } else throw new Error();
    } else throw new Error();
    if (typeof value !== 'string') throw new Error();
    return value;
  };
  const resolve = (value: unknown, depth = 0): string => {
    if (depth > 16) throw new Error();
    let result: string;
    if (typeof value === 'string') result = value;
    else {
      if (!record(value) || Object.keys(value).length !== 1) throw new Error();
      if (typeof own(value, 'Ref') === 'string') result = resolveRef(value.Ref as string);
      else {
        const join = own(value, 'Fn::Join');
        if (!Array.isArray(join) || join.length !== 2 || typeof join[0] !== 'string' || !Array.isArray(join[1])) throw new Error();
        result = join[1].map((part: unknown) => resolve(part, depth + 1)).join(join[0]);
      }
    }
    if (result.includes('{{resolve:') || result.includes('${Token[')) throw new Error();
    return result;
  };

  const sizes = Object.entries(resources).flatMap(([logicalId, resource]) => {
    if (own(resource, 'Type') !== 'AWS::Lambda::Function') return [];
    if (!/^[A-Za-z][A-Za-z0-9]{0,254}$/.test(logicalId)) throw new Error('invalid portal Lambda logical ID');
    let size = 0;
    try {
      const props = own(resource, 'Properties');
      if (!record(props)) throw new Error();
      if (Object.hasOwn(props, 'Environment')) {
        const env = props.Environment;
        const vars = own(env, 'Variables');
        if (!record(env) || Object.keys(env).length !== 1 || !record(vars)) throw new Error();
        for (const [key, value] of Object.entries(vars)) {
          if (!/^[A-Za-z][A-Za-z0-9_]+$/.test(key)) throw new Error();
          size += Buffer.byteLength(key, 'utf8') + Buffer.byteLength(resolve(value), 'utf8');
        }
      }
    } catch { throw new Error(`unresolved portal Lambda environment: ${logicalId}`); }
    if (size > limit) throw new Error(`portal Lambda environment exceeds ${limit} bytes: ${logicalId} (${size} bytes)`);
    return [[logicalId, size] as const];
  });
  if (!sizes.length) throw new Error('portal Lambda environment template has no functions');
  return Object.fromEntries(sizes);
}
