import { STSClient } from '@aws-sdk/client-sts';
import { CodePipelineClient, ListPipelineExecutionsCommand, GetPipelineExecutionCommand, ListActionExecutionsCommand, GetPipelineCommand } from '@aws-sdk/client-codepipeline';
import { CodeBuildClient, BatchGetProjectsCommand, BatchGetBuildsCommand, BatchGetBuildBatchesCommand } from '@aws-sdk/client-codebuild';
import { CloudWatchLogsClient, GetLogEventsCommand } from '@aws-sdk/client-cloudwatch-logs';
import { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { SSOAdminClient, GetInlinePolicyForPermissionSetCommand } from '@aws-sdk/client-sso-admin';
import type { HelperConfig as OrganizationConfig } from './organization-model.js';
import { namedCredentials, nativeClients, readLocalInventory, verifyCaller } from './native-discovery.js';
import { parseAwsConfig } from './aws-config.js';
import { readConfigFile, type AwsFiles } from './config-files.js';
import type { PipelineInspectionDeps, PipelineLocation } from './pipeline-inspection.js';
import { createStackReader as createInventoryReader } from './stack-reader.js';
import { isInspectableStackStatus } from './organization-model.js';
import { discoverHelperPipeline, diagnosticsPermissionSetArn } from './pipeline-discovery.js';
import { grantedLogGroups } from './pipeline-log-scope.js';

export function pipelineRuntime(config: OrganizationConfig, files: Required<AwsFiles>): PipelineInspectionDeps {
  const MGMT_OWNERSHIP_STACK = 'OrgForgeAccessOwnershipStack';
  function debugCredentials(profile: string, accountId?: string) {
    const doc = parseAwsConfig(readConfigFile(files.configFile)); const selected = doc.section(`profile ${profile}`);
    if (!selected?.sso_session || selected.sso_role_name !== 'OrgForgeDiagnostics' ||
        selected.sso_session === doc.section('profile management')?.sso_session ||
        accountId && selected.sso_account_id !== accountId) throw new Error(`profile ${profile} must be direct diagnostics SSO for its actual account; run pnpm profiles setup --org`);
    return { credentials: namedCredentials(profile, files), accountId: selected.sso_account_id,
      ssoRegion: doc.section(`sso-session ${selected.sso_session}`)?.sso_region };
  }
  const options = (location: PipelineLocation) => ({ credentials: debugCredentials(location.profile, location.accountId).credentials, region: location.region });
  return { config,
    logs: {
      async scope(location) {
        const selected = debugCredentials('management-debug');
        const managementId = location.installationId.split(':')[1];
        await verifyCaller(new STSClient({ credentials: selected.credentials, region: config.homeRegion }), { accountId: managementId, role: 'sso:OrgForgeDiagnostics' });
        const owner = await createInventoryReader(new CloudFormationClient({ credentials: selected.credentials, region: config.homeRegion })).readStack(MGMT_OWNERSHIP_STACK);
        if (!owner || !owner.stackId.startsWith(`arn:aws:cloudformation:${config.homeRegion}:${managementId}:stack/${MGMT_OWNERSHIP_STACK}/`) ||
            owner.tags['org-forge:installation'] !== location.installationId || !isInspectableStackStatus(owner.status)) throw new Error('native diagnostics permission-set ownership is unproven');
        const arn = diagnosticsPermissionSetArn(owner);
        if (!arn || !selected.ssoRegion) throw new Error('installed diagnostics permission-set identity/SSO region is missing');
        const inline = await new SSOAdminClient({ credentials: selected.credentials, region: selected.ssoRegion }).send(new GetInlinePolicyForPermissionSetCommand({
          InstanceArn: `arn:aws:sso:::instance/${arn.split('/')[1]}`, PermissionSetArn: arn }));
        const granted = new Set(grantedLogGroups(JSON.parse(inline.InlinePolicy ?? '{}'), location));
        const client = options(location); const reader = createInventoryReader(new CloudFormationClient(client));
        const proven = await discoverHelperPipeline(location, {
          readStack: reader.readStack,
          async getPipeline(name) { return (await new CodePipelineClient(client).send(new GetPipelineCommand({ name }))).pipeline; },
          async getProjects(names) { return (await new CodeBuildClient(client).send(new BatchGetProjectsCommand({ names }))).projects ?? []; },
        });
        return { ...proven, logGroupNames: proven.logGroupNames.filter((name) => granted.has(name)) };
      },
      async builds(location, ids) { return (await new CodeBuildClient(options(location)).send(new BatchGetBuildsCommand({ ids }))).builds ?? []; },
      async batches(location, ids) { return (await new CodeBuildClient(options(location)).send(new BatchGetBuildBatchesCommand({ ids }))).buildBatches ?? []; },
      async events(location, logGroupName, logStreamName, nextToken, limit) {
        return new CloudWatchLogsClient(options(location)).send(new GetLogEventsCommand({ logGroupName, logStreamName, nextToken, limit, startFromHead: true }));
      },
    },
    async inventory() {
      const selected = debugCredentials('management-debug');
      await verifyCaller(new STSClient({ credentials: selected.credentials, region: config.homeRegion }), { accountId: selected.accountId, role: 'sso:OrgForgeDiagnostics' });
      return readLocalInventory(config, nativeClients(selected.credentials, config.homeRegion), 'inspect');
    },
    async verify(location) { await verifyCaller(new STSClient(options(location)), { accountId: location.accountId, role: 'sso:OrgForgeDiagnostics' }); },
    async listExecutions(location, nextToken) { return new CodePipelineClient(options(location)).send(new ListPipelineExecutionsCommand({ pipelineName: location.name, maxResults: 100, nextToken })); },
    async getExecution(location, id) { return (await new CodePipelineClient(options(location)).send(new GetPipelineExecutionCommand({ pipelineName: location.name, pipelineExecutionId: id }))).pipelineExecution; },
    async listActions(location, id, nextToken) { return new CodePipelineClient(options(location)).send(new ListActionExecutionsCommand({ pipelineName: location.name, filter: { pipelineExecutionId: id }, maxResults: 100, nextToken })); },
  };
}
