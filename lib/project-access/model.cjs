'use strict';

// Shared with the packaged Lambda. Keep this wire model dependency-free.
const aliasPattern = /^[a-z][a-z0-9]{0,16}$/;
const keyPattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const accountPattern = /^\d{12}$/;
const regionPattern = /^(?:af|ap|ca|eu|il|me|mx|sa|us)-[a-z]+-\d+$/;
const revisionPattern = /^[a-f0-9]{40}$/;
const projectAccessOwnerTag = 'org-forge:project-access-owner';
const PROJECT_ACCESS_BINDING_PARAMETER = '/org-forge/project-access/v1/binding';

function isProjectKey(value) {
  return typeof value === 'string' && value.length <= 40 && keyPattern.test(value);
}

function requireValid(valid, message) {
  if (!valid) throw new Error(`invalid project access plan: ${message}`);
}

function isMatch(pattern, value) { return typeof value === 'string' && pattern.test(value); }

function hasShape(value, names) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === names.length && names.every((key) => Object.hasOwn(value, key));
}

function parseProjectAccessPlan(plan) {
  requireValid(hasShape(plan, ['version', 'revision', 'installationId', 'instanceArn', 'identityStoreId', 'homeRegion',
    'excludedAccountIds', 'projects']) && plan.version === 1, 'unknown or missing fields');
  requireValid(isMatch(revisionPattern, plan.revision), 'revision must be the source commit ID');
  requireValid(isMatch(/^org-forge:\d{12}:o-[a-z0-9]+$/, plan.installationId) &&
    isMatch(/^arn:aws:sso:::instance\/(?:sso)?ins-[a-zA-Z0-9]{16}$/, plan.instanceArn) &&
    isMatch(/^(?:d-[0-9a-f]{10}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/, plan.identityStoreId) &&
    isMatch(regionPattern, plan.homeRegion), 'installation/Identity Center binding');
  requireValid(Array.isArray(plan.excludedAccountIds) &&
    plan.excludedAccountIds.every((id) => isMatch(accountPattern, id)), 'account binding');
  const assigned = new Set(plan.excludedAccountIds);
  requireValid(assigned.size === plan.excludedAccountIds.length && assigned.has(plan.installationId.split(':')[1]), 'inconsistent excluded account bindings');
  const aliases = new Set(); const projects = new Set();
  requireValid(Array.isArray(plan.projects), 'projects must be an array');
  for (const item of plan.projects) {
    requireValid(hasShape(item, ['key', 'alias', 'environments']) && isProjectKey(item.key) &&
      isMatch(aliasPattern, item.alias) && !aliases.has(item.alias) && !projects.has(item.key), 'invalid or duplicate project/alias');
    aliases.add(item.alias); projects.add(item.key);
    requireValid(Array.isArray(item.environments), 'environments must be an array');
    const keys = new Set();
    for (const env of item.environments) {
      requireValid(hasShape(env, ['key', 'accountId']) && isProjectKey(env.key) && !keys.has(env.key) &&
        isMatch(accountPattern, env.accountId) && !assigned.has(env.accountId), 'duplicate, reserved or invalid environment account binding');
      keys.add(env.key); assigned.add(env.accountId);
    }
  }
  return plan;
}

function isProductionEnv(key) { return key.startsWith('prod'); }

function verifyProjectAccessAliases(installationId, projects, { groups }) {
  const prefix = `${installationId}/project/`;
  const aliasesByKey = new Map(projects.map(({ key, alias }) => [key, alias]));
  const keysByAlias = new Map(projects.map(({ key, alias }) => [alias, key]));
  const names = (alias) => ['Dev', 'NonProdAdmins', 'ProdDebug', 'ProdAdmins'].map((suffix) => `${alias}-${suffix}`);
    const expected = new Map();
    for (const { key, alias } of projects) for (const name of names(alias)) {
      expected.set(name.toLowerCase(), { name, marker: `${prefix}${key}/${alias}/${name}` });
    }
    const seen = new Set();
    for (const item of groups) {
      const name = item.name.toLowerCase();
      const marker = item.description;
      const wanted = expected.get(name);
      if (marker?.startsWith(prefix)) {
        const [key, alias, resourceName, ...extra] = marker.slice(prefix.length).split('/');
        if (aliasesByKey.has(key) || keysByAlias.has(alias)) {
          if (!isProjectKey(key) || !isMatch(aliasPattern, alias) || !resourceName || extra.length || !names(alias).includes(resourceName) || resourceName !== item.name) {
            throw new Error('ambiguous project access group ownership marker');
          }
          if (aliasesByKey.has(key) && aliasesByKey.get(key) !== alias) throw new Error(`project access alias changed for ${key}; revoke and inspect old ownership first`);
          if (keysByAlias.has(alias) && keysByAlias.get(alias) !== key) throw new Error(`project access alias ${alias} is reserved by ${key}`);
        }
      }
      if (!wanted) continue;
      if (seen.has(name) || wanted.name !== item.name || wanted.marker !== marker) throw new Error(`group ownership mismatch: ${wanted.name}`);
      seen.add(name);
    }
}

function projectGrants(plan) {
  return plan.projects.flatMap(({ key, alias, environments }) => {
    const grant = (suffix, permissionSet, accountId, capability) => ({
      projectKey: key, alias, group: `${alias}-${suffix}`, permissionSet, accountId, capability,
    });
    return environments.flatMap(({ key: env, accountId }) => isProductionEnv(env) ? [
        grant('ProdDebug', 'OrgForgeProdDebug', accountId, 'prod-debug'), grant('ProdAdmins', 'OrgForgeProdAdmin', accountId, 'prod-admin'),
    ] : [grant('Dev', 'OrgForgeNonProdDebug', accountId, 'nonprod-debug'), grant('NonProdAdmins', 'OrgForgeNonProdAdmin', accountId, 'nonprod-admin')]);
  });
}

module.exports = { aliasPattern, projectAccessOwnerTag, PROJECT_ACCESS_BINDING_PARAMETER, isProjectKey, isProductionEnv, parseProjectAccessPlan, projectGrants, verifyProjectAccessAliases };
