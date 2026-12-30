import io
import json
from datetime import UTC, datetime, timedelta, timezone
from threading import Barrier, Lock
from types import SimpleNamespace

import pytest
from botocore.exceptions import ClientError

from portal_api import main

from .test_inventory import ENV, INFRA, MANAGEMENT, NATIVE_CONTEXT, SIBLING, SOURCE, invoke, native
from .test_inventory import aws as inventory_aws

aws = inventory_aws

NOW = datetime(2026, 12, 25, 13, tzinfo=UTC)
MONTH = datetime(2026, 12, 1, tzinfo=UTC)
LATEST = datetime(2026, 12, 24, 18, tzinfo=UTC)
PAYER_ROLE = f"arn:aws:iam::{MANAGEMENT}:role/OrgForgePortalBillingMetricsReader"
READER_ARN = f"arn:aws:lambda:us-west-2:{INFRA}:function:OrgForgePortalPayerReader:3"


def denied(operation):
    return ClientError({"Error": {"Code": "AccessDenied", "Message": "private"}}, operation)


def row(account_id, amount=None):
    if amount is None:
        return {"accountId": account_id, "status": "unavailable"}
    return {"accountId": account_id, "status": "available", "amountUsd": amount, "observedAt": "2026-12-24T18:00:00Z"}


class Metrics:
    def __init__(self, get):
        self.get = get

    def get_metric_statistics(self, **kwargs):
        return self.get(**kwargs)


def test_latest_point_in_utc_window_not_largest_or_sum():
    from portal_api.cost import month_to_date

    def get_metric_statistics(**kwargs):
        assert kwargs == {
            "Namespace": "AWS/Billing",
            "MetricName": "EstimatedCharges",
            "Dimensions": [{"Name": "Currency", "Value": "USD"}, {"Name": "LinkedAccount", "Value": ENV}],
            "Statistics": ["Maximum"],
            "Period": 21600,
            "StartTime": MONTH,
            "EndTime": NOW,
        }
        return {
            "Label": "EstimatedCharges",
            "Datapoints": [
                {"Timestamp": LATEST, "Maximum": 0.0},
                {"Timestamp": MONTH, "Maximum": 120.0},
                {"Timestamp": MONTH - timedelta(seconds=1), "Maximum": 1000.0},
                {"Timestamp": NOW + timedelta(seconds=1), "Maximum": 9000.0},
                {"Timestamp": MONTH + timedelta(days=7), "Maximum": 35.0},
            ],
        }

    offset_now = NOW.astimezone(timezone(timedelta(hours=-8)))
    actual = month_to_date(ENV, offset_now, Metrics(get_metric_statistics))
    assert actual.model_dump(mode="json", exclude_none=True) == row(ENV, 0)


@pytest.mark.parametrize("exception", [False, True])
def test_absent_or_denied_metric_is_not_zero(exception):
    from portal_api.cost import month_to_date

    def get_metric_statistics(**_kwargs):
        if exception:
            raise denied("GetMetricStatistics")
        return {"Label": "EstimatedCharges", "Datapoints": []}

    actual = month_to_date(ENV, NOW, Metrics(get_metric_statistics))
    assert actual.model_dump(mode="json", exclude_none=True) == row(ENV)


def test_reader_assumes_only_payer_and_reads_members_in_us_east_1_with_bounded_concurrency(monkeypatch):
    from portal_api import cost_reader

    members = [f"{i:012d}" for i in range(100, 119)]
    barrier = Barrier(8, timeout=2)
    mutex = Lock()
    seen = []
    concurrent = peak = 0

    def get_metric_statistics(**kwargs):
        nonlocal concurrent, peak
        account_id = kwargs["Dimensions"][1]["Value"]
        with mutex:
            seen.append(account_id)
            concurrent += 1
            peak = max(peak, concurrent)
        try:
            if account_id in members[:8]:
                barrier.wait()
            if account_id == members[2]:
                raise denied("GetMetricStatistics")
            return {"Label": "EstimatedCharges", "Datapoints": [{"Timestamp": LATEST, "Maximum": 8.5}]}
        finally:
            with mutex:
                concurrent -= 1

    calls = []

    def client(service, region, credentials=None):
        calls.append((service, region, credentials))
        if service == "sts":

            def assume_role(**kwargs):
                assert kwargs["RoleArn"] == PAYER_ROLE
                return {"Credentials": {"AccessKeyId": "key", "SecretAccessKey": "secret", "SessionToken": "session"}}

            return SimpleNamespace(assume_role=assume_role)
        assert service == "cloudwatch"
        return SimpleNamespace(get_metric_statistics=get_metric_statistics)

    monkeypatch.setenv("PORTAL_BILLING_METRICS_ROLE_ARN", PAYER_ROLE)
    monkeypatch.setattr(cost_reader, "aws_client", client)
    monkeypatch.setattr(cost_reader, "datetime", SimpleNamespace(now=lambda tz: NOW))
    actual = cost_reader.lambda_handler({"managementAccountId": MANAGEMENT, "accountIds": members}, NATIVE_CONTEXT)
    assert actual == [row(account_id, None if i == 2 else 8.5) for i, account_id in enumerate(members)]
    assert sorted(seen) == members
    assert peak == 8
    assert calls == [("sts", "us-east-1", None), ("cloudwatch", "us-east-1", ("key", "secret", "session"))]


@pytest.mark.parametrize(
    "payload",
    [
        {"managementAccountId": MANAGEMENT, "accountIds": [MANAGEMENT]},
        {"managementAccountId": MANAGEMENT, "accountIds": [ENV, ENV]},
        {"managementAccountId": MANAGEMENT, "accountIds": [ENV], "Namespace": "Other"},
        {"managementAccountId": ENV, "accountIds": [SIBLING]},
    ],
)
def test_reader_rejects_out_of_contract_batch_before_sdk(monkeypatch, payload):
    from portal_api import cost_reader

    monkeypatch.setenv("PORTAL_BILLING_METRICS_ROLE_ARN", PAYER_ROLE)
    monkeypatch.setattr(cost_reader, "aws_client", lambda *_: pytest.fail("invalid batch reached SDK"))
    with pytest.raises(ValueError, match="Invalid portal cost batch"):
        cost_reader.lambda_handler(payload, NATIVE_CONTEXT)


def test_reader_fails_unavailable_without_budget_or_when_payer_access_denied(monkeypatch):
    from portal_api import cost_reader

    monkeypatch.setenv("PORTAL_BILLING_METRICS_ROLE_ARN", PAYER_ROLE)
    event = {"managementAccountId": MANAGEMENT, "accountIds": [ENV]}
    monkeypatch.setattr(cost_reader, "aws_client", lambda *_: pytest.fail("no budget"))
    assert cost_reader.lambda_handler(event, SimpleNamespace(get_remaining_time_in_millis=lambda: 10)) == [row(ENV)]

    def client(service, region):
        assert (service, region) == ("sts", "us-east-1")

        def assume_role(**_kwargs):
            raise denied("AssumeRole")

        return SimpleNamespace(assume_role=assume_role)

    monkeypatch.setattr(cost_reader, "aws_client", client)
    assert cost_reader.lambda_handler(event, NATIVE_CONTEXT) == [row(ENV)]


@pytest.fixture
def reader_invocations(aws, monkeypatch):
    from portal_api import cost

    monkeypatch.setenv("PORTAL_PAYER_READER_VERSION_ARN", READER_ARN)

    def lambda_client(service, region, *, read_timeout):
        assert (service, region, read_timeout) == ("lambda", "us-west-2", 14)

        def invoke_reader(*, FunctionName, InvocationType, Payload):
            assert (FunctionName, InvocationType) == (READER_ARN, "RequestResponse")
            event = json.loads(Payload)
            aws.calls.append(("reader", event))
            assert [call for call in aws.calls if call[0] == "list_accounts"] == [
                ("list_accounts", {}),
                ("list_accounts", {"NextToken": "page2"}),
            ]
            return {"StatusCode": 200, "ExecutedVersion": "3", "Payload": io.BytesIO(json.dumps(response).encode())}

        return SimpleNamespace(invoke=invoke_reader)

    response = [row(ENV, 0), row(INFRA, 20.5), row(SIBLING), row(SOURCE)]
    monkeypatch.setattr(cost, "aws_client", lambda_client)
    return response


def test_api_calls_only_exact_version_after_complete_accounts_and_ignores_viewer_parameters(aws, reader_invocations):
    event = native("/api/cost")
    event["queryStringParameters"] = {"accountId": MANAGEMENT, "namespace": "Other"}
    result = main.lambda_handler(event, NATIVE_CONTEXT)
    assert result["statusCode"] == 200
    assert result["headers"]["cache-control"] == "no-store"
    assert json.loads(result["body"]) == reader_invocations
    assert aws.calls[-1] == ("reader", {"managementAccountId": MANAGEMENT, "accountIds": [ENV, INFRA, SIBLING, SOURCE]})


def test_api_never_calls_reader_when_account_discovery_fails_partway(aws, reader_invocations):
    aws.page2 = denied("ListAccounts")
    code, body, headers = invoke("/api/cost")
    assert (code, body, headers["cache-control"]) == (503, {"detail": "Portal data unavailable"}, "no-store")
    assert aws.calls[-1] == ("list_accounts", {"NextToken": "page2"})


def test_api_refuses_unauthorized_cost_even_with_browser_lookalike_headers(aws, reader_invocations):
    result = main.lambda_handler(native("/api/cost", user=None), NATIVE_CONTEXT)
    assert result["statusCode"] == 403
    assert result["headers"]["cache-control"] == "no-store"
    assert aws.calls == []


def test_api_degrades_to_verified_member_rows_if_version_or_payload_is_wrong(aws, reader_invocations, monkeypatch):
    reader_invocations[0] = row(MANAGEMENT, 80)
    expected = [row(ENV), row(INFRA), row(SIBLING), row(SOURCE)]
    assert invoke("/api/cost")[:2] == (200, expected)
    aws.calls.clear()
    monkeypatch.setenv("PORTAL_PAYER_READER_VERSION_ARN", READER_ARN.rsplit(":", 1)[0] + ":$LATEST")
    assert invoke("/api/cost")[:2] == (200, expected)
    assert aws.calls[-1] == ("list_accounts", {"NextToken": "page2"})
