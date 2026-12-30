import { Duration } from 'aws-cdk-lib';
import {
  AuthorizationType,
  EndpointType,
  IdentitySource,
  LambdaIntegration,
  MethodLoggingLevel,
  RequestAuthorizer,
} from 'aws-cdk-lib/aws-apigateway';
import {
  type Code,
  Function,
  type IFunction,
  Runtime,
} from 'aws-cdk-lib/aws-lambda';
import type { Construct } from 'constructs';
import { RestApi } from '../../core/api/rest-api.js';
import type { RestApiIntegration } from '../../core/api/utils.js';

// Explicit ingress contract. The generated OpenAPI metadata is still built, but
// neither a stale generated file nor another FastAPI route can expose a method.
const operations = {
  portalClosed: { method: 'GET', path: '/' },
  authClosed: { method: 'GET', path: '/auth' },
  loginClosed: { method: 'GET', path: '/auth/login' },
  acsClosed: { method: 'POST', path: '/auth/saml/acs' },
  logout: { method: 'POST', path: '/auth/logout' },
  apiClosed: { method: 'GET', path: '/api' },
  accounts: { method: 'GET', path: '/api/accounts' },
  cost: { method: 'GET', path: '/api/cost' },
  pipelines: { method: 'GET', path: '/api/pipelines' },
  projects: { method: 'GET', path: '/api/projects' },
} as const;
type Operation = keyof typeof operations;

export const PORTAL_API_STAGE = 'prod';

export interface PortalAuthorizerHandles {
  origin: IFunction;
  session: IFunction;
}

export interface PortalFunctionInputs {
  code: Code;
  environment: Record<string, string>;
}

/** Portal specialization of the generated REST Lambda API (private server runtime configuration only). */
export class PortalApi extends RestApi<
  Operation,
  Record<Operation, RestApiIntegration>
> {
  readonly runtime: Function;

  constructor(
    scope: Construct,
    id: string,
    props: PortalFunctionInputs & {
      authorizers: PortalAuthorizerHandles;
      authHandler: IFunction;
      originHeader: string;
    },
  ) {
    const { code, environment, authorizers, authHandler, originHeader } = props;
    const router = new Function(scope, 'PortalApiRouterHandler', {
      code,
      runtime: Runtime.PYTHON_3_14,
      handler: 'portal_api.main.lambda_handler',
      timeout: Duration.seconds(29),
      environment,
    });
    const authorizerOptions = {
      identitySources: [IdentitySource.header(originHeader)],
      resultsCacheTtl: Duration.seconds(0),
    };
    const originGate = new RequestAuthorizer(scope, 'PortalOriginAuthorizer', {
      ...authorizerOptions,
      handler: authorizers.origin,
    });
    const sessionGate = new RequestAuthorizer(
      scope,
      'PortalSessionAuthorizer',
      {
        ...authorizerOptions,
        handler: authorizers.session,
      },
    );
    const entry = (handler: IFunction, authorizer: RequestAuthorizer) => ({
      integration: new LambdaIntegration(handler, { allowTestInvoke: false }),
      options: { authorizationType: AuthorizationType.CUSTOM, authorizer },
    });
    const auth = entry(authHandler, originGate);
    const protectedRoute = entry(router, sessionGate);
    super(scope, id, {
      apiName: 'PortalApi',
      operations,
      integrations: {
        authClosed: auth,
        loginClosed: auth,
        acsClosed: auth,
        logout: auth,
        portalClosed: protectedRoute,
        apiClosed: protectedRoute,
        accounts: protectedRoute,
        cost: protectedRoute,
        pipelines: protectedRoute,
        projects: protectedRoute,
      },
      enableWaf: false,
      enableAccessLogging: false,
      cloudWatchRole: false,
      endpointConfiguration: { types: [EndpointType.REGIONAL] },
      deployOptions: {
        stageName: PORTAL_API_STAGE,
        cacheClusterEnabled: false,
        loggingLevel: MethodLoggingLevel.OFF,
        dataTraceEnabled: false,
        tracingEnabled: false,
      },
    });
    this.runtime = router;
  }
}
