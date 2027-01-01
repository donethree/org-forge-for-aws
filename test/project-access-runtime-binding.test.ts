import { expect, test, vi } from 'vitest';
import { ensureProjectAccessBinding, expectedProjectAccessBinding, type ProjectAccessBindingParameter } from '../lib/project-access/runtime-binding.js';
import { nativeContext } from './fixtures/native-context.js';
import { pipelineBinding } from './fixtures/pipeline.js';

const expected = {
  version: 1 as const,
  installationId: 'org-forge:111111111111:o-example',
  managementAccountId: '111111111111',
  orgInfraAccountId: '222222222222',
  homeRegion: 'us-west-2',
  instanceArn: 'arn:aws:sso:::instance/ssoins-1234567890123456',
  identityStoreId: 'd-1234567890',
};
const saved = { name: '/org-forge/project-access/v1/binding', type: 'String', version: 1, value: JSON.stringify(expected) };

function transport() {
  return { read: vi.fn<ProjectAccessBindingParameter['read']>(), create: vi.fn<ProjectAccessBindingParameter['create']>() };
}

test('builds the execution binding from final context with the installed v1 pipeline shape', () => {
  expect(expectedProjectAccessBinding(pipelineBinding, nativeContext(true).context)).toEqual(expected);
});

test.each([
  { installationId: 'org-forge:111111111111:o-foreign' },
  { installationId: 'org-forge:999999999999:o-example', managementAccountId: '999999999999' },
  { orgInfraAccountId: '999999999999' },
  { homeRegion: 'us-east-1' },
])('rejects context that disagrees with the installed core: %j', (overrides) => {
  expect(() => expectedProjectAccessBinding({ ...pipelineBinding, ...overrides }, nativeContext(true).context)).toThrow(/installed pipeline/);
});

test.each([{ instanceArn: '' }, { identityStoreId: 'malformed' }])('rejects unavailable or malformed Identity Center coordinates: %j', (overrides) => {
  const { context } = nativeContext(true);
  context.generated.identityCenter = { ...context.generated.identityCenter, ...overrides };
  expect(() => expectedProjectAccessBinding(pipelineBinding, context)).toThrow(/coordinates/);
});

test('first run reads absence, creates only the execution record, then confirms readback', async () => {
  const parameter = transport();
  parameter.read.mockResolvedValueOnce(undefined).mockResolvedValueOnce(saved);
  await ensureProjectAccessBinding(expected, parameter);
  expect(parameter.read).toHaveBeenCalledTimes(2);
  expect(parameter.create).toHaveBeenCalledTimes(1);
  expect(JSON.parse(parameter.create.mock.calls[0][0])).toEqual(expected);
  expect(parameter.read.mock.invocationCallOrder[0]).toBeLessThan(parameter.create.mock.invocationCallOrder[0]);
  expect(parameter.create.mock.invocationCallOrder[0]).toBeLessThan(parameter.read.mock.invocationCallOrder[1]);
});

test('an exact retry reuses the stored record without writing, regardless of JSON key order', async () => {
  const parameter = transport();
  parameter.read.mockResolvedValue({ ...saved, value: JSON.stringify(Object.fromEntries(Object.entries(expected).reverse())) });
  await ensureProjectAccessBinding(expected, parameter);
  expect(parameter.read).toHaveBeenCalledTimes(1);
  expect(parameter.create).not.toHaveBeenCalled();
});

test.each([
  { ...saved, value: JSON.stringify({ ...expected, sourceAccountId: '333333333333' }) },
  { ...saved, value: JSON.stringify({ ...expected, identityStoreId: 'd-9999999999' }) },
  { ...saved, value: JSON.stringify({ ...expected, projects: [] }) },
  { ...saved, value: '{' },
  { ...saved, version: 2 },
  { ...saved, type: 'SecureString' },
  { ...saved, name: '/other/parameter' },
])('existing drift or malformed readback is never overwritten: %j', async (record) => {
  const parameter = transport();
  parameter.read.mockResolvedValue(record);
  await expect(ensureProjectAccessBinding(expected, parameter)).rejects.toThrow(/binding/);
  expect(parameter.create).not.toHaveBeenCalled();
});

test('a denied parameter read is not evidence that the parameter is absent', async () => {
  const parameter = transport();
  parameter.read.mockRejectedValue(new Error('AccessDeniedException'));
  await expect(ensureProjectAccessBinding(expected, parameter)).rejects.toThrow('AccessDeniedException');
  expect(parameter.create).not.toHaveBeenCalled();
});

test('an uncertain create fails without retrying or continuing on the same run', async () => {
  const parameter = transport();
  parameter.read.mockResolvedValueOnce(undefined);
  parameter.create.mockRejectedValue(new Error('TimeoutError'));
  await expect(ensureProjectAccessBinding(expected, parameter)).rejects.toThrow('TimeoutError');
  expect(parameter.read).toHaveBeenCalledTimes(1);
  expect(parameter.create).toHaveBeenCalledTimes(1);
});

test.each([undefined, { ...saved, version: 2 }])('a create is not success without exact readback: %j', async (record) => {
  const parameter = transport();
  parameter.read.mockResolvedValueOnce(undefined).mockResolvedValueOnce(record);
  await expect(ensureProjectAccessBinding(expected, parameter)).rejects.toThrow(/binding/);
  expect(parameter.create).toHaveBeenCalledTimes(1);
});
