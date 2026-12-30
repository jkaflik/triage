"""Secure, bounded, stdlib-only HTTP/HTTPS transport and credential loading.

Security properties:
- HTTPS with verified TLS by default (system CA store or explicit --ca-file, optional mTLS).
- Plaintext HTTP allowed only for loopback hosts unless explicitly opted in.
- Rejects embedded userinfo (user:pass@host) in URLs.
- Disables automatic HTTP redirects to prevent leaking Authorization headers.
- Enforces strict timeout and maximum response body size limits.
- Loads bearer tokens only from environment variables or files (never raw CLI args)
  and rejects header-injection characters.
"""

from __future__ import annotations

import ipaddress
import http.client
import json
import os
import ssl
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Mapping

DEFAULT_TIMEOUT_SECONDS: float = 15.0
MAX_TIMEOUT_SECONDS: float = 120.0
DEFAULT_MAX_RESPONSE_BYTES: int = 16 * 1024 * 1024  # 16 MiB
MAX_RESPONSE_BYTES: int = 64 * 1024 * 1024  # 64 MiB
USER_AGENT: str = "triage-topology-cli/1"


class HttpClientError(RuntimeError):
    """Raised on HTTP policy, transport, size-limit, or response decoding errors."""


@dataclass(frozen=True, slots=True)
class HttpRequest:
    method: str
    url: str
    headers: Mapping[str, str] = field(default_factory=dict)
    body: bytes | None = None
    timeout_seconds: float = DEFAULT_TIMEOUT_SECONDS
    max_response_bytes: int = DEFAULT_MAX_RESPONSE_BYTES
    return_statuses: tuple[int, ...] = ()


@dataclass(frozen=True, slots=True)
class HttpResponse:
    status: int
    body: bytes
    headers: Mapping[str, str] = field(default_factory=dict)

    def json(self) -> Any:
        try:
            return json.loads(self.body.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise HttpClientError(f"invalid JSON response body: {exc}") from exc


Transport = Callable[[HttpRequest], HttpResponse]


def _is_loopback_host(hostname: str | None) -> bool:
    if not hostname:
        return False
    lower = hostname.lower().rstrip(".")
    if lower == "localhost":
        return True
    try:
        return ipaddress.ip_address(lower).is_loopback
    except ValueError:
        return False


def validate_endpoint_url(url: str, *, allow_insecure_http: bool = False) -> str:
    """Validate an HTTP(S) base endpoint URL and return normalized URL without trailing slash."""
    if not isinstance(url, str) or not url.strip():
        raise HttpClientError("endpoint URL must be a non-empty string")
    cleaned = url.strip()
    parsed = urllib.parse.urlsplit(cleaned)
    scheme = parsed.scheme.lower()
    if scheme not in ("http", "https"):
        raise HttpClientError(f"unsupported URL scheme {scheme!r}; only https (or loopback http) is allowed")
    if not parsed.hostname:
        raise HttpClientError("endpoint URL must include a hostname")
    if parsed.username is not None or parsed.password is not None:
        raise HttpClientError(
            "credentials embedded in URL are forbidden; use a token env var or token file"
        )
    if parsed.query or parsed.fragment:
        raise HttpClientError("endpoint base URL must not contain query parameters or fragments")
    if scheme == "http" and not allow_insecure_http and not _is_loopback_host(parsed.hostname):
        raise HttpClientError(
            f"plaintext http:// is forbidden for non-loopback host {parsed.hostname!r}; "
            "use https:// or pass --allow-insecure-http explicitly"
        )
    return cleaned.rstrip("/")


def load_secret_token(
    *,
    token_file: str | Path | None = None,
    token_env: str | None = None,
    label: str = "token",
) -> str | None:
    """Load an optional bearer token from a file or environment variable.

    If `token_file` is specified, it must exist and be non-empty.
    Otherwise, if `token_env` is specified and present in the environment, its value is used.
    """
    raw: str | None = None
    if token_file is not None:
        path = Path(token_file)
        try:
            raw = path.read_text(encoding="utf-8")
        except OSError as exc:
            raise HttpClientError(f"failed to read {label} file {str(path)!r}: {exc.strerror or exc}") from exc
        token = raw.strip()
        if not token:
            raise HttpClientError(f"{label} file {str(path)!r} is empty")
    elif token_env is not None:
        env_val = os.environ.get(token_env)
        if env_val is None or not env_val.strip():
            return None
        token = env_val.strip()
    else:
        return None

    for ch in token:
        if ord(ch) < 0x20 or ord(ch) == 0x7F:
            raise HttpClientError(f"{label} contains forbidden control characters")
    return token


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req: Any, fp: Any, code: int, msg: str, headers: Any, newurl: str) -> Any:
        raise HttpClientError(
            f"HTTP {code} redirect refused to protect credentials and endpoint scoping"
        )


def build_ssl_context(
    *,
    ca_file: str | Path | None = None,
    client_cert: str | Path | None = None,
    client_key: str | Path | None = None,
) -> ssl.SSLContext:
    """Build a verified TLS SSLContext."""
    if (client_cert is None) != (client_key is None):
        raise HttpClientError("both client_cert and client_key must be provided together for mTLS")
    try:
        ctx = ssl.create_default_context(cafile=str(ca_file) if ca_file else None)
        ctx.check_hostname = True
        ctx.verify_mode = ssl.CERT_REQUIRED
        if hasattr(ssl, "TLSVersion"):
            ctx.minimum_version = ssl.TLSVersion.TLSv1_2
        if client_cert is not None and client_key is not None:
            ctx.load_cert_chain(certfile=str(client_cert), keyfile=str(client_key))
    except (OSError, ssl.SSLError) as exc:
        raise HttpClientError(f"TLS configuration error: {exc}") from exc
    return ctx


def make_urllib_transport(
    *,
    ca_file: str | Path | None = None,
    client_cert: str | Path | None = None,
    client_key: str | Path | None = None,
    allow_insecure_http: bool = False,
) -> Transport:
    """Create a stdlib urllib Transport with TLS verification, no redirects, and byte caps."""
    ssl_ctx = build_ssl_context(
        ca_file=ca_file,
        client_cert=client_cert,
        client_key=client_key,
    )
    opener = urllib.request.build_opener(
        urllib.request.ProxyHandler({}),
        _NoRedirectHandler(),
        urllib.request.HTTPSHandler(context=ssl_ctx),
    )

    def _send(request: HttpRequest) -> HttpResponse:
        if request.timeout_seconds <= 0 or request.timeout_seconds > MAX_TIMEOUT_SECONDS:
            raise HttpClientError(
                f"timeout_seconds must be in (0, {MAX_TIMEOUT_SECONDS}]"
            )
        if request.max_response_bytes <= 0 or request.max_response_bytes > MAX_RESPONSE_BYTES:
            raise HttpClientError(
                f"max_response_bytes must be in 1..{MAX_RESPONSE_BYTES}"
            )
        parsed = urllib.parse.urlsplit(request.url)
        scheme = parsed.scheme.lower()
        if scheme not in ("http", "https"):
            raise HttpClientError(f"unsupported URL scheme {scheme!r}")
        if scheme == "http" and not allow_insecure_http and not _is_loopback_host(parsed.hostname):
            raise HttpClientError(
                f"plaintext http:// blocked for non-loopback host {parsed.hostname!r}"
            )
        if parsed.username is not None or parsed.password is not None:
            raise HttpClientError("credentials embedded in URL are forbidden")

        headers = {"User-Agent": USER_AGENT, **dict(request.headers)}
        url_req = urllib.request.Request(
            url=request.url,
            data=request.body,
            headers=headers,
            method=request.method,
        )
        # Redacted target string (scheme + host + path, never query tokens or auth headers).
        safe_target = f"{parsed.scheme}://{parsed.netloc}{parsed.path}"
        try:
            with opener.open(url_req, timeout=request.timeout_seconds) as resp:
                status = int(getattr(resp, "status", resp.getcode()))
                data = resp.read(request.max_response_bytes + 1)
                if len(data) > request.max_response_bytes:
                    raise HttpClientError(
                        f"response from {safe_target} exceeded limit of {request.max_response_bytes} bytes"
                    )
                resp_headers = {k.lower(): v for k, v in resp.headers.items()}
                return HttpResponse(status=status, body=data, headers=resp_headers)
        except HttpClientError:
            raise
        except urllib.error.HTTPError as exc:
            with exc:
                if exc.code in request.return_statuses and 400 <= exc.code <= 599:
                    data = exc.read(request.max_response_bytes + 1)
                    if len(data) <= request.max_response_bytes:
                        return HttpResponse(status=exc.code, body=data)
            raise HttpClientError(
                f"HTTP {exc.code} from {request.method} {safe_target}"
            ) from None
        except urllib.error.URLError as exc:
            raise HttpClientError(
                f"request failed for {request.method} {safe_target}: {exc.reason}"
            ) from None
        except (OSError, http.client.HTTPException) as exc:
            raise HttpClientError(
                f"request failed for {request.method} {safe_target}: {type(exc).__name__}"
            ) from None

    return _send
