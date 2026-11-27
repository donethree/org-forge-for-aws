import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { CfnResource, Stack, type StackProps } from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import type { CfnTemplate } from '../inventory/types.js';
import { IMPORT_BUILD_ROLE, IMPORT_CONTROL_STACK, IMPORT_DEPLOYMENT_ROLE, type ImportBinding } from '../imports/contracts.js';
import { IMPORT_SETUP_ALIAS, IMPORT_SETUP_FUNCTION, importControlPolicy, type PolicyStatementSpec } from '../imports/control-policy.js';
import { renderImportedRoleTemplate } from '../imports/role-template.js';

export const importControlStackPolicy = { Statement: [{ Effect: 'Deny', Action: 'Update:*', Principal: '*', Resource: '*' }] };

const trust = (principal: Record<string, string>, condition?: object) => ({ Version: '2012-10-17', Statement: [{
  Effect: 'Allow', Action: 'sts:AssumeRole', Principal: principal, ...(condition ? { Condition: condition } : {}),
}] });
const rolePolicy = (name: string, specs: PolicyStatementSpec[]) => ({ PolicyName: name,
  PolicyDocument: { Version: '2012-10-17', Statement: specs.map(({ actions, resources, effect, conditions }) => ({
    Effect: effect ?? 'Allow', Action: actions, Resource: resources, ...(conditions ? { Condition: conditions } : {}),
  })) } });

/** The bootstrap SDK path can submit this native template without an assembly or service role. */
export function importControlTemplate(b: ImportBinding): CfnTemplate {
  const source = readFileSync(new URL('../imports/setup-handler.cjs', import.meta.url), 'utf8');
  const template = JSON.stringify(renderImportedRoleTemplate(b));
  const versionId = `SetupVersion${createHash('sha256').update(source).update(template).update(JSON.stringify(b)).digest('hex').slice(0, 12)}`;
  const { activation, deployment } = importControlPolicy(b);
  const logGroup = `/aws/lambda/${IMPORT_SETUP_FUNCTION}`;
  const logArn = `arn:aws:logs:${b.homeRegion}:${b.managementAccountId}:log-group:${logGroup}:log-stream:*`;
  return { Metadata: { OrgForgeImportControl: { version: 1, binding: b } }, Resources: {
    SetupLogs: { Type: 'AWS::Logs::LogGroup', Properties: { LogGroupName: logGroup, RetentionInDays: 30 } },
    SetupRole: { Type: 'AWS::IAM::Role', Properties: { RoleName: 'OrgForgeImportSetupRole', AssumeRolePolicyDocument: trust({ Service: 'lambda.amazonaws.com' }),
      Policies: [rolePolicy('ImportSetup', [...activation, { actions: ['logs:CreateLogStream', 'logs:PutLogEvents'], resources: [logArn] }])] } },
    DeploymentRole: { Type: 'AWS::IAM::Role', Properties: { RoleName: IMPORT_DEPLOYMENT_ROLE, AssumeRolePolicyDocument: trust({ AWS: `arn:aws:iam::${b.orgInfraAccountId}:root` },
      { ArnEquals: { 'aws:PrincipalArn': `arn:aws:iam::${b.orgInfraAccountId}:role/${IMPORT_BUILD_ROLE}` } }), Policies: [rolePolicy('ImportDeployment', deployment)] } },
    Setup: { Type: 'AWS::Lambda::Function', DependsOn: 'SetupLogs', Properties: { FunctionName: IMPORT_SETUP_FUNCTION,
      Runtime: 'nodejs22.x', Handler: 'index.handler', Timeout: 60, ReservedConcurrentExecutions: 1, Role: { 'Fn::GetAtt': ['SetupRole', 'Arn'] },
      Code: { ZipFile: source }, Environment: { Variables: { IMPORT_BINDING: JSON.stringify(b), IMPORT_ROLE_TEMPLATE: template } } } },
    [versionId]: { Type: 'AWS::Lambda::Version', Properties: { FunctionName: { Ref: 'Setup' } } },
    SetupAlias: { Type: 'AWS::Lambda::Alias', Properties: { Name: IMPORT_SETUP_ALIAS, FunctionName: { Ref: 'Setup' },
      FunctionVersion: { 'Fn::GetAtt': [versionId, 'Version'] } } },
  } };
}

export class OrgForgeImportControlStack extends Stack {
  constructor(scope: Construct, id: string, binding: ImportBinding, props?: StackProps) {
    super(scope, id, { ...props, stackName: IMPORT_CONTROL_STACK, terminationProtection: true,
      env: { account: binding.managementAccountId, region: binding.homeRegion } });
    const template = importControlTemplate(binding);
    this.templateOptions.metadata = template.Metadata;
    for (const [logicalId, r] of Object.entries(template.Resources)) {
      const resource = new CfnResource(this, logicalId, { type: r.Type, properties: r.Properties });
      resource.overrideLogicalId(logicalId);
      if (r.DependsOn) resource.addOverride('DependsOn', r.DependsOn);
    }
  }
}
