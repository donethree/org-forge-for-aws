import os
import re
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime

from .cost import CostRow, month_to_date, unavailable
from .inventory import _READ_FAILURES, aws_client

_REGION = "us-east-1"
_MAX_WORKERS = 8
# The shared SDK configuration permits up to 2s connect + 3s read, without retrying.
_MIN_REMAINING_MS = 5500
_ACCOUNT_ID = re.compile(r"[0-9]{12}").fullmatch


def lambda_handler(event, context):
    """Internal AWS_IAM invoke only; not an API Gateway or ASGI handler."""
    if not isinstance(event, dict) or event.keys() != {"managementAccountId", "accountIds"}:
        raise ValueError("Invalid portal cost batch")
    payer, members = event["managementAccountId"], event["accountIds"]
    role = os.environ.get("PORTAL_BILLING_METRICS_ROLE_ARN", "")
    if (
        not isinstance(payer, str)
        or not _ACCOUNT_ID(payer)
        or role != f"arn:aws:iam::{payer}:role/OrgForgePortalBillingMetricsReader"
        or not isinstance(members, list)
        or any(not isinstance(member, str) or not _ACCOUNT_ID(member) or member == payer for member in members)
        or len(set(members)) != len(members)
    ):
        raise ValueError("Invalid portal cost batch")
    if not members:
        return []

    def enough_time() -> bool:
        return context.get_remaining_time_in_millis() >= _MIN_REMAINING_MS

    if enough_time():
        try:
            response = aws_client("sts", _REGION).assume_role(
                RoleArn=role, RoleSessionName="OrgForgePortalBillingRead", DurationSeconds=900
            )["Credentials"]
            credentials = (response["AccessKeyId"], response["SecretAccessKey"], response["SessionToken"])
            if not all(isinstance(value, str) and value for value in credentials):
                raise ValueError("Invalid role session")
            metrics = aws_client("cloudwatch", _REGION, credentials)
        except _READ_FAILURES:
            pass
        else:
            now = datetime.now(UTC)

            def read(account_id: str) -> CostRow:
                return month_to_date(account_id, now, metrics) if enough_time() else unavailable(account_id)

            # Create the SDK client on this thread; share it only for metric calls.
            with ThreadPoolExecutor(max_workers=_MAX_WORKERS) as pool:
                return [row.model_dump(mode="json", exclude_none=True) for row in pool.map(read, members)]
    return [unavailable(account_id).model_dump(mode="json", exclude_none=True) for account_id in members]
