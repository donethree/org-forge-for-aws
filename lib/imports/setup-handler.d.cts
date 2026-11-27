import type { StackSet } from '@aws-sdk/client-cloudformation';
import type { ImportBinding } from './contracts.js';
import type { CfnTemplate } from '../inventory/types.js';

export function verifyImportStackSet(set: StackSet | undefined, binding: ImportBinding, template: CfnTemplate): string;
