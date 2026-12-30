import io
import json
from datetime import UTC, datetime
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from portal_api import main
from portal_api.init import metrics

INFRA = "111122223333"
MANAGEMENT = "222233334444"
SOURCE = "333344445555"
ENV = "444455556666"
SIBLING = "555566667777"
ORG_ROLE = f"arn:aws:iam::{MANAGEMENT}:role/OrgForgePortalOrganizationsReader"
PROJECT_ROLE = f"arn:aws:iam::{SOURCE}:role/RegisteredPipelineReader"
ORG_PIPELINE = f"arn:aws:codepipeline:us-west-2:{INFRA}:OrgForgeOrganizationPipeline"
PROJECT_PIPELINE = f"arn:aws:codepipeline:us-east-2:{SOURCE}:verified-delivery"
STORE = "d-1234567890"
USER = "11111111-1111-4111-8111-111111111111"
SECOND = "22222222-2222-4222-8222-222222222222"
ORIGIN = "e" * 64
NATIVE_CONTEXT = SimpleNamespace(aws_request_id="native-req", get_remaining_time_in_millis=lambda: 28000)
NOW = datetime(2026, 12, 25, 13, tzinfo=UTC)


def projection():
    return {
        "version": 1,
        "managementAccountId": MANAGEMENT,
        "orgInfraAccountId": INFRA,
        "homeRegion": "us-west-2",
        "projects": [
            {"key": "one", "name": "One", "sourceAccountId": SOURCE, "environments": [{"key": "qa", "accountId": ENV}]},
            {"key": "two", "name": "Two", "sourceAccountId": SOURCE, "environments": []},
        ],
        "organizationPipelineArn": ORG_PIPELINE,
        "projectPipelines": [{"projectKey": "one", "arn": PROJECT_PIPELINE, "readRoleArn": PROJECT_ROLE}],
    }


def account(account_id, name="Identical", state="ACTIVE"):
    return {"Id": account_id, "Name": name, "State": state, "Status": "ACTIVE", "Email": "private@example.test"}


class FakeAws:
    def __init__(self):
        self.calls = []
        self.binding = projection()
        self.version = "immutable"
        self.page2 = {"Accounts": [account(SIBLING, state="SUSPENDED"), account(SOURCE)]}

    def client(self, service, region, credentials=None):
        self.calls.append(("client", service, region, credentials))
        return {
            "s3": SimpleNamespace(get_object=self.get_object),
            "sts": SimpleNamespace(assume_role=self.assume_role),
            "organizations": SimpleNamespace(list_accounts=self.list_accounts),
            "codepipeline": SimpleNamespace(list_pipeline_executions=self.executions, get_pipeline_state=self.state),
        }[service]

    def get_object(self, **kwargs):
        self.calls.append(("get_object", kwargs))
        return {"VersionId": self.version, "Body": io.BytesIO(json.dumps(self.binding).encode())}

    def assume_role(self, **kwargs):
        self.calls.append(("assume_role", kwargs))
        if kwargs["RoleArn"] == PROJECT_ROLE:
            from botocore.exceptions import ClientError

            raise ClientError({"Error": {"Code": "AccessDenied", "Message": "private"}}, "AssumeRole")
        return {"Credentials": {"AccessKeyId": "fake-id", "SecretAccessKey": "fake-key", "SessionToken": "fake-token"}}

    def list_accounts(self, **kwargs):
        self.calls.append(("list_accounts", kwargs))
        if not kwargs:
            return {"Accounts": [account(MANAGEMENT, "Payer"), account(ENV), account(INFRA)], "NextToken": "page2"}
        if isinstance(self.page2, Exception):
            raise self.page2
        return self.page2

    def executions(self, **kwargs):
        self.calls.append(("list_pipeline_executions", kwargs))
        return {
            "pipelineExecutionSummaries": [
                {
                    "status": "Succeeded",
                    "lastUpdateTime": NOW,
                    "sourceRevisions": [{"revisionSummary": "private"}],
                    "pipelineExecutionId": "private",
                }
            ]
        }

    def state(self, **kwargs):
        self.calls.append(("get_pipeline_state", kwargs))
        return {
            "pipelineName": kwargs["name"],
            "stageStates": [
                {
                    "stageName": "Build",
                    "latestExecution": {"status": "Succeeded", "pipelineExecutionId": "private"},
                    "actionStates": [{"latestExecution": {"token": "private", "errorDetails": {"message": "private"}}}],
                }
            ],
        }


@pytest.fixture
def aws(monkeypatch):
    from portal_api import inventory

    metrics.clear_metrics()
    for key, value in {
        "PORTAL_ORIGIN_VALUE": ORIGIN,
        "PORTAL_ACCESS_MODE": "active",
        "PORTAL_IDENTITY_STORE_ID": STORE,
        "PORTAL_BINDING_BUCKET": "approved-build-artifacts",
        "PORTAL_BINDING_KEY": "portal/data.json",
        "PORTAL_BINDING_VERSION": "immutable",
        "PORTAL_ORG_INFRA_ACCOUNT": INFRA,
        "PORTAL_HOME_REGION": "us-west-2",
        "PORTAL_ORGANIZATIONS_READER_ROLE_ARN": ORG_ROLE,
    }.items():
        monkeypatch.setenv(key, value)
    aws = FakeAws()
    monkeypatch.setattr(inventory, "aws_client", aws.client)
    yield aws
    metrics.clear_metrics()


def native(path, user=USER):
    request_context = {"stage": "prod", "resourcePath": path}
    if user:
        request_context["authorizer"] = {"principalId": user, "portalUserId": user, "portalIdentityStoreId": STORE}
    forged = json.dumps({"authorizer": {"principalId": SECOND, "portalUserId": SECOND, "portalIdentityStoreId": STORE}})
    return {
        "resource": path,
        "path": path,
        "httpMethod": "GET",
        "requestContext": request_context,
        "headers": {"X-Portal-Origin": ORIGIN, "X-OrgForge-User": SECOND, "X-Amzn-Request-Context": forged},
        "multiValueHeaders": {"x-amZn-request-context": [forged], "X-Amzn-Lambda-Context": ["forged"]},
    }


def invoke(path):
    result = main.lambda_handler(native(path), NATIVE_CONTEXT)
    return result["statusCode"], json.loads(result["body"]), result["headers"]


def test_projects_include_verified_projects_without_pipeline_reads(aws):
    code, rows, headers = invoke("/api/projects")
    assert code == 200
    assert headers["cache-control"] == "no-store"
    assert rows == [
        {"key": "one", "name": "One", "sourceAccountId": SOURCE, "environments": [{"key": "qa", "accountId": ENV}]},
        {"key": "two", "name": "Two", "sourceAccountId": SOURCE, "environments": []},
    ]
    assert aws.calls == [
        ("client", "s3", "us-west-2", None),
        (
            "get_object",
            {
                "Bucket": "approved-build-artifacts",
                "Key": "portal/data.json",
                "VersionId": "immutable",
                "ExpectedBucketOwner": INFRA,
            },
        ),
    ]


def test_complete_accounts_associate_only_exact_ids_and_omit_payer_and_email(aws):
    code, rows, _ = invoke("/api/accounts")
    assert code == 200
    assert rows == [
        {
            "accountId": ENV,
            "name": "Identical",
            "state": "ACTIVE",
            "associations": [{"projectKey": "one", "kind": "environment", "environmentKey": "qa"}],
        },
        {"accountId": INFRA, "name": "Identical", "state": "ACTIVE", "associations": []},
        {"accountId": SIBLING, "name": "Identical", "state": "SUSPENDED", "associations": []},
        {
            "accountId": SOURCE,
            "name": "Identical",
            "state": "ACTIVE",
            "associations": [
                {"projectKey": "one", "kind": "source"},
                {"projectKey": "two", "kind": "source"},
            ],
        },
    ]
    assert aws.calls[2:] == [
        ("client", "sts", "us-west-2", None),
        ("assume_role", {"RoleArn": ORG_ROLE, "RoleSessionName": "OrgForgePortalRead", "DurationSeconds": 900}),
        ("client", "organizations", "us-east-1", ("fake-id", "fake-key", "fake-token")),
        ("list_accounts", {}),
        ("list_accounts", {"NextToken": "page2"}),
    ]


@pytest.mark.parametrize(
    "failure",
    [
        TimeoutError("private"),
        {"Accounts": [], "NextToken": "page2"},
        {"Accounts": [account(ENV)]},
        {"Accounts": [{"Id": SIBLING}]},
    ],
)
def test_midway_failure_never_returns_partial_accounts(aws, failure):
    from portal_api.inventory import OrganizationsReader, ReadUnavailable, read_accounts

    aws.page2 = failure
    with pytest.raises(ReadUnavailable):
        read_accounts(OrganizationsReader(aws, MANAGEMENT))
    code, body, headers = invoke("/api/accounts")
    assert (code, body) == (503, {"detail": "Portal data unavailable"})
    assert headers["cache-control"] == "no-store"


def test_pipeline_reads_only_bound_names_projects_and_registered_role(aws):
    code, rows, _ = invoke("/api/pipelines")
    assert code == 200
    assert rows == [
        {
            "arn": ORG_PIPELINE,
            "name": "OrgForgeOrganizationPipeline",
            "status": "available",
            "executionStatus": "Succeeded",
            "updatedAt": "2026-12-25T13:00:00Z",
            "stages": [{"name": "Build", "status": "Succeeded"}],
        },
        {"arn": PROJECT_PIPELINE, "name": "verified-delivery", "projectKey": "one", "status": "unavailable"},
    ]
    assert aws.calls[2:6] == [
        ("client", "codepipeline", "us-west-2", None),
        ("list_pipeline_executions", {"pipelineName": "OrgForgeOrganizationPipeline", "maxResults": 1}),
        ("get_pipeline_state", {"name": "OrgForgeOrganizationPipeline"}),
        ("client", "sts", "us-west-2", None),
    ]
    [(operation, assume)] = aws.calls[6:]
    assert operation == "assume_role"
    assert assume["RoleArn"] == PROJECT_ROLE
    assert json.loads(assume["Policy"])["Statement"] == [
        {
            "Effect": "Allow",
            "Resource": PROJECT_PIPELINE,
            "Action": ["codepipeline:ListPipelineExecutions", "codepipeline:GetPipelineState"],
        }
    ]


def test_access_denied_on_confirmed_get_state_does_not_publish_partial_status(aws, monkeypatch):
    from botocore.exceptions import ClientError

    def denied(**kwargs):
        raise ClientError({"Error": {"Code": "AccessDenied", "Message": "private"}}, "GetPipelineState")

    monkeypatch.setattr(aws, "state", denied)
    code, rows, _ = invoke("/api/pipelines")
    assert code == 200
    assert rows[0] == {"arn": ORG_PIPELINE, "name": "OrgForgeOrganizationPipeline", "status": "unavailable"}


def test_malformed_state_unavailable_without_leaking_error(aws, monkeypatch):
    monkeypatch.setattr(aws, "state", lambda **_: None)
    code, rows, _ = invoke("/api/pipelines")
    assert code == 200
    assert [row["status"] for row in rows] == ["unavailable", "unavailable"]


def test_registered_role_uses_target_region_and_temporary_credentials(aws, monkeypatch):
    monkeypatch.setattr(
        aws,
        "assume_role",
        lambda **_: {
            "Credentials": {
                "AccessKeyId": "target-id",
                "SecretAccessKey": "target-key",
                "SessionToken": "target-token",
            },
        },
    )
    event = native("/api/pipelines")
    event["queryStringParameters"] = {"pipelineName": "unregistered", "accountId": SIBLING}
    response = main.lambda_handler(event, NATIVE_CONTEXT)
    assert response["statusCode"] == 200
    assert [row["arn"] for row in json.loads(response["body"])] == [ORG_PIPELINE, PROJECT_PIPELINE]
    assert aws.calls[-3:] == [
        ("client", "codepipeline", "us-east-2", ("target-id", "target-key", "target-token")),
        ("list_pipeline_executions", {"pipelineName": "verified-delivery", "maxResults": 1}),
        ("get_pipeline_state", {"name": "verified-delivery"}),
    ]


def test_empty_intermediate_page_is_not_end_of_accounts_discovery(aws, monkeypatch):
    first_page = aws.list_accounts

    def pages(**kwargs):
        return {"Accounts": [], "NextToken": "page3"} if kwargs.get("NextToken") == "page2" else first_page(**kwargs)

    monkeypatch.setattr(aws, "list_accounts", pages)
    code, rows, _ = invoke("/api/accounts")
    assert code == 200
    assert {row["accountId"] for row in rows} == {INFRA, ENV, SOURCE, SIBLING}
    assert aws.calls[-1] == ("list_accounts", {"NextToken": "page3"})


def test_accounts_budget_expiry_before_next_page_is_unavailable(aws):
    clock = iter([28000, 26000, 20000, 100])
    context = SimpleNamespace(aws_request_id="native-req", get_remaining_time_in_millis=lambda: next(clock))
    response = main.lambda_handler(native("/api/accounts"), context)
    assert response["statusCode"] == 503
    assert aws.calls[-1] == ("list_accounts", {})


@pytest.mark.parametrize("problem", ["wrong-version", "wrong-account", "wrong-region", "unregistered", "wrong-role"])
def test_unverifiable_binding_never_dispatches_inventory_calls(aws, problem):
    target = aws.binding["projectPipelines"][0]
    if problem == "wrong-version":
        aws.version = "unapproved"
    elif problem == "wrong-account":
        aws.binding["orgInfraAccountId"] = SIBLING
    elif problem == "wrong-region":
        aws.binding["homeRegion"] = "us-east-2"
    elif problem == "unregistered":
        target.pop("readRoleArn")
    else:
        target["readRoleArn"] = f"arn:aws:iam::{SIBLING}:role/OtherRole"
    assert invoke("/api/pipelines")[:2] == (503, {"detail": "Portal data unavailable"})
    assert [call[0] for call in aws.calls] == ["client", "get_object"]


def test_native_adapter_strips_forged_context_and_denies_next_request_without_authorizer(aws, monkeypatch):
    from portal_api import authorization

    admissions = []
    real = authorization.require_portal_principal

    def observe(request):
        admissions.append(
            (real(request), request.headers.get("x-amzn-request-context"), request.headers.get("x-amzn-lambda-context"))
        )

    from fastapi import Request

    observe.__annotations__ = {"request": Request}
    main.app.dependency_overrides[real] = observe
    try:
        assert invoke("/api/projects")[0] == 200
        before = aws.calls.copy()
        revoked = native("/api/projects", user=None)
        assert main.lambda_handler(revoked, NATIVE_CONTEXT)["statusCode"] == 403
        assert TestClient(main.app).get("/api/accounts", headers=revoked["headers"]).status_code == 403
        assert admissions == [({"identityStoreId": STORE, "userId": USER}, None, None)]
        assert aws.calls == before
    finally:
        main.app.dependency_overrides.clear()
