"""The injectable HTTP transport the swap provider and rates feed call:
`http(method=, url=, headers=, body=, timeout_ms=) -> {"status": int, "body": str}`.
The result may also carry "headers", the response headers as a mapping; the
provider reads only `Retry-After` from it, on a 429. The default runs on httpx
with explicit timeouts; tests inject a callable."""

from __future__ import annotations

import time
from collections.abc import Mapping
from typing import Any, Protocol


class HttpTransport(Protocol):
    def __call__(
        self,
        *,
        method: str,
        url: str,
        headers: Mapping[str, str],
        body: str | None,
        timeout_ms: int | None,
    ) -> dict[str, Any]: ...


def default_http_request(
    *,
    method: str,
    url: str,
    headers: Mapping[str, str],
    body: str | None = None,
    timeout_ms: int | None = None,
) -> dict[str, Any]:
    return bounded_http_request(
        method=method,
        url=url,
        headers=headers,
        content=None if body is None else body.encode("utf-8"),
        timeout_ms=timeout_ms,
    )


def bounded_http_request(
    *,
    method: str,
    url: str,
    headers: Mapping[str, str],
    content: bytes | None,
    timeout_ms: int | None,
) -> dict[str, Any]:
    """One httpx request held to `timeout_ms` as a whole, like the JS engine's
    abort timer. httpx's own timeout bounds each connect, write and read on its
    own, so an endpoint that drips its body would never trip it; the body is
    therefore read in chunks against one monotonic deadline (the read in flight
    is still bounded by the per-operation timeout)."""
    import httpx

    if timeout_ms is None:
        with httpx.Client(timeout=None, follow_redirects=False) as client:
            response = client.request(method.upper(), url, headers=dict(headers), content=content)
        return {
            "status": response.status_code,
            "body": response.text,
            "headers": dict(response.headers),
        }
    seconds = timeout_ms / 1000.0
    deadline = time.monotonic() + seconds
    with (
        httpx.Client(timeout=seconds, follow_redirects=False) as client,
        client.stream(method.upper(), url, headers=dict(headers), content=content) as response,
    ):
        chunks: list[bytes] = []
        for chunk in response.iter_bytes():
            if time.monotonic() >= deadline:
                raise httpx.ReadTimeout(
                    f"request did not complete within {timeout_ms}ms", request=response.request
                )
            chunks.append(chunk)
        if time.monotonic() >= deadline:
            raise httpx.ReadTimeout(
                f"request did not complete within {timeout_ms}ms", request=response.request
            )
        encoding = response.encoding or "utf-8"
        return {
            "status": response.status_code,
            "body": b"".join(chunks).decode(encoding, errors="replace"),
            "headers": dict(response.headers),
        }


def is_timeout_error(error: BaseException) -> bool:
    try:
        import httpx
    except ImportError:  # pragma: no cover
        httpx = None  # type: ignore[assignment]
    if httpx is not None and isinstance(error, httpx.TimeoutException):
        return True
    if isinstance(error, TimeoutError):
        return True
    return "abort" in str(error).lower() or "timed out" in str(error).lower()
