import { expect, test } from 'vitest';
import { applyBootstrapTargets } from '../lib/bootstrap/apply-targets.js';
import { nativePhase2Fixture } from './fixtures/native-phase2.js';

test('bootstrap journals toolkits and source before seeding, then the org pipeline, using the same native lifecycle executor', async () => {
  const f = nativePhase2Fixture(false, false);
  let seeds = 0;
  const context = await applyBootstrapTargets({ ...f.deps.deployment, loadInventory: f.loadNative, persistInventory: f.deps.persistInventory,
    async seedSource(repository) {
      seeds++;
      expect(repository).toEqual({ accountId: '222222222222', region: 'us-west-2', repositoryName: 'organization', branch: 'main' });
      const live = await f.loadNative();
      expect(live.manifest.targetStates?.['member/222222222222/us-west-2/OrganizationSourceStack']).toEqual({ state: 'owned' });
      expect(live.manifest.targetStates?.['bootstrap/222222222222/us-west-2/CDKToolkit']).toEqual({ state: 'owned' });
      expect(live.manifest.targetStates?.['bootstrap/333333333333/us-west-2/CDKToolkit']).toBeUndefined();
      expect(f.native.has('member/222222222222/us-west-2/OrganizationPipelineStack')).toBe(false);
    },
  }, { config: f.config, identityCenter: f.context.generated.identityCenter });
  expect(seeds).toBe(1);
  expect(context.inventory.manifest.targetStates?.['member/222222222222/us-west-2/OrganizationPipelineStack']).toEqual({ state: 'owned' });
  expect(context.inventory.manifest.targets).toHaveLength(4);
  expect(f.writes.filter((w) => w === 'deploy:CDKToolkit')).toHaveLength(1);
  expect(f.native.has('member/222222222222/us-west-2/OrgForgeAccessStack')).toBe(false);
  expect(f.native.has('member/222222222222/us-west-2/OrgForgeProjectPipelinePayments')).toBe(false);
});

test('an interrupted source apply recovers its recorded native success on a fresh bootstrap without recreating toolkits/source', async () => {
  const f = nativePhase2Fixture(false, false);
  let crash = true; let seeds = 0;
  const deps = { ...f.deps.deployment, loadInventory: f.loadNative, persistInventory: f.deps.persistInventory,
    async deployTarget(...args: Parameters<typeof f.deps.deployment.deployTarget>) {
      await f.deps.deployment.deployTarget(...args);
      if (crash) { crash = false; throw new Error('process lost after source creation'); }
    },
    async seedSource() { seeds++; },
  };
  const input = { config: f.config, identityCenter: f.context.generated.identityCenter };
  await expect(applyBootstrapTargets(deps, input)).rejects.toThrow(/process lost/);
  expect(seeds).toBe(0);
  await applyBootstrapTargets(deps, input);
  expect(seeds).toBe(1);
  expect(f.writes.filter((w) => w === 'deploy:OrganizationSourceStack')).toHaveLength(1);
  expect(f.writes.filter((w) => w === 'deploy:CDKToolkit')).toHaveLength(1);
});
