from __future__ import annotations

import ipaddress
import logging
import time
from collections import defaultdict, deque
from uuid import UUID

from fastapi import HTTPException, Request

from . import db
from .config import settings

SESSION_HEADER = "X-UrbanInsight-Session-ID"

logger = logging.getLogger(__name__)
_requests: dict[tuple[str, str], deque[float]] = defaultdict(deque)

def _trusted_networks() -> tuple[ipaddress.IPv4Network | ipaddress.IPv6Network, ...]:
    return tuple(ipaddress.ip_network(value, strict=False) for value in settings.TRUSTED_PROXY_IPS)

def client_address(request: Request) -> str:
    peer = request.client.host if request.client else ""
    try:
        peer_ip = ipaddress.ip_address(peer)
    except ValueError:
        return "unknown"

    networks = _trusted_networks()
    if not any(peer_ip in network for network in networks):
        return str(peer_ip)

    forwarded = request.headers.get("x-forwarded-for", "")
    try:
        chain = [ipaddress.ip_address(item.strip()) for item in forwarded.split(",")]
    except ValueError:
        return str(peer_ip)
    for candidate in reversed(chain):
        if not any(candidate in network for network in networks):
            return str(candidate)
    return str(chain[0]) if chain else str(peer_ip)

def enforce_rate_limit(request: Request, bucket: str, limit: int, window_seconds: int) -> None:
    now = time.monotonic()
    cutoff = now - window_seconds
    address = client_address(request)
    key = (bucket, address)
    if key not in _requests and len(_requests) >= 10000:
        stale = [item for item, timestamps in _requests.items() if not timestamps or timestamps[-1] <= cutoff]
        for item in stale:
            _requests.pop(item, None)
        if len(_requests) >= 10000:
            _requests.pop(next(iter(_requests)))
    entries = _requests[key]
    while entries and entries[0] <= cutoff:
        entries.popleft()
    if len(entries) >= limit:
        retry_after = max(1, int(entries[0] + window_seconds - now))
        logger.warning(
            "rate_limit_exceeded request_id=%s endpoint=%s bucket=%s",
            getattr(request.state, "request_id", "unknown"),
            request.url.path,
            bucket,
        )
        raise HTTPException(
            status_code=429,
            detail={"code": "RATE_LIMIT_EXCEEDED", "message": "Too many requests. Please try again later."},
            headers={"Retry-After": str(retry_after)},
        )
    entries.append(now)

def require_anonymous_session(request: Request) -> dict[str, str]:
    raw = request.headers.get(SESSION_HEADER, "").strip()
    if not raw:
        raise HTTPException(
            status_code=401,
            detail={
                "code": "SESSION_REQUIRED",
                "message": "An active anonymous session ID is required. Reload the page to start a session.",
            },
        )
    try:
        canonical = str(UUID(raw))
    except ValueError as exc:
        raise HTTPException(
            status_code=401,
            detail={
                "code": "INVALID_SESSION_ID",
                "message": "Invalid anonymous session ID.",
            },
        ) from exc
    status, session = db.validate_anonymous_session(canonical)
    if status == "expired":
        raise HTTPException(
            status_code=401,
            detail={
                "code": "SESSION_EXPIRED",
                "message": "Your anonymous session has expired. Reload the page to start a new session.",
            },
        )
    if status != "ok" or session is None:
        raise HTTPException(
            status_code=401,
            detail={
                "code": "INVALID_SESSION_ID",
                "message": "Invalid or unknown anonymous session ID.",
            },
        )
    request.state.anonymous_session = session
    return session
