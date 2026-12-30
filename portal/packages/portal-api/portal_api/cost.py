import json
import math
import os
import re
from contextlib import closing
from datetime import UTC, datetime
from typing import Any, Literal, Protocol

from pydantic import AwareDatetime, FiniteFloat, TypeAdapter, model_validator

from .inventory import _READ_FAILURES, RuntimeReaders, aws_client, read_accounts
from .models import REGION, AccountId, Projection

_INVOKE_READ_TIMEOUT = 14
_MAX_RESPONSE_BYTES = 6 * 1024 * 1024


class CostRow(Projection):
    accountId: AccountId
    status: Literal["available", "unavailable"]
    amountUsd: FiniteFloat | None = None
    observedAt: AwareDatetime | None = None

    @model_validator(mode="after")
    def valid_estimate(self):
        if (self.amountUsd is None, self.observedAt is None) != ((self.status == "unavailable"),) * 2:
            raise ValueError("Invalid estimate")
        return self


_COST_ROWS = TypeAdapter(list[CostRow])


class BillingMetricsReader(Protocol):
    def get_metric_statistics(self, **kwargs: Any) -> dict[str, Any]: ...


def unavailable(account_id: str) -> CostRow:
    return CostRow(accountId=account_id, status="unavailable")


def month_to_date(account_id: str, now: datetime, metrics: BillingMetricsReader) -> CostRow:
    """Read the newest UTC-month sample, not the maximum across the month."""
    if not re.fullmatch(r"[0-9]{12}", account_id) or now.utcoffset() is None:
        raise ValueError("Invalid cost read")
    now = now.astimezone(UTC)
    start = now.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
    if now == start:
        return unavailable(account_id)
    try:
        data = metrics.get_metric_statistics(
            Namespace="AWS/Billing",
            MetricName="EstimatedCharges",
            Dimensions=[{"Name": "Currency", "Value": "USD"}, {"Name": "LinkedAccount", "Value": account_id}],
            Statistics=["Maximum"],
            Period=21600,
            StartTime=start,
            EndTime=now,
        )["Datapoints"]
        if not isinstance(data, list):
            return unavailable(account_id)
        latest = None
        for point in data:
            observed_at = point["Timestamp"]
            if not isinstance(observed_at, datetime) or observed_at.utcoffset() is None:
                return unavailable(account_id)
            observed_at = observed_at.astimezone(UTC)
            if start <= observed_at <= now and (latest is None or observed_at > latest[0]):
                latest = (observed_at, point["Maximum"])
        if latest is not None:
            observed_at, amount = latest
            if type(amount) in (int, float) and math.isfinite(amount):
                return CostRow(accountId=account_id, status="available", amountUsd=amount, observedAt=observed_at)
    except _READ_FAILURES:
        pass
    return unavailable(account_id)


def read_cost(readers: RuntimeReaders) -> list[CostRow]:
    binding = readers.binding()
    # This must succeed in full before the payer-side function can get any IDs.
    members = [row.accountId for row in read_accounts(readers.organizations(binding))]
    if not members:
        return []

    arn = os.environ.get("PORTAL_PAYER_READER_VERSION_ARN", "")
    match = re.fullmatch(
        rf"arn:aws:lambda:({REGION}):([0-9]{{12}}):function:OrgForgePortalPayerReader:([1-9][0-9]*)", arn
    )
    # Budget the synchronous invoke separately from the existing shorter SDK reads.
    if match and (match[1], match[2]) == (readers.region, readers.account) and readers.remaining_ms() >= 18_000:
        try:
            result = aws_client("lambda", readers.region, read_timeout=_INVOKE_READ_TIMEOUT).invoke(
                FunctionName=arn,
                InvocationType="RequestResponse",
                Payload=json.dumps(
                    {"managementAccountId": binding.managementAccountId, "accountIds": members}
                ).encode(),
            )
            with closing(result["Payload"]) as body:
                if (
                    result.get("StatusCode") == 200
                    and result.get("ExecutedVersion") == match[3]
                    and not result.get("FunctionError")
                ):
                    raw = body.read(_MAX_RESPONSE_BYTES + 1)
                    if len(raw) <= _MAX_RESPONSE_BYTES:
                        rows = _COST_ROWS.validate_json(raw)
                        if [row.accountId for row in rows] == members:
                            return rows
        except _READ_FAILURES:
            pass
    return [unavailable(account_id) for account_id in members]
