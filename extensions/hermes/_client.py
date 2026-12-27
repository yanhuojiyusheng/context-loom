"""Loopback-only HTTP client and non-blocking ingest worker for Context Loom."""

from __future__ import annotations

import http.client
import json
import queue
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
    """Fail-open loopback HTTP transport to a locally running Context Loom server.

    - Strictly refuses non-loopback hosts (only ``127.0.0.1`` and ``localhost`` over HTTP).
    - Uses a short circuit-breaker backoff when Loom is offline so model turns pay ~0 ms overhead.
    - Runs ingest POSTs on a single bounded daemon worker thread that drains cleanly on unload.
    """

    def __init__(self, *, backoff_seconds: float = _OFFLINE_BACKOFF_SECONDS) -> None:
        self._backoff_seconds = backoff_seconds
        self._lock = threading.Lock()
        self._offline_until: dict[str, float] = {}
        self._queue: queue.Queue[tuple[str, bytes] | None] = queue.Queue(maxsize=_MAX_QUEUE_ITEMS)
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

    def _request_json(
        self,
        loom_url: str | None,
        method: str,
        path: str,
        *,
        body: bytes | None = None,
        timeout: float = 0.25,
        respect_backoff: bool = True,
    ) -> tuple[int, dict[str, Any] | None]:
        target = parse_loopback_target(loom_url)
        if target is None:
            return 0, None
        host, port, origin = target
        if respect_backoff and self._is_in_backoff(origin):
            return 0, None

        conn: http.client.HTTPConnection | None = None
        try:
            conn = http.client.HTTPConnection(host, port, timeout=timeout)
            headers: dict[str, str] = {"Host": f"{host}:{port}"}
            if body is not None:
                headers["Content-Type"] = "application/json; charset=utf-8"
                headers["Content-Length"] = str(len(body))
            conn.request(method, path, body=body, headers=headers)
            resp = conn.getresponse()
            raw = resp.read()
            status = resp.status
            self._mark_online(origin)
            if not raw:
                return status, None
            parsed = json.loads(raw.decode("utf-8", "replace"))
            return status, parsed if isinstance(parsed, dict) else None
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
        """Probe ``GET /api/status`` on loopback; returns ``(reachable, payload, origin)``."""
        target = parse_loopback_target(loom_url)
        if target is None:
            return False, None, DEFAULT_LOOM_URL
        origin = target[2]
        status, data = self._request_json(
            origin,
            "GET",
            "/api/status",
            timeout=_STATUS_TIMEOUT_SECONDS,
            respect_backoff=False,
        )
        ok = status == 200 and isinstance(data, dict) and data.get("service") == "context-loom"
        return ok, data if ok else None, origin

    def rewrite_request(
        self,
        loom_url: str | None,
        payload: dict[str, Any],
        *,
        timeout_ms: int = 1000,
    ) -> dict[str, Any] | None:
        """Synchronously ask Context Loom to apply active context-edit rules. Never raises."""
        try:
            encoded = json.dumps(
                to_plain_json(payload), ensure_ascii=False, separators=(",", ":")
            ).encode("utf-8")
        except Exception:
            return None
        timeout = max(0.05, min(2.0, timeout_ms / 1000.0))
        status, data = self._request_json(
            loom_url,
            "POST",
            "/api/agents/hermes/rewrite",
            body=encoded,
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
                origin, encoded = item
                self._request_json(
                    origin,
                    "POST",
                    "/api/agents/hermes/ingest",
                    body=encoded,
                    timeout=_INGEST_TIMEOUT_SECONDS,
                    respect_backoff=True,
                )
            except Exception:
                pass
            finally:
                self._queue.task_done()

    def enqueue_ingest(self, loom_url: str | None, payload: dict[str, Any]) -> bool:
        """Queue an ingest payload for asynchronous loopback delivery. Never blocks or raises."""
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
            self._queue.put_nowait((origin, encoded))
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
