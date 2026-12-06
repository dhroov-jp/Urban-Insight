from __future__ import annotations

from contextlib import asynccontextmanager
from typing import AsyncGenerator

import httpx

_client: httpx.AsyncClient | None = None


async def open_shared_client() -> None:
    global _client
    if _client is None:
        _client = httpx.AsyncClient(
            timeout=httpx.Timeout(60.0, connect=5.0),
            limits=httpx.Limits(max_connections=50, max_keepalive_connections=20),
        )


async def close_shared_client() -> None:
    global _client
    if _client is not None:
        await _client.aclose()
        _client = None


@asynccontextmanager
async def get_http_client(
    *,
    timeout: float,
    follow_redirects: bool = False,
) -> AsyncGenerator[httpx.AsyncClient, None]:
    if _client is not None:
        yield _client
        return
    async with httpx.AsyncClient(timeout=timeout, follow_redirects=follow_redirects) as client:
        yield client
