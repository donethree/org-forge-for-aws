import { createRequire } from 'node:module';
import { vi } from 'vitest';

const require = createRequire(import.meta.url);
const { Stage } = require('aws-cdk-lib');
const { Template } = require('aws-cdk-lib/assertions');
const forbidden = (): never => { throw new Error('CDK synthesis is forbidden in local tests; use a plain fixture or constructor/property checks'); };
Stage.prototype.synth = forbidden;
Template.fromStack = forbidden;

// Rendering is an external boundary for reconciliation tests, not their subject.
// Test the real native readers/checkpoints/lifecycle logic with plain templates.
vi.mock('../lib/pipeline/phase2-templates.js', async (original) => ({
  ...await original<typeof import('../lib/pipeline/phase2-templates.js')>(),
  defaultSynthStacks: (await import('./fixtures/rendering.js')).managementTemplates,
  ownershipTemplate: (await import('./fixtures/rendering.js')).ownershipTemplate,
}));
vi.mock('../lib/pipeline/member-composition.js', async (original) => ({
  ...await original<typeof import('../lib/pipeline/member-composition.js')>(),
  synthesizeMemberTemplates: (await import('./fixtures/rendering.js')).memberTemplates,
  synthesizeManagementAssignments: (await import('./fixtures/rendering.js')).managementAssignments,
}));
