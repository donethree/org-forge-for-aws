import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { CloudFormationClient, DescribeOrganizationsAccessCommand, DescribeStackSetCommand } from '@aws-sdk/client-cloudformation';
import { OrganizationsClient } from '@aws-sdk/client-organizations';
import { SSOAdminClient } from '@aws-sdk/client-sso-admin';
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { createCredentialProvider, type AwsCredentialIdentityProvider, type CredentialChain } from '../lib/bootstrap/credentials.js';
import { validateOrganizationConfig } from '../lib/config/schema.js';
import { loadOrganizationConfig } from '../lib/config/load-organization-config.js';
import { parsePipelineBinding } from '../lib/infrastructure/pipeline-binding.js';
import { loadLiveInventory } from '../lib/inventory/live-reader.js';
import { ROOT_INVENTORY_STACK } from '../lib/inventory/types.js';
import { createImportAwsAdapter } from '../lib/imports/aws-adapter.js';
import { IMPORT_BUILD_ROLE, IMPORT_DEPLOYMENT_ROLE, IMPORT_STACK_SET, type ImportBinding } from '../lib/imports/contracts.js';
import { IMPORT_SETUP_ALIAS, IMPORT_SETUP_FUNCTION } from '../lib/imports/control-policy.js';
import { IMPORT_BUILD_PROJECT, runImportAction, toImportBinding } from '../lib/imports/pipeline-gate.js';
import { renderImportedRoleTemplate } from '../lib/imports/role-template.js';
import { verifyImportStackSet } from '../lib/imports/setup-handler.cjs';

const exec = promisify(execFile);

async function invokeSetup(binding: ImportBinding, candidateAccountId: string, credentials: AwsCredentialIdentityProvider): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'org-forge-import-'));
  try {
    const response = join(dir, 'response.json');
    const session = await credentials();
    const result = await exec('aws', ['--region', binding.homeRegion, '--no-cli-pager', '--output', 'json', 'lambda', 'invoke',
      '--function-name', `arn:aws:lambda:${binding.homeRegion}:${binding.managementAccountId}:function:${IMPORT_SETUP_FUNCTION}:${IMPORT_SETUP_ALIAS}`,
      '--cli-binary-format', 'raw-in-base64-out', '--payload', JSON.stringify({ candidateAccountId }), response], { timeout: 90_000,
      env: { PATH: process.env.PATH, AWS_ACCESS_KEY_ID: session.accessKeyId, AWS_SECRET_ACCESS_KEY: session.secretAccessKey,
        AWS_SESSION_TOKEN: session.sessionToken, AWS_CONFIG_FILE: join(dir, 'unused'), AWS_SHARED_CREDENTIALS_FILE: join(dir, 'unused'), AWS_EC2_METADATA_DISABLED: 'true' } });
    const meta = JSON.parse(result.stdout);
    const body = JSON.parse(await readFile(response, 'utf8'));
    if (meta.StatusCode !== 200 || meta.FunctionError || !['ready', 'waiting'].includes(body.status)) throw new Error('unexpected setup result');
  } catch { throw new Error('management import setup invocation failed; inspect its owned Lambda and CloudFormation events'); }
  finally { await rm(dir, { recursive: true, force: true }); }
}

async function main() {
  const raw = await loadOrganizationConfig();
  const config = validateOrganizationConfig(raw);
  if (!config.importedAccounts?.length) return;
  const pipeline = parsePipelineBinding(process.env.ORG_FORGE_PIPELINE_BINDING);
  const binding = toImportBinding(pipeline);
  const { homeRegion: region, managementAccountId, orgInfraAccountId } = binding;
  const revision = process.env.ORG_FORGE_IMPORT_REVISION ?? '';
  if (region !== config.homeRegion || config.organizationName !== process.env.ORG_FORGE_ORGANIZATION_NAME || !/^[a-f0-9]{40}$/.test(revision) ||
      revision !== process.env.CODEBUILD_RESOLVED_SOURCE_VERSION ||
      !process.env.CODEBUILD_BUILD_ARN?.startsWith(`arn:aws:codebuild:${region}:${orgInfraAccountId}:build/${IMPORT_BUILD_PROJECT}:`)) {
    throw new Error('imports must run in the bound organization pipeline build with its pinned source revision');
  }
  const result = await runImportAction({ async open(mode) {
    const base: CredentialChain = { base: { kind: 'container' }, roles: [] };
    const orgInfraCredentials = createCredentialProvider(base);
    const caller = await new STSClient({ region, credentials: orgInfraCredentials }).send(new GetCallerIdentityCommand({}));
    if (caller.Account !== orgInfraAccountId || !caller.Arn?.startsWith(`arn:aws:sts::${orgInfraAccountId}:assumed-role/${IMPORT_BUILD_ROLE}/`)) throw new Error('unexpected import build caller');
    const management: CredentialChain = { ...base, roles: [{ roleArn: `arn:aws:iam::${managementAccountId}:role/${IMPORT_DEPLOYMENT_ROLE}`,
      region, sessionName: 'org-forge-import-deployment' }] };
    let managementSession = createCredentialProvider(management, { maxAttempts: 3 });
    const credentials = () => managementSession();
    const cfn = new CloudFormationClient({ credentials, region });
    const orgs = new OrganizationsClient({ credentials, region: 'us-east-1' });
    const sts = new STSClient({ credentials, region });
    const sso = new SSOAdminClient({ credentials, region });
    const inventory = await loadLiveInventory({ cfn, orgs, sts, organizationName: config.organizationName, homeRegion: region, mode: 'steady' });
    const rootId = inventory?.stacks[ROOT_INVENTORY_STACK]?.outputs.RootId;
    if (!inventory || !rootId) throw new Error('core inventory is not ready for import');
    const members = new Map<string, ReturnType<Parameters<typeof createImportAwsAdapter>[0]['member']>>();
    return createImportAwsAdapter({ binding, cfn, orgs, sso, rootId, inventory,
      orgInfraCfn: new CloudFormationClient({ credentials: orgInfraCredentials, region }),
      member(roleArn) {
        if (!members.has(roleArn)) {
          const credentials = createCredentialProvider({ ...management, roles: [...management.roles, { roleArn, region, sessionName: 'org-forge-import-member' }] });
          members.set(roleArn, { cfn: new CloudFormationClient({ credentials, region }), credentials });
        }
        return members.get(roleArn)!;
      },
      async setup(candidate) {
        const template = renderImportedRoleTemplate(binding);
        for (let i = 0; i < (mode === 'automatic' ? 10 : 1); i++) {
          if (mode === 'automatic') {
            await invokeSetup(binding, candidate.declaration.accountId, credentials);
            // Re-assume after the setup handler binds the role's Identity Center principal tags.
            managementSession = createCredentialProvider(management, { maxAttempts: 3 });
          }
          if ((await cfn.send(new DescribeOrganizationsAccessCommand({ CallAs: 'SELF' }))).Status === 'ENABLED') {
            try {
              const set = await cfn.send(new DescribeStackSetCommand({ StackSetName: IMPORT_STACK_SET, CallAs: 'SELF' }));
              return verifyImportStackSet(set.StackSet, binding, template);
            } catch (error) {
              if (!(error instanceof Error) || error.name !== 'StackSetNotFoundException' || mode === 'manual') throw error;
            }
          }
          if (mode === 'automatic') await delay(6_000);
        }
        throw new Error('trusted access or the fixed import StackSet is not ready');
      },
    });
  } }, config, pipeline);
  console.log(JSON.stringify({ revision, ...result }));
  if (result.failed.length) process.exitCode = 1;
}

main().catch(() => {
  console.error('ImportAccounts could not initialize. Verify its source binding and scoped management import prerequisites. For a legacy bootstrap, install the reviewed management upgrade before retrying.');
  process.exitCode = 1;
});
