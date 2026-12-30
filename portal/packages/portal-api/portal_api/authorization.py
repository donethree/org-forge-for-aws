from typing import TypedDict

from fastapi import HTTPException, Request


class PortalPrincipal(TypedDict):
    identityStoreId: str
    userId: str


def require_portal_principal(request: Request) -> PortalPrincipal:
    # Only the native Gateway middleware sets this state. Never read browser identity headers.
    principal = getattr(request.state, "portal_principal", None)
    if principal is None:
        raise HTTPException(status_code=403, detail="Portal unavailable")
    return principal
