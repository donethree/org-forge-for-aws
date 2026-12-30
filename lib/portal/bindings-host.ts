import { isAbsolute, resolve } from 'node:path';
import { OrganizationConfig } from '../config/schema.js';
import { produceClosedPortalBindings, type PortalNativeClients } from './native-evidence.js';
import {
  readPortalBindingsPipelineProvenance, type PortalBindingsPipelineProvenancePin, type PortalPipelineProvenanceClients,
} from './pipeline-provenance.js';
import { writePrivatePortalBindingsEnvelope, type PortalProducerDigestExport } from './producer-envelope.js';

export type PortalBindingsHostClients = PortalPipelineProvenanceClients & Readonly<PortalNativeClients>;

/**
 * The trusted host authenticates the pin, caller/build/roles and exact approved primary-source config,
 * scopes all supplied senders, and supplies an absolute unused directory path under a private, stable parent.
 * This gate does not load or authenticate source files, obtain credentials, publish, or authorize deployment.
 */
export async function writeApprovedClosedPortalBindings(
  trustedPin: PortalBindingsPipelineProvenancePin, approvedSourceConfig: unknown, clients: PortalBindingsHostClients, output: string,
): Promise<PortalProducerDigestExport<'bindings'>> {
  let config: OrganizationConfig;
  let pin: PortalBindingsPipelineProvenancePin;
  try {
    pin = { ...trustedPin };
    config = OrganizationConfig.parse(approvedSourceConfig);
    if (!config.portal.enabled || config.homeRegion !== pin.homeRegion) throw new Error();
  } catch {
    throw new Error('portal bindings host: config');
  }
  if (typeof output !== 'string' || !isAbsolute(output) || resolve(output) !== output) {
    throw new Error('portal bindings artifact write failed');
  }

  const provenance = await readPortalBindingsPipelineProvenance(pin, clients);
  const bytes = await produceClosedPortalBindings({ config, approvedRevision: provenance.approvedRevision,
    actualInputRevision: provenance.actualInputRevision }, clients);

  // Inspect only our own freshly produced envelope. Write the same buffer, not a reserialization.
  const derived: Pick<PortalBindingsPipelineProvenancePin, 'installationId' | 'orgInfraAccountId' | 'homeRegion'> =
    JSON.parse(new TextDecoder().decode(bytes));
  if (derived.installationId !== provenance.installationId || derived.orgInfraAccountId !== provenance.orgInfraAccountId ||
      derived.homeRegion !== provenance.homeRegion) {
    throw new Error('portal bindings host: coordinates');
  }
  return writePrivatePortalBindingsEnvelope(output, bytes);
}
