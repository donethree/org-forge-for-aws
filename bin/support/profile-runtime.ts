import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { STSClient } from '@aws-sdk/client-sts';
import { IAMClient, GetRoleCommand } from '@aws-sdk/client-iam';
import { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { DescribeAccountCommand, ListOrganizationalUnitsForParentCommand, ListParentsCommand, OrganizationsClient } from '@aws-sdk/client-organizations';
import { fromTemporaryCredentials } from '@aws-sdk/credential-providers';
import type { HelperConfig as OrganizationConfig } from './organization-model.js';
import { createStackReader as createInventoryReader } from './stack-reader.js';
import { namedCredentials, nativeClients, readLocalInventory, verifyCaller, safeCredentialProvider, type AwsCredentialIdentityProvider } from './native-discovery.js';
import type { AwsFiles } from './config-files.js';
import type { ProfileSetupDeps } from './profile-setup.js';
import { memberEntryRoleName } from '../../lib/imports/contracts.js';
import { listImportRootOus } from '../../lib/imports/shared-placement.js';
import { readReadyImport } from './import-profile-discovery.js';

export function profileRuntime(config: OrganizationConfig, files: Required<AwsFiles>): ProfileSetupDeps {
  const providers = new Map<string, AwsCredentialIdentityProvider>();
  const member = (accountId: string, kind: 'foundation' | 'imported' = 'foundation') => {
    if (!/^\d{12}$/.test(accountId)) throw new Error('invalid native account ID');
    const role = memberEntryRoleName(kind);
    const key = `${accountId}/${role}`;
    if (!providers.has(key)) {
      const provider = fromTemporaryCredentials({ masterCredentials: namedCredentials('management', files),
      // Organizations creates this documented role in new member accounts. This
      // is only a lookup candidate: STS and GetRole below prove the actual role.
        params: { RoleArn: `arn:aws:iam::${accountId}:role/${role}`, RoleSessionName: 'org-forge-profile-discovery', DurationSeconds: 3600 }, clientConfig: { region: config.homeRegion, maxAttempts: 1 } });
      providers.set(key, safeCredentialProvider(key, provider));
    }
    return providers.get(key)!;
  };
  return { config, files, write: (text) => console.log(text),
    async confirm(message) {
      if (!process.stdin.isTTY) throw new Error('interactive confirmation required; run setup in a terminal');
      const readline = createInterface({ input: process.stdin, output: process.stdout });
      try { return /^(y|yes)$/i.test((await readline.question(`${message} [y/N] `)).trim()); } finally { readline.close(); }
    },
    async sso(args, configFile) {
      // Never invoke a shell, export credentials or reuse ambient AWS_PROFILE.
      const env = { ...process.env, AWS_CONFIG_FILE: configFile, AWS_SHARED_CREDENTIALS_FILE: files.credentialsFile };
      for (const key of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_PROFILE', 'AWS_DEFAULT_PROFILE']) delete env[key as keyof typeof env];
      await new Promise<void>((done, reject) => {
        const child = spawn('aws', args, { env, stdio: 'inherit', shell: false });
        child.once('error', () => reject(new Error('AWS CLI v2 is required for interactive SSO login')));
        child.once('exit', (code) => code === 0 ? done() : reject(new Error('SSO configuration/login did not succeed; no bulk profile changes installed')));
      });
    },
    async verify(profile, selected, expected) { await verifyCaller(new STSClient({ credentials: namedCredentials(profile, selected), region: config.homeRegion }), expected); },
    async inventory(profile, selected) { return readLocalInventory(config, nativeClients(namedCredentials(profile, selected), config.homeRegion), 'setup'); },
    async readImport(key, inventory, profile, selected) {
      const credentials = namedCredentials(profile, selected);
      const orgs = new OrganizationsClient({ credentials, region: 'us-east-1' });
      const { readStack } = createInventoryReader(new CloudFormationClient({ credentials, region: config.homeRegion }));
      return readReadyImport({ key, inventory, config, clients: { readStack,
        async readAccount(AccountId) { return (await orgs.send(new DescribeAccountCommand({ AccountId }))).Account; },
        listChildOus: (ParentId) => listImportRootOus((NextToken) => orgs.send(new ListOrganizationalUnitsForParentCommand({ ParentId, NextToken }))),
        async readParent(ChildId) {
          const result = await orgs.send(new ListParentsCommand({ ChildId }));
          if (result.NextToken || result.Parents?.length !== 1 || !result.Parents[0].Id) throw new Error('cannot prove one live import parent');
          return result.Parents[0].Id;
        },
      } });
    },
    async readRole(accountId, name) {
      const kind = name === memberEntryRoleName('imported') ? 'imported' : 'foundation';
      const credentials = member(accountId, kind);
      await verifyCaller(new STSClient({ credentials, region: config.homeRegion }), { accountId, role: memberEntryRoleName(kind) });
      const role = (await new IAMClient({ credentials, region: config.homeRegion }).send(new GetRoleCommand({ RoleName: name }))).Role;
      if (!role?.Arn || !role.RoleName) throw new Error('actual IAM role was not returned');
      return { arn: role.Arn, name: role.RoleName, ...(kind === 'imported' ? { roleId: role.RoleId } : {}) };
    },
    async readStack(accountId, region, name) {
      const credentials = member(accountId);
      await verifyCaller(new STSClient({ credentials, region }), { accountId, role: 'OrganizationAccountAccessRole' });
      return createInventoryReader(new CloudFormationClient({ credentials, region })).readStack(name);
    },
  };
}
