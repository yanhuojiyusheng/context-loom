"""Context Loom plugin for Hermes Agent (hermes_sdk).

Captures Hermes LLM requests, responses, usage, auxiliary calls, and subagent lineage into a
locally running Context Loom server over loopback HTTP, and supports non-destructive context
editing via ``middleware.llm_request`` without mutating Hermes's ``state.db``.
"""

from __future__ import annotations

from collections.abc import Mapping
from datetime import datetime, timezone
from typing import Any
from urllib.parse import quote

from hermes_sdk import (
    CliArgument,
    CliContext,
    CliResult,
    CommandContext,
    HookContext,
    Plugin,
    SetupContext,
    model,
    session,
    subagent,
)
from hermes_sdk.hooks import (
    ApiFailed,
    ApiReceived,
    AuxFinished,
    AuxSending,
    ChildRequested,
    SessionClosing,
)
from hermes_sdk.middleware import MiddlewareContext, ModelRequest, ReplaceRequest, llm_request

from ._client import (
    DEFAULT_LOOM_URL,
    LoomLoopbackClient,
    is_loom_proxy_url,
    is_valid_auth_token,
    parse_loopback_target,
    to_plain_json,
)
from ._state import AttemptRecord, AuxAttemptRecord, CorrelationStore

plugin = Plugin()

# Exact set of visible model fields accepted by Hermes `middleware.ReplaceRequest` on direct/remote
# routes. Loopback proxy routes additionally allow `extra_headers` for local attribution tags.
_ALLOWED_MODEL_INPUT_KEYS = frozenset({
    "model",
    "messages",
    "input",
    "instructions",
    "system",
    "tools",
    "tool_choice",
    "parallel_tool_calls",
    "temperature",
    "top_p",
    "top_k",
    "stop",
    "stop_sequences",
    "max_tokens",
    "max_completion_tokens",
    "max_output_tokens",
    "stream",
    "stream_options",
    "response_format",
    "text",
    "reasoning",
    "reasoning_effort",
    "thinking",
    "seed",
    "frequency_penalty",
    "presence_penalty",
    "logit_bias",
    "logprobs",
    "top_logprobs",
    "n",
})


class _PluginRuntime:
    """Per-activation state shared by middleware, hooks, and commands."""

    def __init__(self) -> None:
        self.client = LoomLoopbackClient()
        self.store = CorrelationStore()

    def close(self) -> None:
        self.client.close()


_runtime: _PluginRuntime | None = None


def _get_runtime() -> _PluginRuntime:
    global _runtime
    if _runtime is None:
        _runtime = _PluginRuntime()
    return _runtime


@plugin.setup
def _setup(ctx: SetupContext) -> None:
    global _runtime
    previous = _runtime
    rt = _PluginRuntime()
    _runtime = rt
    if previous is not None:
        previous.close()

    def _cleanup() -> None:
        global _runtime
        rt.close()
        if _runtime is rt:
            _runtime = None

    ctx.on_cleanup(_cleanup)


# Top-level transport/credential keys that must never be forwarded to or persisted by Context Loom.
_STRIPPED_REQUEST_KEYS = frozenset({
    "extra_headers",
    "headers",
    "api_key",
    "authorization",
    "auth",
})


def _sanitize_request_for_loom(raw: Mapping[str, Any]) -> dict[str, Any]:
    return {
        key: value
        for key, value in raw.items()
        if str(key).lower() not in _STRIPPED_REQUEST_KEYS
    }


def _is_valid_routing_tag(value: object) -> bool:
    return isinstance(value, str) and bool(value) and value.isascii() and value.isprintable()


def _resolve_loom_url(services: Any) -> str:
    configured: str | None = None
    try:
        raw_configured = services.settings.get("loom_url", None)
        if isinstance(raw_configured, str) and raw_configured.strip():
            configured = raw_configured.strip()
    except Exception:
        configured = None
    # Explicit non-default config.yaml setting takes highest precedence; otherwise honor LOOM_URL
    # so the config_schema default does not shadow the optional_env override.
    if configured and configured != DEFAULT_LOOM_URL:
        return configured
    try:
        from_env = services.secrets.get("LOOM_URL")
    except Exception:
        from_env = None
    if isinstance(from_env, str) and from_env.strip():
        return from_env.strip()
    return configured or DEFAULT_LOOM_URL


def _resolve_auth_token(services: Any) -> str | None:
    try:
        raw = services.secrets.get("LOOM_AUTH_TOKEN")
    except Exception:
        return None
    if not isinstance(raw, str):
        return None
    cleaned = raw.strip()
    return cleaned if is_valid_auth_token(cleaned) else None


def _setting_bool(services: Any, key: str, default: bool) -> bool:
    try:
        value = services.settings.get(key, default)
    except Exception:
        return default
    return value if isinstance(value, bool) else default


def _setting_int(services: Any, key: str, default: int, *, low: int, high: int) -> int:
    try:
        value = services.settings.get(key, default)
    except Exception:
        return default
    if isinstance(value, bool) or not isinstance(value, int):
        return default
    return max(low, min(high, value))


def _iso_timestamp(epoch_seconds: int | float | None) -> str | None:
    if not isinstance(epoch_seconds, (int, float)) or epoch_seconds <= 0:
        return None
    try:
        return datetime.fromtimestamp(float(epoch_seconds), tz=timezone.utc).isoformat()
    except (OverflowError, OSError, ValueError):
        return None


def _session_cwd(ctx: Any) -> str | None:
    try:
        cwd = ctx.session.cwd
    except Exception:
        return None
    if cwd is None:
        return None
    text = str(cwd).strip()
    return text or None


def _normalize_assistant_message(raw: Any) -> list[dict[str, Any]]:
    if not isinstance(raw, Mapping):
        return []
    plain = to_plain_json(raw)
    if not isinstance(plain, dict):
        return []
    msg: dict[str, Any] = {"role": str(plain.get("role") or "assistant")}
    if "content" in plain:
        msg["content"] = plain.get("content")
    if isinstance(plain.get("tool_calls"), list) and plain["tool_calls"]:
        msg["tool_calls"] = list(plain["tool_calls"])
    reasoning = plain.get("reasoning_content") or plain.get("reasoning")
    if isinstance(reasoning, str) and reasoning:
        msg["reasoning_content"] = reasoning
    if isinstance(plain.get("reasoning_details"), list) and plain["reasoning_details"]:
        msg["reasoning_details"] = list(plain["reasoning_details"])
    return [msg]


def _extract_preview_messages(preview: Any) -> list[dict[str, Any]]:
    if not isinstance(preview, Mapping):
        return []
    assistant = preview.get("assistant_message")
    if isinstance(assistant, Mapping):
        return _normalize_assistant_message(assistant)
    return []


def _extract_request_from_preview(preview: Any, fallback_model: str | None) -> dict[str, Any] | None:
    if isinstance(preview, Mapping):
        body = preview.get("body")
        if isinstance(body, Mapping) and (
            isinstance(body.get("messages"), (list, tuple)) or "input" in body
        ):
            plain = to_plain_json(body)
            return plain if isinstance(plain, dict) else None
    if fallback_model:
        return {"model": fallback_model, "messages": []}
    return None


def _filter_allowed_model_fields(rewritten: Mapping[str, Any]) -> dict[str, Any]:
    return {
        key: value
        for key, value in rewritten.items()
        if key in _ALLOWED_MODEL_INPUT_KEYS
    }


@plugin.middleware(llm_request)
def _on_llm_request(
    ctx: MiddlewareContext,
    event: ModelRequest,
) -> ReplaceRequest | None:
    """Tag verified proxied loopback requests and apply opt-in Context Loom edits on direct routes."""
    try:
        rt = _get_runtime()
        auth_token = _resolve_auth_token(ctx.services)
        if not auth_token:
            return None

        session_id = str(event.session_id or "").strip()
        api_request_id = str(event.api_request_id or "").strip()
        loom_url = _resolve_loom_url(ctx.services)

        original_request_raw = to_plain_json(event.request)
        original_request = original_request_raw if isinstance(original_request_raw, dict) else {}
        sanitized_request = _sanitize_request_for_loom(original_request)
        cwd = _session_cwd(ctx)

        # When Hermes is already routed through Context Loom's local HTTP proxy
        # (for example via `loom wrap hermes` or a loopback `/proxy/@hermes/...` base URL),
        # verify the paired service first, then attach only Hermes-allowlisted owned local routing
        # tags and skip duplicate SDK ingest.
        if event.route_locality == "loopback" and is_loom_proxy_url(event.base_url, loom_url):
            verified, _, _ = rt.client.verify_paired_service(
                loom_url, auth_token, timeout=0.25, respect_backoff=True
            )
            if not verified:
                return None
            tags: dict[str, str] = {"x-context-loom-client": "hermes"}
            raw_session_id = getattr(event, "session_id", None)
            if _is_valid_routing_tag(raw_session_id):
                tags["x-context-loom-session-id"] = raw_session_id
            raw_turn_id = getattr(event, "turn_id", None)
            if _is_valid_routing_tag(raw_turn_id):
                tags["x-context-loom-turn-id"] = raw_turn_id
            raw_request_id = getattr(event, "api_request_id", None)
            if _is_valid_routing_tag(raw_request_id):
                tags["x-context-loom-request-id"] = raw_request_id
                tags["x-hermes-request-id"] = raw_request_id
            updated = _filter_allowed_model_fields(original_request)
            updated["extra_headers"] = tags
            replacement = ReplaceRequest(
                updated,
                source="context-loom",
                reason="attach local Context Loom attribution headers",
            )
            if session_id and api_request_id:
                rt.store.put_attempt(
                    AttemptRecord(
                        session_id=session_id,
                        api_request_id=api_request_id,
                        original_request=sanitized_request,
                        proxied=True,
                        api_mode=event.api_mode,
                        provider=event.provider,
                        model=event.model,
                        cwd=cwd,
                    )
                )
            return replacement

        record = AttemptRecord(
            session_id=session_id,
            api_request_id=api_request_id,
            original_request=sanitized_request,
            proxied=False,
            api_mode=event.api_mode,
            provider=event.provider,
            model=event.model,
            cwd=cwd,
        )

        # Opt-in only (disabled by default). When enabled, a paired and cryptographically verified
        # Context Loom server may return a ReplaceRequest that can replace outgoing messages,
        # system instructions (`system`/`instructions`), `model`, and `tools`/`tool_choice`.
        if session_id and _setting_bool(ctx.services, "enable_context_edit", False):
            timeout_ms = _setting_int(
                ctx.services, "rewrite_timeout_ms", 1000, low=50, high=2000
            )
            rewritten = rt.client.rewrite_request(
                loom_url,
                {
                    "sessionId": session_id,
                    **({"apiRequestId": api_request_id} if api_request_id else {}),
                    **({"apiMode": event.api_mode} if event.api_mode else {}),
                    **({"provider": event.provider} if event.provider else {}),
                    "request": sanitized_request,
                },
                auth_token=auth_token,
                timeout_ms=timeout_ms,
            )
            if isinstance(rewritten, dict):
                summary = rewritten.get("summary")
                if isinstance(summary, dict):
                    record.context_edit = summary
                if rewritten.get("changed") is True and isinstance(rewritten.get("request"), Mapping):
                    safe_request = _filter_allowed_model_fields(rewritten["request"])
                    if safe_request and (
                        isinstance(safe_request.get("messages"), list) or "input" in safe_request
                    ):
                        record.forwarded_request = safe_request
                        if session_id and api_request_id:
                            rt.store.put_attempt(record)
                        return ReplaceRequest(
                            safe_request,
                            source="context-loom",
                            reason="apply Context Loom session context edit",
                        )

        if session_id and api_request_id:
            rt.store.put_attempt(record)
        return None
    except Exception:
        # Strict fail-open: never disrupt Hermes model calls if Loom is offline, unverified, or errors.
        return None


@plugin.on(subagent.started)
def _on_subagent_started(ctx: HookContext, event: ChildRequested) -> None:
    try:
        child_id = str(event.child_session_id or "").strip()
        parent_id = str(event.parent_session_id or "").strip()
        if child_id and parent_id:
            _get_runtime().store.remember_subagent(
                child_id,
                parent_id,
                child_role=str(event.child_role) if event.child_role else None,
                child_goal=str(event.child_goal) if event.child_goal else None,
            )
    except Exception:
        pass


@plugin.on(model.request.finished)
def _on_request_finished(ctx: HookContext, event: ApiReceived) -> None:
    try:
        rt = _get_runtime()
        session_id = str(event.session_id or "").strip()
        api_request_id = str(event.api_request_id or "").strip()
        if not session_id:
            return
        attempt = rt.store.pop_attempt(session_id, api_request_id) if api_request_id else None
        if attempt is not None and attempt.proxied:
            return
        auth_token = _resolve_auth_token(ctx.services)
        if not auth_token:
            return

        original_request = (
            attempt.original_request
            if attempt is not None
            else _extract_request_from_preview(None, event.model or event.response_model)
        )
        if original_request is None:
            return

        sub_meta = rt.store.subagent_meta(session_id)
        messages = _normalize_assistant_message(event.assistant_message)
        if not messages:
            messages = _extract_preview_messages(event.response_preview)

        payload: dict[str, Any] = {
            "sessionId": session_id,
            **({"apiRequestId": api_request_id} if api_request_id else {}),
            **({"turnId": str(event.turn_id)} if event.turn_id else {}),
            **({"createdAt": ts} if (ts := _iso_timestamp(event.started_at)) else {}),
            **({"model": event.model} if event.model else {}),
            **({"responseModel": event.response_model} if event.response_model else {}),
            **({"provider": event.provider} if event.provider else {}),
            **({"apiMode": event.api_mode} if event.api_mode else {}),
            **({"cwd": cwd} if (cwd := (attempt.cwd if attempt else None) or _session_cwd(ctx)) else {}),
            **(
                {
                    "origin": "subagent",
                    "parentSession": sub_meta.parent_session_id,
                }
                if sub_meta is not None
                else {}
            ),
            "status": "complete",
            "httpStatus": 200,
            "request": original_request,
            **(
                {"forwardedRequest": attempt.forwarded_request}
                if attempt is not None and attempt.forwarded_request is not None
                else {}
            ),
            **(
                {"contextEdit": attempt.context_edit}
                if attempt is not None and attempt.context_edit is not None
                else {}
            ),
            "response": {
                "model": event.response_model or event.model,
                "finishReason": event.finish_reason,
                "messages": messages,
                "usage": dict(event.usage) if isinstance(event.usage, Mapping) else None,
                "complete": True,
            },
        }
        rt.client.enqueue_ingest(_resolve_loom_url(ctx.services), payload, auth_token=auth_token)
    except Exception:
        pass


@plugin.on(model.request.failed)
def _on_request_failed(ctx: HookContext, event: ApiFailed) -> None:
    try:
        rt = _get_runtime()
        session_id = str(event.session_id or "").strip()
        api_request_id = str(event.api_request_id or "").strip()
        if not session_id:
            return
        attempt = rt.store.pop_attempt(session_id, api_request_id) if api_request_id else None
        if attempt is not None and attempt.proxied:
            return
        auth_token = _resolve_auth_token(ctx.services)
        if not auth_token:
            return

        original_request = (
            attempt.original_request
            if attempt is not None
            else _extract_request_from_preview(event.request_preview, event.model)
        )
        if original_request is None:
            return

        sub_meta = rt.store.subagent_meta(session_id)
        error_msg = ""
        if isinstance(event.error, Mapping):
            err_type = str(event.error.get("type") or "").strip()
            err_text = str(event.error.get("message") or "").strip()
            error_msg = f"{err_type}: {err_text}".strip(": ") if (err_type or err_text) else ""
        if not error_msg:
            error_msg = str(event.reason or "Provider request failed")

        payload: dict[str, Any] = {
            "sessionId": session_id,
            **({"apiRequestId": api_request_id} if api_request_id else {}),
            **({"turnId": str(event.turn_id)} if event.turn_id else {}),
            **({"createdAt": ts} if (ts := _iso_timestamp(event.started_at)) else {}),
            **({"model": event.model} if event.model else {}),
            **({"provider": event.provider} if event.provider else {}),
            **({"apiMode": event.api_mode} if event.api_mode else {}),
            **({"cwd": cwd} if (cwd := (attempt.cwd if attempt else None) or _session_cwd(ctx)) else {}),
            **(
                {
                    "origin": "subagent",
                    "parentSession": sub_meta.parent_session_id,
                }
                if sub_meta is not None
                else {}
            ),
            "status": "error",
            "httpStatus": event.status_code if isinstance(event.status_code, int) else 500,
            "error": error_msg,
            "request": original_request,
            **(
                {"forwardedRequest": attempt.forwarded_request}
                if attempt is not None and attempt.forwarded_request is not None
                else {}
            ),
            **(
                {"contextEdit": attempt.context_edit}
                if attempt is not None and attempt.context_edit is not None
                else {}
            ),
            "response": {
                "model": event.model,
                "messages": [],
                "usage": None,
                "complete": False,
                "upstreamError": error_msg,
            },
        }
        rt.client.enqueue_ingest(_resolve_loom_url(ctx.services), payload, auth_token=auth_token)
    except Exception:
        pass


@plugin.on(model.auxiliary.started)
def _on_aux_started(ctx: HookContext, event: AuxSending) -> None:
    try:
        if not _setting_bool(ctx.services, "capture_auxiliary", True):
            return
        if not _resolve_auth_token(ctx.services):
            return
        session_id = str(event.session_id or "").strip()
        api_request_id = str(event.api_request_id or "").strip()
        if not session_id or not api_request_id:
            return
        request_body: dict[str, Any] = {
            **({"model": event.model} if event.model else {}),
            "messages": list(event.request_messages or []),
        }
        if event.system_prompt is not None:
            request_body["system"] = event.system_prompt
        if isinstance(event.max_tokens, int):
            request_body["max_tokens"] = event.max_tokens
        _get_runtime().store.put_aux(
            AuxAttemptRecord(
                session_id=session_id,
                api_request_id=api_request_id,
                aux_task=str(event.aux_task or "auxiliary"),
                request=request_body,
                api_mode=event.api_mode,
                provider=event.provider,
                model=event.model,
            )
        )
    except Exception:
        pass


@plugin.on(model.auxiliary.finished)
def _on_aux_finished(ctx: HookContext, event: AuxFinished) -> None:
    try:
        if not _setting_bool(ctx.services, "capture_auxiliary", True):
            return
        rt = _get_runtime()
        session_id = str(event.session_id or "").strip()
        api_request_id = str(event.api_request_id or "").strip()
        if not session_id:
            return
        aux = rt.store.pop_aux(session_id, api_request_id) if api_request_id else None
        if aux is None:
            return
        auth_token = _resolve_auth_token(ctx.services)
        if not auth_token:
            return
        failed_error = str(event.error or "").strip() or None
        messages = _extract_preview_messages(event.response_preview)
        payload: dict[str, Any] = {
            "sessionId": session_id,
            **({"apiRequestId": api_request_id} if api_request_id else {}),
            **({"createdAt": ts} if (ts := _iso_timestamp(event.started_at)) else {}),
            **({"model": event.model or aux.model} if (event.model or aux.model) else {}),
            **({"responseModel": event.response_model} if event.response_model else {}),
            **({"provider": event.provider or aux.provider} if (event.provider or aux.provider) else {}),
            **({"apiMode": event.api_mode or aux.api_mode} if (event.api_mode or aux.api_mode) else {}),
            "purpose": aux.aux_task,
            "status": "error" if failed_error else "complete",
            "httpStatus": 500 if failed_error else 200,
            **({"error": failed_error} if failed_error else {}),
            "request": aux.request,
            "response": {
                "model": event.response_model or event.model or aux.model,
                "finishReason": event.finish_reason,
                "messages": messages,
                "usage": dict(event.usage) if isinstance(event.usage, Mapping) else None,
                "complete": failed_error is None,
                **({"upstreamError": failed_error} if failed_error else {}),
            },
        }
        rt.client.enqueue_ingest(_resolve_loom_url(ctx.services), payload, auth_token=auth_token)
    except Exception:
        pass


@plugin.on(session.close)
def _on_session_close(ctx: HookContext, event: SessionClosing) -> None:
    try:
        rt = _get_runtime()
        session_id = str(event.session_id or "").strip()
        if session_id:
            rt.store.drop_session(session_id)
        rt.client.flush(1.0)
    except Exception:
        pass


def _format_status_report(
    services: Any,
    session_id: str | None = None,
    *,
    url_override: str | None = None,
) -> tuple[bool, str]:
    loom_url = url_override.strip() if isinstance(url_override, str) and url_override.strip() else _resolve_loom_url(services)
    target = parse_loopback_target(loom_url)
    if target is None:
        return (
            False,
            f"Context Loom URL {loom_url!r} is not a local loopback HTTP URL "
            f"(expected http://127.0.0.1:<port> or http://localhost:<port>).",
        )
    rt = _get_runtime()
    auth_token = _resolve_auth_token(services)
    reachable, status_data, origin = rt.client.check_status(loom_url)
    edit_enabled = _setting_bool(services, "enable_context_edit", False)
    aux_enabled = _setting_bool(services, "capture_auxiliary", True)
    edit_label = (
        "on (opt-in; can replace system instructions, model, and tools)"
        if edit_enabled
        else "off (opt-in)"
    )

    if not reachable:
        lines = [
            f"Context Loom: not running at {origin}",
            f"Pairing: {'configured' if auth_token else 'not paired'}",
            f"Context editing: {edit_label} | Auxiliary calls: {'on' if aux_enabled else 'off'}",
            "Start Context Loom locally with `loom` (or `npx context-loom`), then continue chatting.",
            "Hermes calls stay unaffected while Context Loom is offline or unverified.",
        ]
        if not auth_token:
            lines.append("Run `loom pair hermes` and `hermes loom --pair <token>` to pair.")
        return False, "\n".join(lines)

    caps = status_data.get("capabilities", []) if isinstance(status_data, dict) else []
    auth_supported = isinstance(caps, list) and "hermes-auth-v1" in caps
    ingest_ready = isinstance(caps, list) and "hermes-ingest-v1" in caps
    ui_url = f"{origin}/?session={quote(str(session_id), safe='')}" if session_id else origin

    if not auth_token:
        lines = [
            f"Context Loom: running at {origin}, but not paired (capture and editing skipped)",
            f"Web UI: {ui_url}",
            f"Context editing: {edit_label} | Auxiliary calls: {'on' if aux_enabled else 'off'}",
            "Run `loom pair hermes` to print the pairing token, then run `hermes loom --pair <token>`.",
        ]
        return False, "\n".join(lines)

    verified, _, _ = rt.client.verify_paired_service(
        origin, auth_token, respect_backoff=False
    )
    if verified:
        lines = [
            f"Context Loom: connected and verified ({origin})",
            f"Web UI: {ui_url}",
            f"Context editing: {edit_label} | Auxiliary calls: {'on' if aux_enabled else 'off'}",
        ]
        if not ingest_ready:
            lines.append("Note: upgrade Context Loom to a version with hermes-ingest-v1 support.")
        return True, "\n".join(lines)

    lines = [
        f"Context Loom: service verification FAILED at {origin} (capture and editing skipped)",
        f"Context editing: {edit_label} | Auxiliary calls: {'on' if aux_enabled else 'off'}",
    ]
    if not auth_supported:
        lines.append("Upgrade Context Loom to a version with hermes-auth-v1 support.")
    else:
        lines.append(
            "Pairing token mismatch or unverified listener on this port. "
            "Re-pair with `loom pair hermes` and `hermes loom --pair <token>`."
        )
    return False, "\n".join(lines)


@plugin.command(
    "loom",
    description="Check local Context Loom connection status, pairing state, and Web UI link.",
)
def _cmd_loom(ctx: CommandContext, raw_args: str) -> str:
    del raw_args
    _, text = _format_status_report(ctx.services, ctx.session_id or None)
    return text


def _parse_bool_toggle(raw: str) -> bool | None:
    normalized = raw.strip().lower()
    if normalized in ("on", "true", "1", "enable", "enabled"):
        return True
    if normalized in ("off", "false", "0", "disable", "disabled"):
        return False
    return None


@plugin.cli_command(
    "loom",
    description="Check Context Loom status, pair LOOM_AUTH_TOKEN, or toggle opt-in context editing.",
    arguments=(
        CliArgument(
            "--url",
            help="Override the local Context Loom loopback URL for this check.",
        ),
        CliArgument(
            "--pair",
            help="Save the local Context Loom pairing secret (LOOM_AUTH_TOKEN) via Hermes secrets.",
        ),
        CliArgument(
            "--context-edit",
            help="Enable or disable opt-in context editing ('on' or 'off').",
        ),
    ),
)
def _cli_loom(ctx: CliContext, args: Mapping[str, Any]) -> CliResult:
    override = args.get("url")
    url_override = override.strip() if isinstance(override, str) and override.strip() else None

    pair_arg = args.get("pair")
    if isinstance(pair_arg, str) and pair_arg.strip():
        token = pair_arg.strip()
        if not is_valid_auth_token(token):
            return CliResult(
                "Invalid pairing token: expected 16-256 printable ASCII characters with no whitespace.",
                status=1,
            )
        try:
            ctx.services.secrets.set("LOOM_AUTH_TOKEN", token)
        except Exception as exc:
            return CliResult(f"Failed to save LOOM_AUTH_TOKEN: {exc}", status=1)
        loom_url = url_override or _resolve_loom_url(ctx.services)
        reachable, _, origin = _get_runtime().client.check_status(loom_url)
        if not reachable:
            return CliResult(
                f"Saved LOOM_AUTH_TOKEN in Hermes secrets. Context Loom is not currently running at {origin}; "
                "start it with `loom` and verify with `hermes loom`.",
                status=0,
            )
        verified, _, _ = _get_runtime().client.verify_paired_service(
            origin, token, respect_backoff=False
        )
        if verified:
            return CliResult(
                f"Paired and verified local Context Loom service at {origin}.",
                status=0,
            )
        return CliResult(
            f"Saved LOOM_AUTH_TOKEN, but verification against {origin} failed. "
            "Check that the token matches `loom pair hermes`.",
            status=1,
        )

    edit_arg = args.get("context_edit")
    if edit_arg is None:
        edit_arg = args.get("context-edit")
    if isinstance(edit_arg, str) and edit_arg.strip():
        enabled = _parse_bool_toggle(edit_arg)
        if enabled is None:
            return CliResult(
                "Invalid --context-edit value: expected 'on' or 'off'.",
                status=1,
            )
        try:
            ctx.services.settings.set("enable_context_edit", enabled)
        except Exception as exc:
            return CliResult(f"Failed to update enable_context_edit: {exc}", status=1)
        if enabled:
            return CliResult(
                "Context Loom opt-in context editing is now ON. When paired and verified, "
                "Context Loom may replace outgoing messages, system instructions, model, and tools "
                "before dispatch without modifying Hermes state.db.",
                status=0,
            )
        return CliResult(
            "Context Loom opt-in context editing is now OFF (capture only when paired).",
            status=0,
        )

    ok, text = _format_status_report(ctx.services, url_override=url_override)
    return CliResult(text, status=0 if ok else 1)
