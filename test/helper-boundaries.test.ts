import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import ts from 'typescript';
import { expect, test } from 'vitest';

function files(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => entry.isDirectory() ? files(join(directory, entry.name))
    : entry.name.endsWith('.ts') ? [join(directory, entry.name)] : []);
}
function runtimeImports(path: string): string[] {
  const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
  return source.statements.flatMap((node) => {
    if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier)) return [];
    const clause = node.importClause;
    if (clause?.isTypeOnly) return [];
    if (!clause?.name && clause?.namedBindings && ts.isNamedImports(clause.namedBindings) && clause.namedBindings.elements.every((e) => e.isTypeOnly)) return [];
    return [node.moduleSpecifier.text];
  });
}
// Shared data-only schemas and readers do not load the deployment runtime.
const sharedContracts = new Set([
  '../../lib/imports/contracts.js', '../../lib/imports/inventory.js', '../../lib/imports/shared-placement.js',
  '../../lib/project-access/model.cjs', '../../lib/config/supported-regions.js',
  '../../lib/policies/catalog/contracts.js', '../../lib/cloudtrail/config.js',
  '../../lib/config/schema.js', '../../lib/inventory/types.js',
  '../lib/config/load-organization-config.js',
]);
test('local helper runtime is independent of deployment libraries and CDK', () => {
  const violations = ['bin/profiles.ts', 'bin/pipeline.ts', ...files('bin/support')].flatMap((path) => runtimeImports(path)
    .filter((module) => (module.includes('/lib/') && !sharedContracts.has(module)) || module.startsWith('aws-cdk-lib')).map((module) => `${path} -> ${module}`));
  expect(violations).toEqual([]);
});
test('the shared local config loader depends only on Node filesystem and path helpers', () => {
  const builtins = new Set(['node:fs/promises', 'node:path', 'node:url']);
  expect(runtimeImports('lib/config/load-organization-config.ts').filter((name) => !builtins.has(name))).toEqual([]);
});
test('shared config and inventory parsers depend only on data contracts and built-ins', () => {
  const allowed = new Set([
    'lib/config/schema.ts', 'lib/inventory/types.ts', 'lib/config/supported-regions.ts', 'lib/config/names.ts',
    'lib/access/diagnostics-model.ts', 'lib/access/permission-set-outputs.ts', 'lib/imports/contracts.ts',
    'lib/project-access/model.cjs', 'lib/policies/catalog/contracts.ts', 'lib/cloudtrail/config.ts',
    'lib/cloudtrail/names.ts', 'lib/cloudtrail/ownership.ts', 'lib/pipeline/deployment-target.ts',
    ...['fixed-controls', 'workload-controls', 'scoped-controls', 'advanced-controls', 'security-controls',
      'identity-controls', 'data-controls', 'fixed-definition'].map((name) => `lib/policies/catalog/${name}.ts`),
  ]);
  const imports = new Set(['zod', 'node:crypto']);
  const violations = [...allowed].filter((file) => file.endsWith('.ts')).flatMap((file) => runtimeImports(file)
    .filter((name) => !imports.has(name) && (!name.startsWith('.') ||
      !allowed.has(normalize(join(dirname(file), name.replace(/\.js$/, '.ts'))))))
    .map((name) => `${file} -> ${name}`));
  expect(violations).toEqual([]);
});
test('deployment libraries never import operational helper implementations', () => {
  expect(files('lib').flatMap((path) => runtimeImports(path).filter((module) => /bin\/(?:support|profiles|pipeline\.)/.test(module)).map((module) => `${path} -> ${module}`))).toEqual([]);
});
