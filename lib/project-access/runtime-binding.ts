import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { LiveContext } from '../config/live-context.js';
import type { OrganizationPipelineBinding } from '../infrastructure/pipeline-binding.js';
import { PROJECT_ACCESS_BINDING_PARAMETER } from './model.cjs';

export { PROJECT_ACCESS_BINDING_PARAMETER };
const coordinatesSchema = z.strictObject({
  sourceAccountId: z.string().regex(/^\d{12}$/),
  instanceArn: z.string().regex(/^arn:aws:sso:::instance\/(?:sso)?ins-[a-zA-Z0-9]{16}$/),
  identityStoreId: z.string().regex(/^(?:d-[0-9a-f]{10}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/),
});

export interface ProjectAccessExecutionBinding {
  version: 1;
  installationId: string;
  managementAccountId: string;
  orgInfraAccountId: string;
  homeRegion: string;
  sourceAccountId: string;
  instanceArn: string;
  identityStoreId: string;
}

export interface ProjectAccessBindingParameter {
  /** `undefined` means the service confirmed ParameterNotFound for the exact parameter. */
  read(): Promise<{ name: string; type: string; version: number; value: string } | undefined>;
  /** Creates the fixed String parameter with overwrite and automatic write retries disabled. */
  create(value: string): Promise<void>;
}

/** Consume the same approved run's validated final handoff; do not discover the foundation again. */
export function expectedProjectAccessBinding(binding: OrganizationPipelineBinding, context: LiveContext): ProjectAccessExecutionBinding {
  const { installationId, managementAccountId, orgInfraAccountId, homeRegion } = binding;
  const native = context.inventory.manifest.installation;
  const { accountIds, identityCenter } = context.generated;
  if (native.installationId !== installationId || native.managementAccountId !== managementAccountId ||
      native.homeRegion !== homeRegion || accountIds.orgInfra !== orgInfraAccountId) {
    throw new Error('final Reconcile context disagrees with the installed pipeline');
  }
  const coordinates = { sourceAccountId: accountIds.source, instanceArn: identityCenter.instanceArn, identityStoreId: identityCenter.identityStoreId };
  if ([managementAccountId, orgInfraAccountId].includes(coordinates.sourceAccountId) || !coordinatesSchema.safeParse(coordinates).success) {
    throw new Error('final Reconcile context lacks valid project access coordinates');
  }
  return { version: 1, installationId, managementAccountId, orgInfraAccountId, homeRegion, ...coordinates };
}

/** Call only after normal Reconcile readiness and whole-batch binding validation. */
export async function ensureProjectAccessBinding(expected: ProjectAccessExecutionBinding, parameter: ProjectAccessBindingParameter): Promise<void> {
  let current = await parameter.read();
  if (current === undefined) {
    await parameter.create(JSON.stringify(expected));
    current = await parameter.read();
  }
  if (!current || current.name !== PROJECT_ACCESS_BINDING_PARAMETER || current.type !== 'String' || current.version !== 1 || typeof current.value !== 'string') {
    throw new Error('missing or invalid project access binding parameter readback');
  }
  let parsed: unknown;
  try { parsed = JSON.parse(current.value); }
  catch { throw new Error('invalid project access binding parameter value'); }
  if (!isDeepStrictEqual(parsed, expected)) throw new Error('stored project access binding disagrees with the final Reconcile context');
}
