import { workloadControls } from './workload-controls.js';
import { securityControls } from './security-controls.js';
import { identityControls } from './identity-controls.js';
import { dataControls } from './data-controls.js';

export const additionalFixedControls = { ...workloadControls, ...securityControls, ...identityControls, ...dataControls };
export type AdditionalFixedScpId = keyof typeof additionalFixedControls;
export const additionalFixedScpIds = Object.keys(additionalFixedControls) as AdditionalFixedScpId[];
