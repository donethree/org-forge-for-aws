import os
import re
from collections.abc import Iterable
from hmac import compare_digest
from typing import Any

ORIGIN_HEADER = "x-portal-origin"


def gateway_origin_values(event: dict[str, Any]) -> list[object]:
    headers = event.get("headers") or {}
    multi = event.get("multiValueHeaders") or {}
    if not isinstance(headers, dict) or not isinstance(multi, dict):
        return []
    presented = [value for key, value in headers.items() if key.lower() == ORIGIN_HEADER]
    occurrences = [values for key, values in multi.items() if key.lower() == ORIGIN_HEADER]
    if not occurrences:
        return presented
    if len(occurrences) != 1 or not isinstance(occurrences[0], list) or (presented and occurrences[0] != presented):
        return []
    return occurrences[0]


def origin_admitted(values: Iterable[object]) -> bool:
    """Admission to the origin is not authentication of the viewer."""
    expected = os.environ.get("PORTAL_ORIGIN_VALUE", "")
    if os.environ.get("PORTAL_ACCESS_MODE") != "active" or not re.fullmatch(r"[0-9a-f]{64}", expected):
        return False
    presented = list(values)
    if len(presented) != 1:
        return False
    candidate = presented[0]
    return isinstance(candidate, str) and candidate.isascii() and compare_digest(candidate, expected)
