export interface RootProtectionDeps {
  read(): Promise<{ stackName: string; status: string; enabled: boolean }>;
  enable(): Promise<void>;
}

/** Assembly terminationProtection is not applied by native change sets. Verify the service flag. */
export async function ensureRootProtection(deps: RootProtectionDeps, expectedName: 'OrgForgeBootstrapStack'): Promise<void> {
  const read = async () => {
    const state = await deps.read();
    if (state.stackName !== expectedName || !['CREATE_COMPLETE', 'UPDATE_COMPLETE', 'IMPORT_COMPLETE'].includes(state.status) ||
        typeof state.enabled !== 'boolean') throw new Error('cannot verify root termination protection: inspect native stack identity/status/protection before retrying');
    return state;
  };
  if ((await read()).enabled) return;
  await deps.enable();
  if (!(await read()).enabled) throw new Error('root termination protection was not enabled: repair protection before continuing bootstrap');
}
