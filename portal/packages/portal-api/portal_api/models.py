import re
from datetime import datetime
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, StringConstraints, model_validator

AccountId = Annotated[str, StringConstraints(pattern=r"^[0-9]{12}$")]
Key = Annotated[str, StringConstraints(pattern=r"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$")]
Name = Annotated[str, StringConstraints(min_length=1, max_length=256)]
REGION = r"[a-z]{2}(?:-[a-z0-9]+)+-[0-9]+"
PIPELINE_ARN = re.compile(rf"arn:aws:codepipeline:({REGION}):([0-9]{{12}}):([A-Za-z0-9_.@-]{{1,100}})")
ROLE_ARN = re.compile(r"arn:aws:iam::([0-9]{12}):role/(?:[A-Za-z0-9_+=.@-]+/)*[A-Za-z0-9_+=.@-]{1,64}")


class Projection(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid", frozen=True)


class ProjectEnvironment(Projection):
    key: Key
    accountId: AccountId


class ProjectRow(Projection):
    key: Key
    name: Name
    sourceAccountId: AccountId | None = None
    environments: tuple[ProjectEnvironment, ...]


class RegisteredPipeline(Projection):
    projectKey: Key
    arn: str
    readRoleArn: str | None = None


def pipeline_coordinates(arn: str) -> tuple[str, str, str]:
    match = PIPELINE_ARN.fullmatch(arn)
    if not match:
        raise ValueError("Invalid pipeline ARN")
    return match[1], match[2], match[3]


class PortalDataBinding(Projection):
    """The backend-only projection from approved ownership readback, never from HTTP inputs."""

    version: Literal[1]
    managementAccountId: AccountId
    orgInfraAccountId: AccountId
    homeRegion: str
    projects: tuple[ProjectRow, ...]
    organizationPipelineArn: str
    projectPipelines: tuple[RegisteredPipeline, ...]

    @model_validator(mode="after")
    def validate_scope(self):
        payer, infra = self.managementAccountId, self.orgInfraAccountId
        region, account, _ = pipeline_coordinates(self.organizationPipelineArn)
        if payer == infra or region != self.homeRegion or account != infra:
            raise ValueError("Invalid organization coordinates")

        keys: set[str] = set()
        environment_accounts: set[str] = set()
        for project in self.projects:
            if project.key in keys or project.sourceAccountId == payer:
                raise ValueError("Invalid project scope")
            keys.add(project.key)
            env_keys: set[str] = set()
            for env in project.environments:
                if env.key in env_keys or env.accountId == payer or env.accountId in environment_accounts:
                    raise ValueError("Invalid environment scope")
                env_keys.add(env.key)
                environment_accounts.add(env.accountId)

        arns = {self.organizationPipelineArn}
        for target in self.projectPipelines:
            _, account, _ = pipeline_coordinates(target.arn)
            role = ROLE_ARN.fullmatch(target.readRoleArn) if target.readRoleArn is not None else None
            if target.projectKey not in keys or target.arn in arns or account == payer:
                raise ValueError("Invalid project pipeline scope")
            if (
                account == infra
                and target.readRoleArn is not None
                or account != infra
                and (not role or role[1] != account)
            ):
                raise ValueError("Only registered cross-account pipeline roles are accepted")
            arns.add(target.arn)
        return self


class AccountAssociation(BaseModel):
    projectKey: str
    kind: Literal["source", "environment"]
    environmentKey: str | None = None


class AccountRow(BaseModel):
    accountId: AccountId
    name: Name
    state: Literal["PENDING_ACTIVATION", "ACTIVE", "SUSPENDED", "PENDING_CLOSURE", "CLOSED"]
    associations: list[AccountAssociation]


class StageRow(BaseModel):
    name: str
    status: str | None = None


class PipelineRow(BaseModel):
    arn: str
    name: str
    projectKey: str | None = None
    status: Literal["available", "unavailable"]
    executionStatus: str | None = None
    updatedAt: datetime | None = None
    stages: list[StageRow] | None = None
