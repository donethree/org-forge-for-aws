import os
import re

import uvicorn
from fastapi import Depends, HTTPException, Request
from fastapi.responses import JSONResponse
from mangum import Mangum

from .authorization import PortalPrincipal, require_portal_principal
from .cost import CostRow, read_cost
from .init import app, metrics, tracer
from .inventory import ReadUnavailable, RuntimeReaders, read_accounts, read_pipelines, read_projects
from .models import AccountRow, PipelineRow, ProjectRow
from .origin import ORIGIN_HEADER, gateway_origin_values, origin_admitted

_UUID = r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"


def _gateway_principal(request: Request) -> PortalPrincipal | None:
    # `aws.event` is populated only by the native Mangum entrypoint, not by an HTTP header.
    event = request.scope.get("aws.event")
    if (
        not isinstance(event, dict)
        or event.get("httpMethod") != request.method
        or event.get("resource") != request.url.path
        or event.get("path") != request.url.path
        or not origin_admitted(gateway_origin_values(event))
    ):
        return None
    gateway = event.get("requestContext")
    if (
        not isinstance(gateway, dict)
        or gateway.get("stage") != "prod"
        or gateway.get("resourcePath") != event.get("resource")
    ):
        return None
    context = gateway.get("authorizer")
    if not isinstance(context, dict):
        return None
    user, store = context.get("portalUserId"), context.get("portalIdentityStoreId")
    if (
        not isinstance(user, str)
        or not re.fullmatch(rf"(?:[0-9a-f]{{10}}-)?{_UUID}", user)
        or not isinstance(store, str)
        or not re.fullmatch(rf"(?:d-[0-9a-f]{{10}}|{_UUID})", store)
        or context.get("principalId") != user
        or store != os.environ.get("PORTAL_IDENTITY_STORE_ID")
    ):
        return None
    return {"identityStoreId": store, "userId": user}


@app.middleware("http")
async def check_origin_before_dispatch(request: Request, call_next):
    path = request.url.path
    if path in ("/", "/api") or path.startswith("/api/"):
        principal = _gateway_principal(request)
        if not principal:
            return JSONResponse(
                {"detail": "Portal unavailable"}, status_code=403, headers={"Cache-Control": "no-store"}
            )
        request.state.portal_principal = principal
        response = await call_next(request)
        response.headers["Cache-Control"] = "no-store"
        return response
    elif (path == "/auth" or path.startswith("/auth/")) and not origin_admitted(request.headers.getlist(ORIGIN_HEADER)):
        return JSONResponse({"detail": "Portal unavailable"}, status_code=403)
    return await call_next(request)


@app.get("/auth", name="authClosed", status_code=403)
@app.get("/auth/login", name="loginClosed", status_code=403)
@app.post("/auth/saml/acs", name="acsClosed", status_code=403)
@app.get("/api", name="apiClosed", status_code=403)
@app.get("/", status_code=403)
@tracer.capture_method
def portal_closed() -> None:
    raise HTTPException(status_code=403, detail="Portal unavailable")


def _readers(request: Request) -> RuntimeReaders:
    remaining_ms = getattr(request.scope.get("aws.context"), "get_remaining_time_in_millis", None)
    if not callable(remaining_ms):
        raise ReadUnavailable
    return RuntimeReaders(remaining_ms)


@app.exception_handler(ReadUnavailable)
async def data_unavailable(_request: Request, _error: ReadUnavailable) -> JSONResponse:
    return JSONResponse({"detail": "Portal data unavailable"}, status_code=503, headers={"Cache-Control": "no-store"})


@app.get(
    "/api/projects", name="projects", dependencies=[Depends(require_portal_principal)], response_model_exclude_none=True
)
def projects(request: Request) -> list[ProjectRow]:
    return read_projects(_readers(request).binding())


@app.get(
    "/api/pipelines",
    name="pipelines",
    dependencies=[Depends(require_portal_principal)],
    response_model_exclude_none=True,
)
def pipelines(request: Request) -> list[PipelineRow]:
    readers = _readers(request)
    return read_pipelines(readers.binding(), readers)


@app.get(
    "/api/accounts", name="accounts", dependencies=[Depends(require_portal_principal)], response_model_exclude_none=True
)
def accounts(request: Request) -> list[AccountRow]:
    readers = _readers(request)
    return read_accounts(readers.organizations(readers.binding()))


@app.get("/api/cost", name="cost", dependencies=[Depends(require_portal_principal)], response_model_exclude_none=True)
def cost(request: Request) -> list[CostRow]:
    return read_cost(_readers(request))


_asgi = Mangum(app, lifespan="off")


def lambda_handler(event, context):
    # Do not make browser lookalikes for the native contexts available through ASGI headers.
    event = dict(event)
    for field in ("headers", "multiValueHeaders"):
        if isinstance(event.get(field), dict):
            event[field] = {
                name: value
                for name, value in event[field].items()
                if name.lower() not in {"x-amzn-request-context", "x-amzn-lambda-context"}
            }
    try:
        return _asgi(event, context)
    finally:
        if metrics.metric_set:
            metrics.flush_metrics()


if __name__ == "__main__":
    uvicorn.run("portal_api.main:app", port=8000)
