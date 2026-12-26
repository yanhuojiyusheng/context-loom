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
  } finally {
    await close(loom);
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});
