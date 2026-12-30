from typing import Any

from .origin import gateway_origin_values, origin_admitted


def _policy(method_arn: str, allow_origin: bool = False) -> dict:
    return {
        "principalId": "portal-origin" if allow_origin else "portal-closed",
        "policyDocument": {
            "Version": "2012-10-17",
            "Statement": [
                {
                    "Action": "execute-api:Invoke",
                    "Effect": "Allow" if allow_origin else "Deny",
                    "Resource": method_arn,
                }
            ],
        },
    }


def _origin_admitted(event: dict[str, Any]) -> bool:
    return event.get("type") == "REQUEST" and origin_admitted(gateway_origin_values(event))


def origin_handler(event: dict[str, Any], _context: object) -> dict:
    """Origin-only authorizer for endpoints that cannot require a session yet."""
    return _policy(event["methodArn"], allow_origin=_origin_admitted(event))


def handler(event: dict[str, Any], _context: object) -> dict:
    """Legacy handler; always deny if an old deployment still references it."""
    return _policy(event["methodArn"])
