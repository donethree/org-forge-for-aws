from types import SimpleNamespace
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from portal_api import authorizer
from portal_api.init import metrics
from portal_api.main import app

SECRET = "a" * 64  # test value only
METHOD_ARN = "arn:aws:execute-api:us-west-2:111122223333:example/prod/POST/auth/saml/acs"
CONTEXT = SimpleNamespace(
    function_name="portal-api-authorizer",
    invoked_function_arn="arn:aws:lambda:us-west-2:111122223333:function:portal-api-authorizer",
    memory_limit_in_mb=128,
    aws_request_id="test-request",
)


@pytest.fixture(autouse=True)
def deployment(monkeypatch):
    metrics.clear_metrics()
    monkeypatch.setenv("PORTAL_ORIGIN_VALUE", SECRET)
    monkeypatch.setenv("PORTAL_ACCESS_MODE", "active")
    yield
    metrics.clear_metrics()


def check_gateway(gate, headers):
    event = {"type": "REQUEST", "methodArn": METHOD_ARN, "headers": headers}
    return gate(event, CONTEXT)["policyDocument"]["Statement"]


@pytest.mark.parametrize(
    "headers",
    [
        {},
        {"X-Portal-Origin": "fake"},
        {"X-Portal-Origin": "é"},
        {"X-Portal-Origin": f"{SECRET},{SECRET}"},
        {"X-Portal-Origin": SECRET, "x-portal-origin": SECRET},
    ],
)
def test_missing_wrong_and_duplicate_origin_denies_both_request_authorizers(headers):
    headers = {"Cookie": "session=example", "X-Forwarded-Host": "forge.example.com", **headers}
    for gate in (authorizer.origin_handler, authorizer.handler):
        assert check_gateway(gate, headers) == [
            {"Action": "execute-api:Invoke", "Effect": "Deny", "Resource": METHOD_ARN}
        ]


def test_correct_origin_only_admits_the_auth_ingress_not_protected_api():
    headers = {"X-Portal-Origin": SECRET, "Cookie": "session=example", "X-OrgForge-User": "test"}
    assert check_gateway(authorizer.origin_handler, headers)[0]["Effect"] == "Allow"
    assert check_gateway(authorizer.handler, headers)[0]["Effect"] == "Deny"


def test_gateway_rejects_ambiguous_multi_value_origin_header():
    event = {
        "type": "REQUEST",
        "methodArn": METHOD_ARN,
        "headers": {"X-Portal-Origin": SECRET},
        "multiValueHeaders": {"X-Portal-Origin": ["not-the-same-origin"]},
    }
    assert authorizer.origin_handler(event, CONTEXT)["policyDocument"]["Statement"][0]["Effect"] == "Deny"


@pytest.mark.parametrize("mode", ["closed", "invalid", ""])
def test_auth_ingress_requires_explicit_active_mode(monkeypatch, mode):
    monkeypatch.setenv("PORTAL_ACCESS_MODE", mode)
    assert check_gateway(authorizer.origin_handler, {"X-Portal-Origin": SECRET})[0]["Effect"] == "Deny"


@pytest.mark.parametrize("method,path", [("POST", "/auth/saml/acs"), ("GET", "/api/accounts")])
def test_fastapi_blocks_direct_origin_and_remains_unavailable_with_origin(method, path):
    client = TestClient(app, cookies={"session": "fake"})
    spoofed_context = {"X-Amzn-Request-Context": '{"authorizer":{"principalId":"test"}}'}
    for headers in (spoofed_context, {**spoofed_context, "X-Portal-Origin": SECRET}):
        response = client.request(method, path, headers=headers)
        assert response.status_code == 403
        assert response.json() == {"detail": "Portal unavailable"}


def test_runtime_guard_precedes_routing_and_rejects_duplicate_header_values(monkeypatch):
    client = TestClient(app)
    assert client.get("/auth/not-implemented").status_code == 403
    assert client.get("/auth/not-implemented", headers={"X-Portal-Origin": SECRET}).status_code == 404
    assert client.get("/auth/not-implemented", headers=[("X-Portal-Origin", SECRET)] * 2).status_code == 403
    monkeypatch.delenv("PORTAL_ORIGIN_VALUE")
    assert client.get("/auth/not-implemented", headers={"X-Portal-Origin": SECRET}).status_code == 403


def test_native_lambda_context_only_and_server_owned_correlation(monkeypatch):
    from portal_api.main import lambda_handler

    user = "11111111-1111-4111-8111-111111111111"
    authorizer_context = {"principalId": user, "portalUserId": user, "portalIdentityStoreId": "d-1234567890"}
    monkeypatch.setenv("PORTAL_IDENTITY_STORE_ID", "d-1234567890")
    request_context: dict[str, str | dict[str, str]] = {"stage": "prod", "resourcePath": "/api/not-implemented"}
    event = {
        "resource": "/api/not-implemented",
        "path": "/api/not-implemented",
        "httpMethod": "GET",
        "requestContext": request_context,
        "headers": {
            "X-Portal-Origin": SECRET,
            "X-Amzn-Request-Context": f'{{"authorizer":{{"principalId":"{user}"}}}}',
            "X-Correlation-Id": "not-server-owned",
            "X-Amzn-Lambda-Context": '{"request_id":"also-not-server-owned"}',
        },
    }
    assert lambda_handler(event, CONTEXT)["statusCode"] == 403
    request_context["authorizer"] = {**authorizer_context, "principalId": "wrong"}
    assert lambda_handler(event, CONTEXT)["statusCode"] == 403
    request_context["authorizer"] = authorizer_context
    accepted = lambda_handler(event, CONTEXT)
    assert accepted["statusCode"] == 404  # authenticated, but not an implemented route
    assert accepted["headers"]["x-correlation-id"] == CONTEXT.aws_request_id
    with patch("portal_api.init.uuid.uuid4", return_value=SimpleNamespace(hex="local-server-id")):
        local = TestClient(app).get("/auth/not-implemented", headers=event["headers"])
        assert local.headers["x-correlation-id"] == "local-server-id"
    event["multiValueHeaders"] = {"X-Portal-Origin": ["different-from-single-header"]}
    assert lambda_handler(event, CONTEXT)["statusCode"] == 403
