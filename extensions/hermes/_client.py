"""Loopback-only authenticated HTTP client and non-blocking ingest worker for Context Loom."""

from __future__ import annotations

import hashlib
import hmac
import http.client
import json
import queue
import re
import secrets
import threading
import time
from collections.abc import Mapping
from typing import Any
from urllib.parse import urlsplit

DEFAULT_LOOM_URL = "http://127.0.0.1:18900"
_ALLOWED_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost"})
_MAX_QUEUE_ITEMS = 128
_OFFLINE_BACKOFF_SECONDS = 5.0
_INGEST_TIMEOUT_SECONDS = 2.0
_STATUS_TIMEOUT_SECONDS = 1.0
_HANDSHAKE_TIMEOUT_SECONDS = 0.5

_HANDSHAKE_DOMAIN = "context-loom:hermes:handshake:v1"
_REQUEST_DOMAIN = "context-loom:hermes:request:v1"
_RESPONSE_DOMAIN = "context-loom:hermes:response:v1"

_NONCE_HEADER = "X-Loom-Hermes-Nonce"
_REQUEST_AUTH_HEADER = "X-Loom-Hermes-Auth"
_RESPONSE_AUTH_HEADER = "X-Loom-Hermes-Response-Auth"

_VALID_NONCE_RE = re.compile(r"^[A-Za-z0-9_-]{16,128}$")
_VALID_HEX_DIGEST_RE = re.compile(r"^[a-fA-F0-9]{64}$")
_VALID_TOKEN_RE = re.compile(r"^[\x21-\x7e]{16,256}$")


def is_valid_auth_token(value: Any) -> bool:
    """True when *value* is a well-formed printable ASCII pairing token."""
    return isinstance(value, str) and bool(_VALID_TOKEN_RE.match(value))


def is_valid_nonce(value: Any) -> bool:
    """True when *value* is a well-formed cryptographic nonce."""
    return isinstance(value, str) and bool(_VALID_NONCE_RE.match(value))


def _hmac_sha256_hex(secret: str, message: str) -> str:
    return hmac.new(secret.encode("utf-8"), message.encode("utf-8"), hashlib.sha256).hexdigest()


def verify_handshake_proof(secret: str, client_nonce: str, data: Mapping[str, Any]) -> bool:
    """Verify Context Loom's HMAC-SHA256 handshake proof in constant time."""
    if not is_valid_auth_token(secret) or not is_valid_nonce(client_nonce):
        return False
    if data.get("service") != "context-loom" or data.get("protocolVersion") != 1:
        return False
    server_nonce = data.get("serverNonce")
    proof = data.get("proof")
    if not is_valid_nonce(server_nonce) or not isinstance(proof, str):
        return False
    if not _VALID_HEX_DIGEST_RE.match(proof):
        return False
    expected = _hmac_sha256_hex(secret, f"{_HANDSHAKE_DOMAIN}\n{client_nonce}\n{server_nonce}")
    return hmac.compare_digest(expected, proof.lower())


def sign_request(secret: str, method: str, path: str, nonce: str, raw_body: bytes) -> str:
    """Compute the HMAC-SHA256 request authentication tag."""
    body_hash = hashlib.sha256(raw_body).hexdigest()
    return _hmac_sha256_hex(
        secret,
        f"{_REQUEST_DOMAIN}\n{method.upper()}\n{path}\n{nonce}\n{body_hash}",
    )


def verify_response(
    secret: str,
    path: str,
    request_nonce: str,
    raw_body: bytes,
    signature: str | None,
) -> bool:
    """Verify Context Loom's HMAC-SHA256 response tag in constant time."""
    if (
        not is_valid_auth_token(secret)
        or not is_valid_nonce(request_nonce)
        or not isinstance(signature, str)
    ):
        return False
    cleaned = signature.strip()
    if not _VALID_HEX_DIGEST_RE.match(cleaned):
        return False
    body_hash = hashlib.sha256(raw_body).hexdigest()
    expected = _hmac_sha256_hex(
        secret,
        f"{_RESPONSE_DOMAIN}\n{path}\n{request_nonce}\n{body_hash}",
    )
    return hmac.compare_digest(expected, cleaned.lower())


def to_plain_json(value: Any) -> Any:
    """Recursively convert frozen SDK mappings/sequences (e.g. MappingProxyType) into JSON-safe types."""
    if value is None or isinstance(value, (bool, int, float, str)):
        return value
    if isinstance(value, Mapping):
        return {str(k): to_plain_json(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [to_plain_json(item) for item in value]
    return str(value)


def parse_loopback_target(raw_url: str | None) -> tuple[str, int, str] | None:
    """Validate *raw_url* and return ``(host, port, origin)`` only for local loopback HTTP URLs."""
    candidate = (raw_url or "").strip() or DEFAULT_LOOM_URL
    try:
        parts = urlsplit(candidate)
    except ValueError:
        return None
    if parts.scheme.lower() != "http":
        return None
    host = (parts.hostname or "").lower()
    if host not in _ALLOWED_LOOPBACK_HOSTS:
        return None
    if parts.username or parts.password or parts.query or parts.fragment:
        return None
    try:
        port = parts.port or 80
    except ValueError:
        return None
    if port < 1 or port > 65535:
        return None
    origin = f"http://{host}:{port}"
    return host, port, origin


def is_loom_proxy_url(base_url: str | None, loom_url: str | None) -> bool:
    """True when *base_url* already targets Context Loom's local ``/proxy/`` route."""
    if not base_url:
        return False
    loom_target = parse_loopback_target(loom_url)
    if loom_target is None:
        return False
    try:
        parts = urlsplit(base_url.strip())
    except ValueError:
        return False
    if parts.scheme.lower() != "http":
        return False
    host = (parts.hostname or "").lower()
    if host not in _ALLOWED_LOOPBACK_HOSTS:
        return False
    try:
        port = parts.port or 80
    except ValueError:
        return False
    return port == loom_target[1] and parts.path.startswith("/proxy/")


class LoomLoopbackClient:
    """Fail-open, mutually authenticated loopback HTTP transport to a local Context Loom server.

    - Strictly refuses non-loopback hosts (only ``127.0.0.1`` and ``localhost`` over HTTP).
    - Authenticates the paired Context Loom server via HMAC-SHA256 challenge-response handshake on
      the same live TCP connection before sending any conversation payload or accepting edits.
    - Verifies HMAC-SHA256 response signatures before accepting any rewritten model request.
    - Uses a short circuit-breaker backoff when Loom is offline or fails verification so model turns
      remain unaffected.
    - Runs ingest POSTs on a single bounded daemon worker thread that drains cleanly on unload.
    """

    def __init__(self, *, backoff_seconds: float = _OFFLINE_BACKOFF_SECONDS) -> None:
        self._backoff_seconds = backoff_seconds
        self._lock = threading.Lock()
        self._offline_until: dict[str, float] = {}
        self._queue: queue.Queue[tuple[str, str, bytes] | None] = queue.Queue(
            maxsize=_MAX_QUEUE_ITEMS
        )
        self._worker: threading.Thread | None = None
        self._closed = False

    def _is_in_backoff(self, origin: str) -> bool:
        with self._lock:
            until = self._offline_until.get(origin, 0.0)
        return time.monotonic() < until

    def _mark_offline(self, origin: str) -> None:
        with self._lock:
            self._offline_until[origin] = time.monotonic() + self._backoff_seconds

    def _mark_online(self, origin: str) -> None:
        with self._lock:
            self._offline_until.pop(origin, None)

    def _handshake_on_connection(
        self,
        conn: http.client.HTTPConnection,
        host: str,
        port: int,
        auth_token: str,
        *,
        keep_alive: bool,
    ) -> tuple[bool, dict[str, Any] | None]:
        client_nonce = secrets.token_hex(16)
        encoded = json.dumps(
            {"clientNonce": client_nonce}, ensure_ascii=False, separators=(",", ":")
        ).encode("utf-8")
        headers = {
            "Host": f"{host}:{port}",
            "Content-Type": "application/json; charset=utf-8",
            "Content-Length": str(len(encoded)),
            "Connection": "keep-alive" if keep_alive else "close",
        }
        conn.request("POST", "/api/agents/hermes/handshake", body=encoded, headers=headers)
        resp = conn.getresponse()
        raw = resp.read()
        if resp.status != 200 or not raw:
            return False, None
        parsed = json.loads(raw.decode("utf-8", "replace"))
        if not isinstance(parsed, dict):
            return False, None
        if not verify_handshake_proof(auth_token, client_nonce, parsed):
            return False, None
        return True, parsed

    def verify_paired_service(
        self,
        loom_url: str | None,
        auth_token: str | None,
        *,
        timeout: float = _HANDSHAKE_TIMEOUT_SECONDS,
        respect_backoff: bool = True,
    ) -> tuple[bool, dict[str, Any] | None, str]:
        """Verify the paired local Context Loom service via HMAC-SHA256 challenge-response."""
        target = parse_loopback_target(loom_url)
        if target is None:
            return False, None, DEFAULT_LOOM_URL
        host, port, origin = target
        if not is_valid_auth_token(auth_token):
            return False, None, origin
        if respect_backoff and self._is_in_backoff(origin):
            return False, None, origin

        conn: http.client.HTTPConnection | None = None
        try:
            conn = http.client.HTTPConnection(host, port, timeout=timeout)
            ok, data = self._handshake_on_connection(
                conn, host, port, auth_token, keep_alive=False
            )
            if ok:
                self._mark_online(origin)
                return True, data, origin
            self._mark_offline(origin)
            return False, None, origin
        except Exception:
            self._mark_offline(origin)
            return False, None, origin
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass

    def _authenticated_post_json(
        self,
        loom_url: str | None,
        auth_token: str | None,
        path: str,
        body: bytes,
        *,
        timeout: float = 0.25,
        respect_backoff: bool = True,
    ) -> tuple[int, dict[str, Any] | None]:
        """Authenticate the paired server first, then POST *body* on the same TCP connection."""
        target = parse_loopback_target(loom_url)
        if target is None or not is_valid_auth_token(auth_token):
            return 0, None
        host, port, origin = target
        if respect_backoff and self._is_in_backoff(origin):
            return 0, None

        conn: http.client.HTTPConnection | None = None
        try:
            conn = http.client.HTTPConnection(host, port, timeout=timeout)
            verified, _ = self._handshake_on_connection(
                conn, host, port, auth_token, keep_alive=True
            )
            if not verified:
                self._mark_offline(origin)
                return 0, None

            req_nonce = secrets.token_hex(16)
            req_sig = sign_request(auth_token, "POST", path, req_nonce, body)
            headers: dict[str, str] = {
                "Host": f"{host}:{port}",
                "Content-Type": "application/json; charset=utf-8",
                "Content-Length": str(len(body)),
                "Connection": "close",
                _NONCE_HEADER: req_nonce,
                _REQUEST_AUTH_HEADER: req_sig,
            }
            conn.request("POST", path, body=body, headers=headers)
            resp = conn.getresponse()
            raw = resp.read()
            resp_sig = resp.getheader(_RESPONSE_AUTH_HEADER)
            if not verify_response(auth_token, path, req_nonce, raw, resp_sig):
                self._mark_offline(origin)
                return 0, None

            self._mark_online(origin)
            if not raw:
                return resp.status, None
            parsed = json.loads(raw.decode("utf-8", "replace"))
            return resp.status, parsed if isinstance(parsed, dict) else None
        except Exception:
            self._mark_offline(origin)
            return 0, None
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass

    def check_status(self, loom_url: str | None) -> tuple[bool, dict[str, Any] | None, str]:
        """Probe ``GET /api/status`` on loopback (no conversation data); returns ``(reachable, payload, origin)``."""
        target = parse_loopback_target(loom_url)
        if target is None:
            return False, None, DEFAULT_LOOM_URL
        host, port, origin = target
        conn: http.client.HTTPConnection | None = None
        try:
            conn = http.client.HTTPConnection(host, port, timeout=_STATUS_TIMEOUT_SECONDS)
            conn.request(
                "GET",
                "/api/status",
                headers={"Host": f"{host}:{port}", "Connection": "close"},
            )
            resp = conn.getresponse()
            raw = resp.read()
            if resp.status != 200 or not raw:
                return False, None, origin
            data = json.loads(raw.decode("utf-8", "replace"))
            ok = isinstance(data, dict) and data.get("service") == "context-loom"
            return ok, data if ok else None, origin
        except Exception:
            return False, None, origin
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass

    def rewrite_request(
        self,
        loom_url: str | None,
        payload: dict[str, Any],
        *,
        auth_token: str | None,
        timeout_ms: int = 1000,
    ) -> dict[str, Any] | None:
        """Synchronously ask an authenticated Context Loom server to apply active context-edit rules."""
        if not is_valid_auth_token(auth_token):
            return None
        try:
            encoded = json.dumps(
                to_plain_json(payload), ensure_ascii=False, separators=(",", ":")
            ).encode("utf-8")
        except Exception:
            return None
        timeout = max(0.05, min(2.0, timeout_ms / 1000.0))
        status, data = self._authenticated_post_json(
            loom_url,
            auth_token,
            "/api/agents/hermes/rewrite",
            encoded,
            timeout=timeout,
            respect_backoff=True,
        )
        if status == 200 and isinstance(data, dict):
            return data
        return None

    def _ensure_worker(self) -> None:
        with self._lock:
            if self._closed or (self._worker is not None and self._worker.is_alive()):
                return
            worker = threading.Thread(
                target=self._run_worker,
                name="context-loom-ingest",
                daemon=True,
            )
            self._worker = worker
            worker.start()

    def _run_worker(self) -> None:
        while True:
            item = self._queue.get()
            try:
                if item is None:
                    return
                origin, auth_token, encoded = item
                self._authenticated_post_json(
                    origin,
                    auth_token,
                    "/api/agents/hermes/ingest",
                    encoded,
                    timeout=_INGEST_TIMEOUT_SECONDS,
                    respect_backoff=True,
                )
            except Exception:
                pass
            finally:
                self._queue.task_done()

    def enqueue_ingest(
        self,
        loom_url: str | None,
        payload: dict[str, Any],
        *,
        auth_token: str | None,
    ) -> bool:
        """Queue an ingest payload for authenticated asynchronous loopback delivery. Never blocks or raises."""
        if not is_valid_auth_token(auth_token):
            return False
        target = parse_loopback_target(loom_url)
        if target is None:
            return False
        origin = target[2]
        if self._is_in_backoff(origin):
            return False
        with self._lock:
            if self._closed:
                return False
        try:
            encoded = json.dumps(
                to_plain_json(payload), ensure_ascii=False, separators=(",", ":")
            ).encode("utf-8")
        except Exception:
            return False
        self._ensure_worker()
        try:
            self._queue.put_nowait((origin, auth_token, encoded))
            return True
        except queue.Full:
            return False

    def flush(self, timeout_seconds: float = 1.5) -> None:
        """Best-effort drain for tests and clean plugin shutdown."""
        deadline = time.monotonic() + max(0.0, timeout_seconds)
        while self._queue.unfinished_tasks > 0 and time.monotonic() < deadline:
            time.sleep(0.01)

    def close(self) -> None:
        """Stop the background ingest worker cleanly on plugin unload."""
        with self._lock:
            if self._closed:
                return
            self._closed = True
            worker = self._worker
        if worker is not None and worker.is_alive():
            try:
                self._queue.put_nowait(None)
            except queue.Full:
                try:
                    self._queue.get_nowait()
                    self._queue.task_done()
                    self._queue.put_nowait(None)
                except Exception:
                    pass
            worker.join(timeout=1.0)
