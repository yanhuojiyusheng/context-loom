import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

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

test('Hermes /loom session link uses an encoded ?session= query parameter', async (t) => {
  const python = await detectPython3();
  if (!python) {
    t.skip('Python 3.10+ is not available on this host');
    return;
  }

  const pluginDir = fileURLToPath(new URL('../extensions/hermes', import.meta.url));
  const script = `
import importlib.util, sys, types
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit

plugin_dir = Path(sys.argv[1])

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

origin = "http://127.0.0.1:18900"
pkg._get_runtime().client.check_status = lambda _url: (
    True,
    {"capabilities": ["hermes-ingest-v1"]},
    origin,
)
services = SimpleNamespace(settings={"loom_url": origin}, secrets={})
session_id = "sess" + chr(47) + "with space" + chr(38) + "x=1"

try:
    ctx = SimpleNamespace(services=services, session_id=session_id)
    text = pkg._cmd_loom(ctx, "")
    lines = [line for line in text.splitlines() if line.startswith("Web UI: ")]
    assert len(lines) == 1, f"missing Web UI line: {text!r}"
    url = lines[0][len("Web UI: "):]

    parsed = urlsplit(url)
    assert parsed.scheme == "http" and parsed.netloc == "127.0.0.1:18900", url
    assert parsed.path == "/", url
    assert parsed.fragment == "", f"unexpected fragment in {url!r}"
    assert parse_qs(parsed.query).get("session") == [session_id], f"session query mismatch: {url!r}"
    from urllib.parse import quote
    assert url == f"{origin}/?session={quote(session_id, safe='')}", url

    no_session_ctx = SimpleNamespace(services=services, session_id=None)
    no_session_text = pkg._cmd_loom(no_session_ctx, "")
    assert f"Web UI: {origin}\\n" in no_session_text, no_session_text
finally:
    pkg._get_runtime().close()
print("PY_R1_03_OK")
`;
  const { stdout } = await execFileAsync(python, ['-B', '-c', script, pluginDir], {
    timeout: 15000,
  });
  assert.match(stdout, /PY_R1_03_OK/);
});
