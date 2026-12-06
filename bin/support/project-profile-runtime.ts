import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { TOKEN_PROFILE, type DirectProjectProfileDeps } from './project-profile-setup.js';
import type { AwsFiles } from './config-files.js';

export function projectProfileRuntime(files: Required<AwsFiles>): DirectProjectProfileDeps {
  return { files, write: (message) => console.log(message),
    async confirm(message) {
      if (!process.stdin.isTTY) throw new Error('interactive confirmation required; run project profile setup in a terminal');
      const readline = createInterface({ input: process.stdin, output: process.stdout });
      try { return /^(y|yes)$/i.test((await readline.question(`${message} [y/N] `)).trim()); } finally { readline.close(); }
    },
    async login(args, candidate) {
      const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('AWS_')));
      await new Promise<void>((done, reject) => {
        const child = spawn('aws', args, { env: { ...env, AWS_CONFIG_FILE: candidate, AWS_SHARED_CREDENTIALS_FILE: `${candidate}.unused-credentials`,
          AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: 'true' }, stdio: 'inherit', shell: false });
        child.once('error', () => reject(new Error('AWS CLI v2 is required for interactive project SSO login')));
        child.once('exit', (code) => code === 0 ? done() : reject(new Error('project SSO login failed')));
      });
    },
    async portal(candidate, region) {
      // Public SDK packages, loaded only when this route actually needs a portal.
      const [{ fromSso }, { SSO }] = await Promise.all([import('@aws-sdk/token-providers'), import('@aws-sdk/client-sso')]);
      const endpointOptions = { ignoreConfiguredEndpointUrls: true };
      const { token: accessToken } = await fromSso({ profile: TOKEN_PROFILE, configFilepath: candidate, filepath: `${candidate}.unused-credentials`,
        ignoreCache: true, clientConfig: endpointOptions })();
      if (!accessToken) throw new Error('the SDK did not return a token for the project session');
      const sso = new SSO({ region, ...endpointOptions });
      return {
        async accounts(nextToken) {
          const response = await sso.listAccounts({ accessToken, nextToken });
          if (!Array.isArray(response.accountList)) throw new Error('incomplete SSO portal account page');
          return { items: response.accountList.map((account) => account.accountId ?? ''), next: response.nextToken };
        },
        async roles(accountId, nextToken) {
          const response = await sso.listAccountRoles({ accessToken, accountId, nextToken });
          if (!Array.isArray(response.roleList)) throw new Error('incomplete SSO portal role page');
          return { items: response.roleList.map((role) => {
            if (role.accountId !== accountId) throw new Error('SSO portal returned a role for a different account');
            return role.roleName ?? '';
          }), next: response.nextToken };
        },
        async caller(profile) {
          const response = await sso.getRoleCredentials({ accessToken, accountId: profile.accountId, roleName: profile.role });
          const { accessKeyId, secretAccessKey, sessionToken } = response.roleCredentials ?? {};
          if (!accessKeyId || !secretAccessKey || !sessionToken) throw new Error('SSO role session was not returned');
          const sts = new STSClient({ region: profile.region, credentials: { accessKeyId, secretAccessKey, sessionToken }, ...endpointOptions });
          try { return await sts.send(new GetCallerIdentityCommand({}), { abortSignal: AbortSignal.timeout(30_000) }); } finally { sts.destroy(); }
        },
      };
    },
  };
}
