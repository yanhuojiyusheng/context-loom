import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { AsyncStorage } from '../src/async-storage.ts';
import { projectRoot } from '../src/runtime-paths.ts';
import { createLoomServer } from '../src/server.ts';

const execFileAsync = promisify(execFile);

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  if ('shutdown' in server && typeof server.shutdown === 'function') await server.shutdown();
}

async function detectPython3(): Promise<string | null> {
  for (const candidate of process.platform === 'win32'
    ? ['python', 'python3']
    : ['python3', 'python']) {
    try {
      const { stdout } = await execFileAsync(candidate, ['--version'], { timeout: 5000 });
      if (/Python 3\.(?:1[0-9]|[2-9]\d)/u.test(stdout)) return candidate;
    } catch {
      // Try next binary name.
    }
  }
  return null;
}

test('extensions/hermes manifest and package layout meet Hermes Plugin Catalog requirements', () => {
  const pluginDir = join(projectRoot, 'extensions', 'hermes');
  const manifestPath = join(pluginDir, 'plugin.yaml');
  const entryPath = join(pluginDir, '__init__.py');
  const readmePath = join(pluginDir, 'README.md');
  assert.equal(existsSync(manifestPath), true);
  assert.equal(existsSync(entryPath), true);
  assert.equal(existsSync(readmePath), true);

  const manifest = readFileSync(manifestPath, 'utf8');
  const pkg = JSON.parse(readFileSync(join(projectRoot, 'package.json'), 'utf8')) as {
    version: string;
  };
  assert.match(manifest, /^name:\s*context-loom$/m);
  assert.match(manifest, /^license:\s*MITNC-1\.0$/m);
  assert.match(manifest, new RegExp(`^version:\\s*"${pkg.version.replaceAll('.', '\\.')}"$`, 'm'));
  assert.match(manifest, /^requires_hermes:\s*">=1\.1\.0"$/m);
  assert.match(manifest, /^provides_middleware:\s*\n\s*-\s*llm_request$/m);
  assert.match(manifest, /post_api_request/);
  assert.match(manifest, /api_request_error/);
  assert.match(manifest, /pre_auxiliary_call/);
  assert.match(manifest, /post_auxiliary_call/);
  assert.match(manifest, /subagent_start/);
  assert.match(manifest, /on_session_finalize/);

  const entry = readFileSync(entryPath, 'utf8');
  assert.match(entry, /plugin\s*=\s*Plugin\(\)/);
  assert.doesNotMatch(entry, /^def\s+register\s*\(/m);
});

test('extensions/hermes loopback client enforces loopback-only URLs and talks to Context Loom server', async (t) => {
  const python = await detectPython3();
  if (!python) {
    t.skip('Python 3.10+ is not available on this host');
    return;
  }

  const dir = await mkdtemp(join(tmpdir(), 'loom-hermes-py-client-'));
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  const loom = createLoomServer({ storage, dataDir: dir, piRoots: [], dshRoots: [] });

  try {
    await storage.waitUntilReady();
    const loomBase = await listen(loom);
    const pluginDir = join(projectRoot, 'extensions', 'hermes');
    const script = `
import json, sys
from types import MappingProxyType
sys.path.insert(0, sys.argv[1])
from _client import LoomLoopbackClient, is_loom_proxy_url, parse_loopback_target, to_plain_json
from _state import AttemptRecord, CorrelationStore

loom_url = sys.argv[2]

# 0. Frozen Hermes SDK MappingProxyType / tuple values serialize cleanly to plain JSON.
frozen = MappingProxyType({
    "role": "assistant",
    "tool_calls": (MappingProxyType({"id": "c1", "name": "terminal"}),),
})
plain = to_plain_json(frozen)
assert json.loads(json.dumps(plain)) == {
    "role": "assistant",
    "tool_calls": [{"id": "c1", "name": "terminal"}],
}

# 1. Non-loopback and non-HTTP URLs must be rejected.
assert parse_loopback_target("https://example.com") is None
assert parse_loopback_target("http://192.168.1.10:18900") is None
assert parse_loopback_target("http://user:pass@127.0.0.1:18900") is None
assert parse_loopback_target(loom_url) is not None
assert is_loom_proxy_url(f"{loom_url}/proxy/@hermes/https%3A%2F%2Fapi.openai.com%2Fv1", loom_url) is True
assert is_loom_proxy_url("https://api.openai.com/v1", loom_url) is False

# 2. Talk to real Context Loom server over loopback.
client = LoomLoopbackClient(backoff_seconds=0.1)
try:
    ok, status, origin = client.check_status(loom_url)
    assert ok is True, f"status failed: {status}"
    assert "hermes-ingest-v1" in status.get("capabilities", [])

    req_body = {
        "model": "gpt-4o",
        "messages": [{"role": "user", "content": "Hello from Python client test"}],
    }
    rewrite = client.rewrite_request(loom_url, {"sessionId": "py-hermes-1", "apiRequestId": "py-req-1", "request": req_body}, timeout_ms=2000)
    assert rewrite == {"changed": False}, f"unexpected rewrite: {rewrite}"

    queued = client.enqueue_ingest(loom_url, {
        "sessionId": "py-hermes-1",
        "apiRequestId": "py-req-1",
        "provider": "openrouter",
        "apiMode": "chat_completions",
        "model": "gpt-4o",
        "request": req_body,
        "response": {
            "model": "gpt-4o",
            "messages": [{"role": "assistant", "content": "Hi back from Hermes"}],
            "usage": {"input_tokens": 50, "output_tokens": 12, "cache_read_tokens": 20},
            "complete": True,
        },
    })
    assert queued is True
    client.flush(3.0)

    # 3. Correlation store tracks subagent lineage & attempt lifecycle.
    store = CorrelationStore()
    store.remember_subagent("child-1", "parent-1", child_role="reviewer")
    assert store.subagent_meta("child-1").parent_session_id == "parent-1"
    store.put_attempt(AttemptRecord(session_id="s1", api_request_id="r1", original_request=req_body))
    assert store.pop_attempt("s1", "r1") is not None
    assert store.pop_attempt("s1", "r1") is None
    store.drop_session("child-1")
    assert store.subagent_meta("child-1") is None
finally:
    client.close()
print("PY_CLIENT_OK")
`;
    const { stdout } = await execFileAsync(python, ['-B', '-c', script, pluginDir, loomBase], {
      timeout: 15_000,
    });
    assert.match(stdout, /PY_CLIENT_OK/);

    // Verify the ingested record landed in Context Loom's SQLite database.
    const deadline = Date.now() + 10_000;
    let found = false;
    while (Date.now() < deadline) {
      const res = await fetch(`${loomBase}/api/requests?session=py-hermes-1`);
      assert.equal(res.status, 200);
      const list = (await res.json()) as Array<{ client?: string; state?: string }>;
      if (list.length === 1 && list[0]?.client === 'hermes' && list[0]?.state === 'complete') {
        found = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(found, true, 'Python client ingest should commit record to Context Loom');

    // 4. Exercise extensions/hermes/__init__.py middleware/config/CLI logic with a stubbed hermes_sdk.
    const pluginScript = `
import importlib.util, sys, types
from pathlib import Path
from types import SimpleNamespace

plugin_dir = Path(sys.argv[1])
loom_url = sys.argv[2]

# Build minimal hermes_sdk stubs so extensions/hermes/__init__.py can be imported cleanly.
sdk = types.ModuleType("hermes_sdk")
hooks_mod = types.ModuleType("hermes_sdk.hooks")
mw_mod = types.ModuleType("hermes_sdk.middleware")

class Plugin:
    def setup(self, fn): return fn
    def middleware(self, _target): return lambda fn: fn
    def on(self, _target): return lambda fn: fn
    def command(self, *_a, **_kw): return lambda fn: fn
    def cli_command(self, *_a, **_kw): return lambda fn: fn

class CliArgument:
    def __init__(self, *a, **kw): pass

class CliResult:
    def __init__(self, text, status=0):
        self.text = text
        self.status = status

class ReplaceRequest:
    def __init__(self, request, *, source="", reason=""):
        self.request = request
        self.source = source
        self.reason = reason

for name in ("CliContext", "CommandContext", "HookContext", "SetupContext"):
    setattr(sdk, name, object)
sdk.Plugin = Plugin
sdk.CliArgument = CliArgument
sdk.CliResult = CliResult
sdk.model = SimpleNamespace(
    request=SimpleNamespace(finished="fin", failed="fail"),
    auxiliary=SimpleNamespace(started="aux_s", finished="aux_f"),
)
sdk.session = SimpleNamespace(close="close")
sdk.subagent = SimpleNamespace(started="sub_s")
for name in ("ApiFailed", "ApiReceived", "AuxFinished", "AuxSending", "ChildRequested", "SessionClosing"):
    setattr(hooks_mod, name, object)
mw_mod.MiddlewareContext = object
mw_mod.ModelRequest = object
mw_mod.ReplaceRequest = ReplaceRequest
mw_mod.llm_request = "llm_request"

sys.modules["hermes_sdk"] = sdk
sys.modules["hermes_sdk.hooks"] = hooks_mod
sys.modules["hermes_sdk.middleware"] = mw_mod

pkg_spec = importlib.util.spec_from_file_location(
    "context_loom_hermes_pkg",
    plugin_dir / "__init__.py",
    submodule_search_locations=[str(plugin_dir)],
)
pkg = importlib.util.module_from_spec(pkg_spec)
sys.modules["context_loom_hermes_pkg"] = pkg
pkg_spec.loader.exec_module(pkg)

try:
    # A. _resolve_loom_url: schema default does not shadow LOOM_URL env var, while explicit custom setting wins.
    svc_default = SimpleNamespace(
        settings={"loom_url": "http://127.0.0.1:18900"},
        secrets={"LOOM_URL": loom_url},
    )
    assert pkg._resolve_loom_url(svc_default) == loom_url

    svc_explicit = SimpleNamespace(
        settings={"loom_url": "http://127.0.0.1:19999"},
        secrets={"LOOM_URL": loom_url},
    )
    assert pkg._resolve_loom_url(svc_explicit) == "http://127.0.0.1:19999"

    # B. Proxy route tags ONLY Hermes-allowlisted local routing headers and model fields,
    #    and passes Hermes's strict _replace_input / _routing_headers acceptance rules.
    import re
    rt = pkg._get_runtime()
    rt.store.remember_subagent("child-sess", "parent-sess", child_role="auditor")
    proxy_ctx = SimpleNamespace(
        services=SimpleNamespace(settings={"loom_url": loom_url}, secrets={}),
        session=SimpleNamespace(cwd="/workspace/hermes-proj"),
    )
    proxy_event = SimpleNamespace(
        session_id="child-sess",
        turn_id="turn-9",
        api_request_id="req-proxy-1",
        route_locality="loopback",
        base_url=f"{loom_url}/proxy/@hermes/https%3A%2F%2Fapi.openai.com%2Fv1",
        api_mode="chat_completions",
        provider="openai",
        model="gpt-4o",
        request={
            "model": "gpt-4o",
            "messages": [{"role": "user", "content": "hi"}],
            "extra_headers": {"x-custom": "1"},
            "api_key": "sk-secret",
        },
    )
    replaced = pkg._on_llm_request(proxy_ctx, proxy_event)
    assert replaced is not None
    assert "api_key" not in replaced.request
    hdrs = replaced.request["extra_headers"]
    assert hdrs == {
        "x-context-loom-client": "hermes",
        "x-context-loom-session-id": "child-sess",
        "x-context-loom-turn-id": "turn-9",
        "x-context-loom-request-id": "req-proxy-1",
        "x-hermes-request-id": "req-proxy-1",
    }

    # Mirror Hermes hermes_cli/middleware.py _routing_headers + _replace_input acceptance check.
    def hermes_accept_replace_input(current, replacement, route, namespace="context-loom"):
        edits = dict(replacement)
        private = {k: v for k, v in current.items() if k not in pkg._ALLOWED_MODEL_INPUT_KEYS}
        if route is not None and "extra_headers" in edits:
            additions = edits.pop("extra_headers")
            assert route.base_url and isinstance(additions, dict)
            existing = dict(private.get("extra_headers") or {})
            merged = dict(existing)
            reserved = {name.lower() for name in existing}
            owned = {
                f"x-{namespace}-{key}": value
                for key, value in (
                    ("client", "hermes"),
                    ("session", route.session_id),
                    ("session-id", route.session_id),
                    ("turn", route.turn_id),
                    ("turn-id", route.turn_id),
                    ("request-id", route.api_request_id),
                )
            }
            for name, value in additions.items():
                assert isinstance(name, str) and isinstance(value, str) and value.isascii() and value.isprintable()
                lower = name.lower()
                if lower in owned:
                    assert value and owned[lower] == value, f"mismatch for {name}"
                    merged = {k: v for k, v in merged.items() if k.lower() != lower}
                    merged[name] = value
                    continue
                if name == "x-initiator":
                    valid = value in ("user", "agent")
                elif name == "x-hermes-request-id":
                    valid = value == route.api_request_id
                elif re.fullmatch(r"x-[a-z0-9-]+-client", name):
                    valid = value == "hermes"
                elif re.fullmatch(r"x-[a-z0-9-]+-session-id", name):
                    valid = value == route.session_id
                else:
                    valid = False
                assert valid, f"Unsupported local routing tag: {name}"
                if name not in reserved:
                    merged[name] = value
            private["extra_headers"] = merged
        disallowed = edits.keys() - pkg._ALLOWED_MODEL_INPUT_KEYS
        assert not disallowed, f"Unsupported model request field: {disallowed}"
        return private | edits

    accepted = hermes_accept_replace_input(proxy_event.request, replaced.request, proxy_event)
    assert accepted["extra_headers"]["x-custom"] == "1"
    assert accepted["extra_headers"]["x-context-loom-client"] == "hermes"
    assert accepted["extra_headers"]["x-context-loom-session-id"] == "child-sess"
    assert accepted["extra_headers"]["x-context-loom-turn-id"] == "turn-9"
    assert accepted["extra_headers"]["x-context-loom-request-id"] == "req-proxy-1"
    assert accepted["extra_headers"]["x-hermes-request-id"] == "req-proxy-1"
    assert accepted["api_key"] == "sk-secret"

    stored_proxy = rt.store.pop_attempt("child-sess", "req-proxy-1")
    assert stored_proxy is not None and stored_proxy.proxied is True
    assert "extra_headers" not in stored_proxy.original_request
    assert "api_key" not in stored_proxy.original_request

    # C. Direct route preserves rewrite summary even when changed=False and strips secrets before storing.
    orig_rewrite = rt.client.rewrite_request
    rt.client.rewrite_request = lambda *_a, **_kw: {
        "changed": False,
        "summary": {"appliedRevision": 2, "changed": False, "unmatchedOps": 1},
    }
    try:
        direct_event = SimpleNamespace(
            session_id="direct-sess",
            api_request_id="req-direct-1",
            route_locality="remote",
            base_url="https://api.openai.com/v1",
            api_mode="chat_completions",
            provider="openai",
            model="gpt-4o",
            request={
                "model": "gpt-4o",
                "messages": [{"role": "user", "content": "hello"}],
                "extra_headers": {"authorization": "Bearer sk-live"},
            },
        )
        res = pkg._on_llm_request(proxy_ctx, direct_event)
        assert res is None
        attempt = rt.store.pop_attempt("direct-sess", "req-direct-1")
        assert attempt is not None
        assert attempt.context_edit == {"appliedRevision": 2, "changed": False, "unmatchedOps": 1}
        assert "extra_headers" not in attempt.original_request
    finally:
        rt.client.rewrite_request = orig_rewrite

    # D. _cli_loom --url prints full report including Web UI URL.
    cli_res = pkg._cli_loom(proxy_ctx, {"url": loom_url})
    assert cli_res.status == 0
    assert f"Web UI: {loom_url}" in cli_res.text
finally:
    pkg._get_runtime().close()
print("PY_PLUGIN_OK")
`;
    const { stdout: pluginOut } = await execFileAsync(
      python,
      ['-B', '-c', pluginScript, pluginDir, loomBase],
      { timeout: 15_000 },
    );
    assert.match(pluginOut, /PY_PLUGIN_OK/);
  } finally {
    await close(loom);
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});
