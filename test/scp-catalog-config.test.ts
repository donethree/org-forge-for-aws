import { expect, test } from 'vitest';
import { parseHelperConfig } from '../bin/support/organization-model.js';
import example from '../config/organization.config.example.js';
import { validateOrganizationConfig } from '../lib/config/schema.js';

const project = { key: 'payments', templateVersion: '1.0', repository: false, environments: {}, scps: [] };
const security = { scpGuardrails: true, requireReviewForSCPChanges: true, costProfile: 'minimal', scps: [] };
const config = { ...example, security, projects: [project] };
const region = { id: 'region.restrict-requested-regions', allowedRegions: ['us-west-2'] };

test.each([validateOrganizationConfig, parseHelperConfig])('requires explicit lists at both scopes (%#)', (parse) => {
  expect(parse(config)).toMatchObject({ security: { scps: [] }, projects: [{ scps: [] }] });
  expect(() => parse({ ...config, security: { ...security, scps: undefined } })).toThrow(/security.*scps|"scps"/s);
  expect(() => parse({ ...config, projects: [{ ...project, scps: undefined }] })).toThrow(/projects.*scps|"scps"/s);
});

test.each([validateOrganizationConfig, parseHelperConfig])('validates named and parameterized entries (%#)', (parse) => {
  expect(parse({ ...config, projects: [{ ...project, scps: [region, 'deny-gpu-instances'] }] }).projects[0].scps).toEqual([region, 'deny-gpu-instances']);
  for (const scps of [[region.id], [{ ...region, allowedRegions: [] }], [{ ...region, allowedRegions: ['us-west-2', 'us-west-2'] }],
    [{ ...region, allowedRegions: ['bad-region'] }], [{ ...region, exempt: '*' }], [region, { ...region, allowedRegions: ['us-east-1'] }], ['unknown'], [region, 'identity.deny-iam-user-create', 'identity.deny-iam-user-create']]) {
    expect(() => parse({ ...config, security: { ...security, scps } })).toThrow(/scps/);
  }
  expect(() => parse({ ...config, security: { ...security, extraScps: [] } })).toThrow(/extraScps/);
});

test.each([validateOrganizationConfig, parseHelperConfig])('accepts both new named SCPs at root and project scope (%#)', (parse) => {
  const scps = ['organization.restrict-region-opt-in', 'identity.deny-long-lived-credentials'];
  expect(parse({ ...config, security: { ...security, scps }, projects: [{ ...project, scps }] }))
    .toMatchObject({ security: { scps }, projects: [{ scps }] });
});

test.each([validateOrganizationConfig, parseHelperConfig])('disabling guardrails cannot silently skip an explicit selection (%#)', (parse) => {
  const disabled = { ...security, scpGuardrails: false };
  expect(parse({ ...config, security: disabled }).security.scps).toEqual([]);
  expect(() => parse({ ...config, security: { ...disabled, scps: [region] } })).toThrow(/scpGuardrails/);
  expect(() => parse({ ...config, security: disabled, projects: [{ ...project, scps: [region] }] })).toThrow(/scpGuardrails/);
});
