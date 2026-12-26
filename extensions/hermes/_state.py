"""Bounded in-memory correlation state for in-flight Hermes model attempts."""

from __future__ import annotations

from collections import OrderedDict
from dataclasses import dataclass
import threading
from typing import Any

_MAX_INFLIGHT = 256
_MAX_AUX_INFLIGHT = 128
_MAX_SUBAGENTS = 512


@dataclass(slots=True)
class AttemptRecord:
    session_id: str
    api_request_id: str
    original_request: dict[str, Any]
    forwarded_request: dict[str, Any] | None = None
    context_edit: dict[str, Any] | None = None
    proxied: bool = False
    api_mode: str | None = None
    provider: str | None = None
    model: str | None = None
    cwd: str | None = None


@dataclass(slots=True)
class AuxAttemptRecord:
    session_id: str
    api_request_id: str
    aux_task: str
    request: dict[str, Any]
    api_mode: str | None = None
    provider: str | None = None
    model: str | None = None


@dataclass(slots=True)
class SubagentMeta:
    parent_session_id: str
    child_role: str | None = None
    child_goal: str | None = None


class CorrelationStore:
    """Thread-safe, bounded LRU correlation between middleware/start hooks and finish/error hooks."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._attempts: OrderedDict[tuple[str, str], AttemptRecord] = OrderedDict()
        self._aux: OrderedDict[tuple[str, str], AuxAttemptRecord] = OrderedDict()
        self._subagents: OrderedDict[str, SubagentMeta] = OrderedDict()

    def put_attempt(self, record: AttemptRecord) -> None:
        key = (record.session_id, record.api_request_id)
        with self._lock:
            self._attempts.pop(key, None)
            self._attempts[key] = record
            while len(self._attempts) > _MAX_INFLIGHT:
                self._attempts.popitem(last=False)

    def pop_attempt(self, session_id: str, api_request_id: str) -> AttemptRecord | None:
        key = (session_id, api_request_id)
        with self._lock:
            return self._attempts.pop(key, None)

    def put_aux(self, record: AuxAttemptRecord) -> None:
        key = (record.session_id, record.api_request_id)
        with self._lock:
            self._aux.pop(key, None)
            self._aux[key] = record
            while len(self._aux) > _MAX_AUX_INFLIGHT:
                self._aux.popitem(last=False)

    def pop_aux(self, session_id: str, api_request_id: str) -> AuxAttemptRecord | None:
        key = (session_id, api_request_id)
        with self._lock:
            return self._aux.pop(key, None)

    def remember_subagent(
        self,
        child_session_id: str,
        parent_session_id: str,
        *,
        child_role: str | None = None,
        child_goal: str | None = None,
    ) -> None:
        if not child_session_id or not parent_session_id:
            return
        with self._lock:
            self._subagents.pop(child_session_id, None)
            self._subagents[child_session_id] = SubagentMeta(
                parent_session_id=parent_session_id,
                child_role=child_role,
                child_goal=child_goal,
            )
            while len(self._subagents) > _MAX_SUBAGENTS:
                self._subagents.popitem(last=False)

    def subagent_meta(self, session_id: str) -> SubagentMeta | None:
        with self._lock:
            return self._subagents.get(session_id)

    def drop_session(self, session_id: str) -> None:
        if not session_id:
            return
        with self._lock:
            for key in [k for k in self._attempts if k[0] == session_id]:
                self._attempts.pop(key, None)
            for key in [k for k in self._aux if k[0] == session_id]:
                self._aux.pop(key, None)
            self._subagents.pop(session_id, None)
