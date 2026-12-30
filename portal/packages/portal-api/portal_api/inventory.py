import json
import os
import re
from collections.abc import Callable, Iterator
from contextlib import closing
from dataclasses import dataclass
from datetime import datetime
from typing import Any, Protocol

from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError
from botocore.session import get_session

from .models import (
    ROLE_ARN,
    AccountAssociation,
    AccountRow,
    PipelineRow,
    PortalDataBinding,
    ProjectRow,
    StageRow,
    pipeline_coordinates,
)

_READ_FAILURES = (BotoCoreError, ClientError, OSError, ValueError, KeyError, TypeError)
_PIPELINE_ACTIONS = ("codepipeline:ListPipelineExecutions", "codepipeline:GetPipelineState")
_EXECUTION_STATES = {"Cancelled", "Failed", "InProgress", "Stopped", "Stopping", "Succeeded", "Superseded"}
_STAGE_STATES = {"Cancelled", "Failed", "InProgress", "Stopped", "Stopping", "Succeeded", "Skipped"}
_MAX_BINDING_BYTES = 1024 * 1024


class ReadUnavailable(Exception):
    """A complete, safe read was not possible. No underlying AWS details are returned."""


class OrganizationsClient(Protocol):
    def list_accounts(self, **kwargs: str) -> dict[str, Any]: ...


class PipelineClient(Protocol):
    def list_pipeline_executions(self, *, pipelineName: str, maxResults: int) -> dict[str, Any]: ...
    def get_pipeline_state(self, *, name: str) -> dict[str, Any]: ...


class PipelineReaders(Protocol):
    def pipeline(self, region: str, arn: str, read_role_arn: str | None) -> PipelineClient: ...
    def check_budget(self) -> None: ...


@dataclass(frozen=True)
class OrganizationsReader:
    client: OrganizationsClient
    management_account_id: str
    projects: tuple[ProjectRow, ...] = ()
    check_budget: Callable[[], None] = lambda: None


def read_projects(binding: PortalDataBinding) -> list[ProjectRow]:
    return list(binding.projects)


def read_accounts(orgs: OrganizationsReader) -> list[AccountRow]:
    associations: dict[str, list[AccountAssociation]] = {}
    for project in orgs.projects:
        if project.sourceAccountId is not None:
            associations.setdefault(project.sourceAccountId, []).append(
                AccountAssociation(projectKey=project.key, kind="source")
            )
        for env in project.environments:
            associations.setdefault(env.accountId, []).append(
                AccountAssociation(projectKey=project.key, kind="environment", environmentKey=env.key)
            )

    accounts: list[AccountRow] = []
    seen_ids: set[str] = set()
    seen_tokens: set[str] = set()
    token: str | None = None
    try:
        while True:
            orgs.check_budget()
            page = orgs.client.list_accounts(NextToken=token) if token is not None else orgs.client.list_accounts()
            if not isinstance(page, dict) or not isinstance(page.get("Accounts"), list):
                raise ReadUnavailable
            for account in page["Accounts"]:
                row = AccountRow(
                    accountId=account["Id"],
                    name=account["Name"],
                    state=account["State"],
                    associations=associations.get(account["Id"], []),
                )
                if row.accountId in seen_ids:
                    raise ReadUnavailable
                seen_ids.add(row.accountId)
                if row.accountId != orgs.management_account_id:
                    accounts.append(row)
            token = page.get("NextToken")
            if token is None:
                break
            if not isinstance(token, str) or not token or token in seen_tokens:
                raise ReadUnavailable
            seen_tokens.add(token)
    except _READ_FAILURES:
        raise ReadUnavailable from None
    # ListAccounts includes the caller's management account; an omitted anchor is not a complete view.
    if orgs.management_account_id not in seen_ids:
        raise ReadUnavailable
    return accounts


def _targets(binding: PortalDataBinding) -> Iterator[tuple[str, str | None, str | None]]:
    yield binding.organizationPipelineArn, None, None
    for target in binding.projectPipelines:
        yield target.arn, target.projectKey, target.readRoleArn


def _pipeline_status(client: PipelineClient, name: str, check_budget: Callable[[], None]) -> dict[str, Any]:
    check_budget()
    history = client.list_pipeline_executions(pipelineName=name, maxResults=1)["pipelineExecutionSummaries"]
    if not isinstance(history, list) or len(history) > 1:
        raise ReadUnavailable
    result = {}
    if history:
        latest = history[0]
        status, updated_at = latest["status"], latest["lastUpdateTime"]
        if status not in _EXECUTION_STATES or not isinstance(updated_at, datetime) or updated_at.utcoffset() is None:
            raise ReadUnavailable
        result = {"executionStatus": status, "updatedAt": updated_at}

    check_budget()
    response = client.get_pipeline_state(name=name)
    if (
        not isinstance(response, dict)
        or response.get("pipelineName") != name
        or not isinstance(response.get("stageStates"), list)
    ):
        raise ReadUnavailable
    stages = []
    for stage in response["stageStates"]:
        if not isinstance(stage, dict) or not isinstance(stage.get("stageName"), str) or not stage["stageName"]:
            raise ReadUnavailable
        status = None
        if "latestExecution" in stage:
            status = stage["latestExecution"]["status"]
            if status not in _STAGE_STATES:
                raise ReadUnavailable
        stages.append(StageRow(name=stage["stageName"], status=status))
    return {**result, "stages": stages}


def read_pipelines(binding: PortalDataBinding, clients: PipelineReaders) -> list[PipelineRow]:
    rows = []
    for arn, project_key, role in _targets(binding):
        region, _, name = pipeline_coordinates(arn)
        try:
            clients.check_budget()
            client = clients.pipeline(region, arn, role)
            status = _pipeline_status(client, name, clients.check_budget)
            row = PipelineRow(arn=arn, name=name, projectKey=project_key, status="available", **status)
        except (*_READ_FAILURES, ReadUnavailable):
            row = PipelineRow(arn=arn, name=name, projectKey=project_key, status="unavailable")
        rows.append(row)
    return rows


def aws_client(
    service: str, region: str, credentials: tuple[str, str, str] | None = None, *, read_timeout: int = 3
) -> Any:
    # Lambda execution credentials for local reads; an explicit STS session for cross-account reads.
    access_key, secret_key, token = credentials or (None, None, None)
    return get_session().create_client(
        service,
        region_name=region,
        aws_access_key_id=access_key,
        aws_secret_access_key=secret_key,
        aws_session_token=token,
        config=Config(connect_timeout=2, read_timeout=read_timeout, retries={"total_max_attempts": 1}),
    )


class RuntimeReaders:
    def __init__(self, remaining_ms: Callable[[], int]):
        self.remaining_ms = remaining_ms
        self.region = os.environ.get("PORTAL_HOME_REGION", "")
        self.account = os.environ.get("PORTAL_ORG_INFRA_ACCOUNT", "")

    def check_budget(self) -> None:
        if self.remaining_ms() < 6500:
            raise ReadUnavailable

    def binding(self) -> PortalDataBinding:
        try:
            self.check_budget()
            bucket = os.environ["PORTAL_BINDING_BUCKET"]
            key = os.environ["PORTAL_BINDING_KEY"]
            version = os.environ["PORTAL_BINDING_VERSION"]
            if not self.region or not re.fullmatch(r"[0-9]{12}", self.account) or not bucket or not key:
                raise ReadUnavailable
            if not version or version == "null":
                raise ReadUnavailable
            response = aws_client("s3", self.region).get_object(
                Bucket=bucket,
                Key=key,
                VersionId=version,
                ExpectedBucketOwner=self.account,
            )
            with closing(response["Body"]) as body:
                if response.get("VersionId") != version:
                    raise ReadUnavailable
                data = body.read(_MAX_BINDING_BYTES + 1)
            if len(data) > _MAX_BINDING_BYTES:
                raise ReadUnavailable
            binding = PortalDataBinding.model_validate_json(data)
            if (binding.orgInfraAccountId, binding.homeRegion) != (self.account, self.region):
                raise ReadUnavailable
            return binding
        except _READ_FAILURES:
            raise ReadUnavailable from None

    def _assume(self, role_arn: str, **options: str) -> tuple[str, str, str]:
        self.check_budget()
        credentials = aws_client("sts", self.region).assume_role(
            RoleArn=role_arn,
            RoleSessionName="OrgForgePortalRead",
            DurationSeconds=900,
            **options,
        )["Credentials"]
        access_key, secret_key, token = (
            credentials["AccessKeyId"],
            credentials["SecretAccessKey"],
            credentials["SessionToken"],
        )
        if not all(isinstance(value, str) and value for value in (access_key, secret_key, token)):
            raise ReadUnavailable
        return access_key, secret_key, token

    def organizations(self, binding: PortalDataBinding) -> OrganizationsReader:
        try:
            role = os.environ["PORTAL_ORGANIZATIONS_READER_ROLE_ARN"]
            match = ROLE_ARN.fullmatch(role)
            if not match or match[1] != binding.managementAccountId:
                raise ReadUnavailable
            credentials = self._assume(role)
            client = aws_client("organizations", "us-east-1", credentials)
            return OrganizationsReader(client, binding.managementAccountId, binding.projects, self.check_budget)
        except _READ_FAILURES:
            raise ReadUnavailable from None

    def pipeline(self, region: str, arn: str, read_role_arn: str | None) -> PipelineClient:
        credentials = None
        if read_role_arn is not None:
            # Intersect even an independently provisioned project role with this target and these two actions.
            policy = json.dumps(
                {
                    "Version": "2012-10-17",
                    "Statement": [
                        {"Effect": "Allow", "Action": _PIPELINE_ACTIONS, "Resource": arn},
                    ],
                },
                separators=(",", ":"),
            )
            credentials = self._assume(read_role_arn, Policy=policy)
        return aws_client("codepipeline", region, credentials)
