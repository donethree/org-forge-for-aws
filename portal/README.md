# Org Forge portal workspace

This is a standalone Nx workspace. Installing dependencies for the Org Forge
foundation does not install portal packages.

- `packages/portal-web`: React/Vite scaffold displaying an unavailable notice.
- `packages/portal-api`: FastAPI behind a REST API Gateway Lambda integration
  with a shared router. The custom TOKEN authorizer explicitly denies requests;
  the FastAPI app also exposes no data or docs. There is no Cognito configuration.
- `packages/common/constructs`: generated CDK building blocks for the website
  and API. They neither publish `/runtime-config.json` nor register API URLs
  for browser discovery. No stack instantiates them yet. Do not synthesize or
  deploy this scaffold.

## Local build and tests

Use Node 22 (22.18.0 verified), pnpm 11.10.0, uv 0.11.28, and Python 3.14
(3.14.4 verified). The workspace uses Nx 24.1.1, `@aws/nx-plugin` 1.22.0,
and the plugin's Python integration `@nxlv/python` 23.6.0. `pnpm-lock.yaml`
and `uv.lock` pin resolved dependencies. Python packages build with the backend
bundled in uv 0.11.28; no separate build dependencies are resolved.

Run from the repository root in an environment without AWS credentials:

```sh
pnpm --dir portal install --frozen-lockfile
uv sync --project portal --locked
pnpm --dir portal test
UV_LOCKED=true pnpm --dir portal build
```

The tests run Vitest and pytest. The build bundles the static site, builds a
Python wheel and Linux x86-64 Lambda bundle, and regenerates the API's OpenAPI
JSON and TypeScript metadata before compiling the CDK library. Build products
and generated API metadata are not checked in. The first install/build may
download locked npm packages and hash-verified Python wheels from the public
registries, including Linux x86-64 wheels that `uv sync` may not fetch for your
local platform. Set `UV_OFFLINE=true` only with those Python artifacts cached.
No AWS services are used.

## Scaffold provenance

The base workspace and projects were generated with the official
[@aws/nx-plugin v1.22.0](https://github.com/awslabs/nx-plugin-for-aws/releases/tag/v1.22.0)
[workspace preset](https://awslabs.github.io/nx-plugin-for-aws/en/guides/workspace/),
[React website](https://awslabs.github.io/nx-plugin-for-aws/en/guides/react-website/),
and [FastAPI](https://awslabs.github.io/nx-plugin-for-aws/en/guides/fastapi/) generators:

```sh
pnpm create @aws/nx-workspace@1.22.0 portal --pm=pnpm --skipGit --interactive=false --iac=cdk --mcp=false --gitSecrets=false
cd portal
pnpm exec nx g '@aws/nx-plugin:ts#website' --name=portal-web --framework=react --iac=cdk --infra=cloudfront-s3 --ux=none --tailwind=false --tanstackRouter=false --no-interactive
pnpm exec nx g '@aws/nx-plugin:py#api' --name=portal-api --framework=fastapi --auth=custom --infra=rest-lambda --integrationPattern=shared --iac=cdk --subDirectory=portal-api --moduleName=portal_api --no-interactive
```

The scope is `@portal`; Nx names the Python project `portal.portal_api` and uv
names the distribution `portal-portal-api`. The scaffold omits the optional
UI kit, emulator integration, and live runtime-config shortcut.
