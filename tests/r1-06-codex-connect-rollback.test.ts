import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AgentToggleError, toggleAgentIntegration } from '../src/agent-integrations.ts';
import {
  CODEX_MANAGED_STATE_FILENAME,
  getCodexConfigPath,
  getCodexHooksPath,
  getCodexManagedStatePath,
} from '../src/codex-config.ts';

function makeTempDir(prefix = 'loom-r1-06-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('Codex connect rolls back config.toml and state when hooks.json is invalid JSON', async () => {
  const root = makeTempDir();
  try {
    const emptyBin = join(root, 'empty-bin');
    mkdirSync(emptyBin, { recursive: true });
    const codexHome = join(root, '.codex');
    mkdirSync(codexHome, { recursive: true });

    const originalConfig = 'model = "gpt-5.3-codex"\napproval_policy = "on-request"\n';
    const invalidHooks = '{ "hooks": ';
    writeFileSync(getCodexConfigPath(codexHome), originalConfig, 'utf8');
    writeFileSync(getCodexHooksPath(codexHome), invalidHooks, 'utf8');
    assert.equal(existsSync(getCodexManagedStatePath(codexHome)), false);

    await assert.rejects(
      () =>
        toggleAgentIntegration(
          { agent: 'codex', enabled: true },
          {
            env: { PATH: emptyBin },
            codexHomeDir: codexHome,
            loomBaseUrl: 'http://127.0.0.1:18900',
            projectRootDir: root,
          },
        ),
      (error: unknown) => error instanceof AgentToggleError && error.statusCode === 409,
    );

    assert.equal(readFileSync(getCodexConfigPath(codexHome), 'utf8'), originalConfig);
    assert.equal(existsSync(getCodexManagedStatePath(codexHome)), false);
    assert.equal(readFileSync(getCodexHooksPath(codexHome), 'utf8'), invalidHooks);
    assert.equal(existsSync(join(codexHome, CODEX_MANAGED_STATE_FILENAME)), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Codex connect preserves a pre-existing valid state file when hooks.json is invalid', async () => {
  const root = makeTempDir();
  try {
    const emptyBin = join(root, 'empty-bin');
    mkdirSync(emptyBin, { recursive: true });
    const codexHome = join(root, '.codex');
    mkdirSync(codexHome, { recursive: true });

    const originalConfig = 'model = "gpt-5.3-codex"\n';
    const originalState = `${JSON.stringify(
      {
        version: 1,
        mode: 'openai-base-url',
        proxyUrl: 'http://127.0.0.1:18900/proxy/@codex/https%3A%2F%2Fapi.openai.com%2Fv1',
        upstream: 'https://api.openai.com/v1',
        previousBaseUrl: null,
        previousResponsesWebsockets: null,
        previousResponsesWebsocketsV2: null,
        previousProviderSupportsWebsockets: null,
      },
      null,
      2,
    )}\n`;
    writeFileSync(getCodexConfigPath(codexHome), originalConfig, 'utf8');
    writeFileSync(getCodexManagedStatePath(codexHome), originalState, 'utf8');
    writeFileSync(getCodexHooksPath(codexHome), 'not-json', 'utf8');

    await assert.rejects(
      () =>
        toggleAgentIntegration(
          { agent: 'codex', enabled: true },
          {
            env: { PATH: emptyBin },
            codexHomeDir: codexHome,
            loomBaseUrl: 'http://127.0.0.1:18900',
            projectRootDir: root,
          },
        ),
      (error: unknown) => error instanceof AgentToggleError && error.statusCode === 409,
    );

    assert.equal(readFileSync(getCodexConfigPath(codexHome), 'utf8'), originalConfig);
    assert.equal(readFileSync(getCodexManagedStatePath(codexHome), 'utf8'), originalState);
    assert.equal(readFileSync(getCodexHooksPath(codexHome), 'utf8'), 'not-json');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
