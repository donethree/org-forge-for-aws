import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { listScps } from '../lib/policies/catalog/registry.js';
import example from '../config/organization.config.example.js';

test('the operator catalog documents every selectable control and its important limits', () => {
  const doc = readFileSync('docs/SCP_CATALOG.md', 'utf8');
  const references = [...doc.matchAll(/^\[([^\]]+)\]: (https:\/\/\S+)$/gm)];
  for (const control of listScps()) {
    const row = doc.split('\n').find((line) => line.startsWith(`| \`${control.id}\``));
    expect(row, control.id).toBeDefined();
    expect(row).toMatch(/Root, project/);
    expect(control.references.some((url) => row!.includes(url) ||
      references.some(([, label, target]) => row!.includes(`[${label}][]`) && target === url))).toBe(true);
    for (const param of control.parameters) expect(row).toContain(param);
  }
  expect(doc).toMatch(/deny-unencrypted-s3-uploads.*explicit.*header/i);
  expect(doc).toMatch(/endpoint.*not a data residency/i);
  expect(doc).toMatch(/inherit.*intersect/i);
  expect(doc).toMatch(/project selection applies to its \*\*whole native project OU\*\*[^.]*retained accounts/i);
});

test('operators migrate explicitly; the starter adds no optional denies or extra approval', () => {
  const doc = readFileSync('docs/SCP_CATALOG.md', 'utf8');
  expect(example.security.scps).toEqual([]);
  expect(example.projects.every((p: { scps: unknown[] }) => p.scps.length === 0)).toBe(true);
  expect(doc).toMatch(/replace.*security\.extraScps.*security\.scps/i);
  expect(doc).toMatch(/security: \{.*scps: \[\]/);
  expect(doc).toMatch(/projects: \[\{.*scps: \[\]/);
  expect(doc).toMatch(/separate.*revision/i);
  expect(doc).toContain('`ApproveFoundation`');
  expect(doc).toMatch(/no SCP preview or additional approval/i);
});
