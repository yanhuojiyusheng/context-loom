import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { detectCodexIntegration, toggleAgentIntegration } from '../src/agent-integrations.ts';
import { parseCodexConfigRouting } from '../src/codex-config.ts';

function makeTempDir(prefix = 'loom-r1-05-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('Codex connect/disconnect keeps managed keys out of [[array-of-tables]] and round-trips TOML', async () => {
  const root = makeTempDir();
  try {
    const emptyBin = join(root, 'empty-bin');
    mkdirSync(emptyBin, { recursive: true });
    const codexHome = join(root, '.codex');
    mkdirSync(codexHome, { recursive: true });

    const original = [
      'model = "gpt-5.3-codex"',
      '',
      '[[skills.config]]',
      'path = "/tmp/skill-a"',
      'enabled = true',
      '',
    ].join('\n');
    writeFileSync(join(codexHome, 'config.toml'), original, 'utf8');

    const connected = await toggleAgentIntegration(
      { agent: 'codex', enabled: true },
      {
        env: { PATH: emptyBin },
        codexHomeDir: codexHome,
        loomBaseUrl: 'http://127.0.0.1:18900',
        projectRootDir: root,
      },
    );
    assert.equal(connected.agent.connected, true);

    const connectedToml = readFileSync(join(codexHome, 'config.toml'), 'utf8');
    const arrayHeaderIndex = connectedToml.indexOf('[[skills.config]]');
    assert.ok(arrayHeaderIndex >= 0, 'array-of-tables header should be preserved');
    const topLevelKeyIndex = connectedToml.indexOf('openai_base_url =');
    assert.ok(topLevelKeyIndex >= 0, 'openai_base_url should be written');
    assert.ok(
      topLevelKeyIndex < arrayHeaderIndex,
      'openai_base_url must be written to the top-level table before [[skills.config]]',
    );

    const routing = parseCodexConfigRouting(connectedToml);
    assert.equal(
      routing.openaiBaseUrl,
      'http://127.0.0.1:18900/proxy/@codex/https%3A%2F%2Fapi.openai.com%2Fv1',
    );
    assert.equal(routing.features.responsesWebsockets, false);
    assert.equal(routing.features.responsesWebsocketsV2, false);

    const disconnected = await toggleAgentIntegration(
      { agent: 'codex', enabled: false },
      { env: { PATH: emptyBin }, codexHomeDir: codexHome },
    );
    assert.equal(disconnected.agent.connected, false);
    assert.equal(existsSync(join(codexHome, 'hooks.json')), false);
    assert.equal(readFileSync(join(codexHome, 'config.toml'), 'utf8'), original);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Codex connect keeps [features] keys before a trailing [[array-of-tables]]', async () => {
  const root = makeTempDir();
  try {
    const emptyBin = join(root, 'empty-bin');
    mkdirSync(emptyBin, { recursive: true });
    const codexHome = join(root, '.codex');
    mkdirSync(codexHome, { recursive: true });

    const original = [
      'model = "gpt-5.3-codex"',
      '',
      '[features]',
      'responses_websockets = true',
      '',
      '[[skills.config]]',
      'path = "/tmp/skill-b"',
      'enabled = true',
      '',
    ].join('\n');
    writeFileSync(join(codexHome, 'config.toml'), original, 'utf8');

    await toggleAgentIntegration(
      { agent: 'codex', enabled: true },
      {
        env: { PATH: emptyBin },
        codexHomeDir: codexHome,
        loomBaseUrl: 'http://127.0.0.1:18900',
        projectRootDir: root,
      },
    );

    const connectedToml = readFileSync(join(codexHome, 'config.toml'), 'utf8');
    const arrayHeaderIndex = connectedToml.indexOf('[[skills.config]]');
    const v2KeyIndex = connectedToml.indexOf('responses_websockets_v2 = false');
    assert.ok(v2KeyIndex >= 0, 'responses_websockets_v2 key should be written');
    assert.ok(
      v2KeyIndex < arrayHeaderIndex,
      'responses_websockets_v2 must stay inside [features], not the [[skills.config]] table',
    );

    const routing = parseCodexConfigRouting(connectedToml);
    assert.equal(routing.features.responsesWebsockets, false);
    assert.equal(routing.features.responsesWebsocketsV2, false);

    const detected = detectCodexIntegration({
      env: { PATH: emptyBin },
      codexHomeDir: codexHome,
    });
    assert.equal(detected.connected, true);

    await toggleAgentIntegration(
      { agent: 'codex', enabled: false },
      { env: { PATH: emptyBin }, codexHomeDir: codexHome },
    );
    assert.equal(readFileSync(join(codexHome, 'config.toml'), 'utf8'), original);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
