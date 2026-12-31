import { createHash } from 'node:crypto';
import { lstatSync, readdirSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import {
  BootstraplessSynthesizer,
  CfnCondition,
  CfnOutput,
  CfnParameter,
  Duration,
  Fn,
  Stack,
} from 'aws-cdk-lib';
import {
  CfnPolicy,
  type IRole,
  PolicyStatement,
  Role,
  ServicePrincipal,
} from 'aws-cdk-lib/aws-iam';
import { CfnVersion, Code, Function, Runtime } from 'aws-cdk-lib/aws-lambda';
import { Bucket } from 'aws-cdk-lib/aws-s3';
import type { Construct } from 'constructs';
import {
  PORTAL_API_STAGE,
  PortalApi,
} from '../packages/common/constructs/src/app/apis/portal-api.js';
import { PortalWeb } from '../packages/common/constructs/src/app/static-websites/portal-web.js';
import { portalAuthResources } from './auth-resources.js';
import { portalHostname, requirePortalCoordinates } from './domain.js';
import { PORTAL_ORIGIN_HEADER, portalOriginParameter } from './origin-input.js';

export interface HostingInputs {
  /** Approved custom hostname. Active default-host templates bind PortalDefaultHost at deployment. */
  canonicalHost?: string;
  accessMode: 'closed' | 'active';
}

export interface PortalHostingStackInputs extends HostingInputs {
  account: string;
  homeRegion: string;
  /** Build the OAC-bound phase; deployment supplies the verified edge distribution ID. */
  bindDistribution?: boolean;
  /** Publish the payer reader version while the distribution-bound portal is still closed. */
  stagePayerReader?: boolean;
  /** Absolute paths to the approved, prebuilt Nx artifacts. Never module-relative. */
  staticAssetPath: string;
  lambdaAssetPath: string;
  /** Prebuilt Node auth bundle directory; its immutable object is separate from Python. */
  authAssetPath: string;
}

function verifyAssets(
  staticPath: string,
  lambdaPath: string,
  authPath: string,
) {
  if (
    !isAbsolute(staticPath) ||
    !isAbsolute(lambdaPath) ||
    !isAbsolute(authPath)
  )
    throw new Error('Expected absolute prebuilt portal asset paths');
  for (const path of [
    join(staticPath, 'index.html'),
    join(authPath, 'index.cjs'),
    ...[
      'main',
      'authorizer',
      'origin',
      'authorization',
      'inventory',
      'models',
      'cost',
      'cost_reader',
    ].map((module) => join(lambdaPath, 'portal_api', `${module}.py`)),
  ]) {
    if (!lstatSync(path).isFile())
      throw new Error('Missing required prebuilt portal asset file');
  }
  if (
    readdirSync(staticPath, { recursive: true, withFileTypes: true }).some(
      (file) =>
        file.isSymbolicLink() ||
        file.name.toLowerCase() === 'runtime-config.json',
    )
  ) {
    throw new Error(
      'Static portal assets cannot contain symlinks or public runtime config',
    );
  }
}

function portalReadBinding(stack: Stack) {
  const parameter = (
    id: string,
    description: string,
    allowedPattern: string,
    maxLength: number,
  ) =>
    new CfnParameter(stack, id, {
      type: 'String',
      description,
      allowedPattern,
      maxLength,
      minLength: 1,
    }).valueAsString;
  const bucket = parameter(
    'PortalBindingBucket',
    'Verified org-infra versioned bucket in the home Region.',
    '^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$',
    63,
  );
  const key = parameter(
    'PortalBindingKey',
    'Exact private object key for the approved inventory projection.',
    '^[A-Za-z0-9_./-]+$',
    1024,
  );
  const version = parameter(
    'PortalBindingObjectVersion',
    'Immutable non-null S3 version of the approved inventory projection.',
    '^(?!null$)[!-~]+$',
    1024,
  );
  const orgRole = parameter(
    'PortalOrganizationsReaderRoleArn',
    'Verified output of the owned management reader stack.',
    '^arn:aws:iam::[0-9]{12}:role/OrgForgePortalOrganizationsReader$',
    128,
  );
  const pipelineActions = [
    'codepipeline:ListPipelineExecutions',
    'codepipeline:GetPipelineState',
  ];
  const regionPattern = '[a-z]{2}(?:-[a-z0-9]+)+-[0-9]+';
  const pipelineName = '[A-Za-z0-9_.@-]{1,100}';
  const pipelineArn = (region: string) =>
    `arn:aws:codepipeline:${region}:${stack.account}:${pipelineName}`;
  const organizationPipeline = parameter(
    'PortalOrganizationPipelineArn',
    'Exact ARN of the verified installed organization pipeline.',
    `^${pipelineArn(stack.region)}$`,
    256,
  );
  const scopeList = (
    id: string,
    description: string,
    item: string,
    conditionId: string,
  ) => {
    const value = new CfnParameter(stack, id, {
      type: 'String',
      description,
      default: '',
      maxLength: 4096,
      allowedPattern: `^(?:${item}(?:,${item})*)?$`,
    }).valueAsString;
    return {
      resources: Fn.split(',', value),
      condition: new CfnCondition(stack, conditionId, {
        expression: Fn.conditionNot(Fn.conditionEquals(value, '')),
      }),
    };
  };
  const local = scopeList(
    'PortalLocalProjectPipelineArns',
    'Exact verified org-infra project pipeline ARNs, comma-separated.',
    pipelineArn(regionPattern),
    'HasLocalProjectPipelines',
  );
  const cross = scopeList(
    'PortalRegisteredPipelineReaderRoleArns',
    'Exact explicitly registered cross-account roles, comma-separated.',
    'arn:aws:iam::[0-9]{12}:role/(?!OrgForgePortalBillingMetricsReader(?:,|$))(?:[A-Za-z0-9_+=.@-]+/)*[A-Za-z0-9_+=.@-]{1,64}',
    'HasRegisteredPipelineReaders',
  );

  return {
    environment: {
      PORTAL_BINDING_BUCKET: bucket,
      PORTAL_BINDING_KEY: key,
      PORTAL_BINDING_VERSION: version,
      PORTAL_ORGANIZATIONS_READER_ROLE_ARN: orgRole,
      PORTAL_HOME_REGION: stack.region,
      PORTAL_ORG_INFRA_ACCOUNT: stack.account,
    },
    grant(runtime: IRole) {
      const policy = (
        id: string,
        statements: object[],
        condition?: CfnCondition,
      ) => {
        const resource = new CfnPolicy(stack, id, {
          policyName: id,
          roles: [runtime.roleName],
          policyDocument: { Version: '2012-10-17', Statement: statements },
        });
        resource.cfnOptions.condition = condition;
      };
      const allow = (
        Action: string | string[],
        Resource: string | string[],
      ) => ({ Effect: 'Allow', Action, Resource });
      policy('PortalVerifiedInventoryRead', [
        {
          ...allow('s3:GetObjectVersion', `arn:aws:s3:::${bucket}/${key}`),
          Condition: { StringEquals: { 's3:VersionId': version } },
        },
        allow('sts:AssumeRole', orgRole),
        allow(pipelineActions, organizationPipeline),
      ]);
      policy(
        'PortalVerifiedLocalPipelineRead',
        [allow(pipelineActions, local.resources)],
        local.condition,
      );
      policy(
        'PortalRegisteredPipelineRoleAssumption',
        [allow('sts:AssumeRole', cross.resources)],
        cross.condition,
      );
    },
  };
}

function payerReader(stack: Stack, code: Code, publish: boolean) {
  const role = new Role(stack, 'PortalPayerReaderExecutionRole', {
    assumedBy: new ServicePrincipal('lambda.amazonaws.com'),
  });
  new CfnOutput(stack, 'PortalPayerReaderExecutionRoleArn', {
    value: role.roleArn,
  });
  const payerRole = publish
    ? new CfnParameter(stack, 'PortalBillingMetricsReaderRoleArn', {
        type: 'String',
        description:
          'Exact verified billing metrics role output from OrgForgePortalManagementRead.',
        allowedPattern:
          '^arn:aws:iam::[0-9]{12}:role/OrgForgePortalBillingMetricsReader$',
      }).valueAsString
    : undefined;
  const readerConfig = {
    functionName: 'OrgForgePortalPayerReader',
    runtime: Runtime.PYTHON_3_14,
    handler: 'portal_api.cost_reader.lambda_handler',
    timeout: Duration.seconds(12),
    ...(payerRole
      ? { environment: { PORTAL_BILLING_METRICS_ROLE_ARN: payerRole } }
      : {}),
  };
  const reader = new Function(stack, 'PortalPayerReader', {
    ...readerConfig,
    code,
    role, // No default logging policy: never persist the reader's input or output.
  });
  if (!payerRole) return undefined;
  const hash = new CfnParameter(stack, 'PortalPythonZipCodeSha256', {
    type: 'String',
    description:
      'Base64 SHA-256 of the exact uploaded Python ZIP bytes, not its S3 ETag or directory hash.',
    allowedPattern: '^[A-Za-z0-9+/]{43}=$',
  });
  // Resolve tokens to stable template references before hashing the shared config.
  const configHash = createHash('sha256')
    .update(
      JSON.stringify(
        stack.resolve({
          ...readerConfig,
          runtime: readerConfig.runtime.name,
          timeout: readerConfig.timeout.toSeconds(),
        }),
      ),
    )
    .digest('hex');
  // Description forces replacement for config changes; keep both resolved role
  // ARNs in it because the hash can only see their template references.
  const version = new CfnVersion(stack, 'PortalPayerReaderVersion', {
    functionName: reader.functionName,
    codeSha256: hash.valueAsString,
    description: `${configHash}:${role.roleArn}:${payerRole}`,
  });
  version.node.addDependency(reader);
  new CfnPolicy(stack, 'PortalPayerRoleAssumption', {
    policyName: 'PortalPayerRoleAssumption',
    roles: [role.roleName],
    policyDocument: {
      Version: '2012-10-17',
      Statement: [
        { Effect: 'Allow', Action: 'sts:AssumeRole', Resource: payerRole },
      ],
    },
  });
  new CfnOutput(stack, 'PortalPayerReaderVersionArn', { value: version.ref });
  return version.ref;
}

export class PortalHostingStack extends Stack {
  constructor(scope: Construct, id: string, inputs: PortalHostingStackInputs) {
    const {
      account,
      homeRegion,
      accessMode,
      bindDistribution,
      stagePayerReader,
      staticAssetPath,
      lambdaAssetPath,
      authAssetPath,
    } = inputs;
    requirePortalCoordinates(account, homeRegion);
    super(scope, id, {
      stackName: 'OrgForgePortal',
      env: { account, region: homeRegion },
      synthesizer: new BootstraplessSynthesizer(),
    });
    if (accessMode === 'active' && !bindDistribution)
      throw new Error('Activation requires the distribution-bound phase');
    if (accessMode !== 'active' && accessMode !== 'closed')
      throw new Error('Unknown portal access mode');
    if (stagePayerReader && (accessMode !== 'closed' || !bindDistribution))
      throw new Error(
        'Payer staging requires the distribution-bound closed phase',
      );
    const canonicalHost =
      inputs.canonicalHost !== undefined
        ? portalHostname(inputs.canonicalHost)
        : accessMode === 'active'
          ? new CfnParameter(this, 'PortalDefaultHost', {
              type: 'String',
              allowedPattern: '^d[a-z0-9]{1,62}\\.cloudfront\\.net$',
              description:
                'Verified assigned domain of the owned PortalDistribution (not a custom alias).',
            }).valueAsString
          : undefined;
    verifyAssets(staticAssetPath, lambdaAssetPath, authAssetPath);
    const originValue = portalOriginParameter(this);

    const website = new PortalWeb(this, 'PortalWeb');
    if (bindDistribution) {
      const id = new CfnParameter(this, 'PortalDistributionId', {
        type: 'String',
        allowedPattern: '^E[A-Z0-9]{1,31}$',
        description:
          'Verified distribution ID owned by OrgForgePortalEdge in this account.',
      }).valueAsString;
      const distributionArn = `arn:aws:cloudfront::${account}:distribution/${id}`;
      website.bucket.addToResourcePolicy(
        new PolicyStatement({
          principals: [new ServicePrincipal('cloudfront.amazonaws.com')],
          actions: ['s3:GetObject'],
          resources: [website.bucket.arnForObjects('*')],
          conditions: { StringEquals: { 'AWS:SourceArn': distributionArn } },
        }),
      );
    }

    // T6 supplies the immutable object for the verified bundle. It uploads the
    // assets out of band; this stack neither publishes them nor bootstraps CDK.
    const assetBucket = new CfnParameter(this, 'LambdaAssetBucket', {
      type: 'String',
    });
    const assetKey = new CfnParameter(this, 'LambdaAssetKey', {
      type: 'String',
    });
    const assetVersion = new CfnParameter(this, 'LambdaAssetObjectVersion', {
      type: 'String',
    });
    const config = {
      code: Code.fromBucket(
        Bucket.fromBucketName(
          this,
          'LambdaAssetSource',
          assetBucket.valueAsString,
        ),
        assetKey.valueAsString,
        assetVersion.valueAsString,
      ),
      environment: {
        PORTAL_ORIGIN_VALUE: originValue,
        PORTAL_ACCESS_MODE: accessMode,
        ...(canonicalHost ? { PORTAL_CANONICAL_HOST: canonicalHost } : {}),
      },
    };
    const { authorizers, authHandler, identityStoreId } = portalAuthResources(
      this,
      config,
      accessMode === 'active',
    );
    const binding =
      accessMode === 'active' ? portalReadBinding(this) : undefined;
    const payerVersionArn = payerReader(
      this,
      config.code,
      accessMode === 'active' || stagePayerReader === true,
    );
    const runtimePayerVersionArn =
      accessMode === 'active' ? payerVersionArn : undefined;
    const gateway = new PortalApi(this, 'PortalApi', {
      ...config,
      environment: {
        ...config.environment,
        ...(identityStoreId
          ? { PORTAL_IDENTITY_STORE_ID: identityStoreId }
          : {}),
        ...binding?.environment,
        ...(runtimePayerVersionArn
          ? { PORTAL_PAYER_READER_VERSION_ARN: runtimePayerVersionArn }
          : {}),
      },
      authorizers,
      authHandler,
      originHeader: PORTAL_ORIGIN_HEADER,
    });
    const runtimeRole = gateway.runtime.role;
    if (!runtimeRole) throw new Error('Portal runtime role not configured');
    binding?.grant(runtimeRole);
    if (runtimePayerVersionArn) {
      new CfnPolicy(this, 'PortalInvokePayerReader', {
        policyName: 'PortalInvokePayerReader',
        roles: [runtimeRole.roleName],
        policyDocument: {
          Version: '2012-10-17',
          Statement: [
            {
              Effect: 'Allow',
              Action: 'lambda:InvokeFunction',
              Resource: runtimePayerVersionArn,
            },
          ],
        },
      });
    }
    new CfnOutput(this, 'PortalRuntimeRoleArn', { value: runtimeRole.roleArn });

    new CfnOutput(this, 'BucketName', { value: website.bucket.bucketName });
    new CfnOutput(this, 'BucketRegionalDomain', {
      value: website.bucket.bucketRegionalDomainName,
    });
    new CfnOutput(this, 'ApiOriginDomain', {
      value: `${gateway.api.restApiId}.execute-api.${this.region}.${this.urlSuffix}`,
    });
    new CfnOutput(this, 'ApiOriginPath', { value: `/${PORTAL_API_STAGE}` });
    new CfnOutput(this, 'RestApiId', { value: gateway.api.restApiId });
  }
}
