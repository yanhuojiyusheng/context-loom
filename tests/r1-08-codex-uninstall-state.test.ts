import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { toggleAgentIntegration } from '../src/agent-integrations.ts';
import {
  getCodexConfigPath,
  getCodexHooksPath,
  getCodexManagedStatePath,
  hasManagedCodexSessionStartHook,
  installManagedCodexIntegration,
  installManagedCodexSessionStartHook,
  uninstallManagedCodexIntegration,
} from '../src/codex-config.ts';

function makeTempDir(prefix = 'loom-r1-08-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

const CORRUPT_STATE = '{ "version": 1, ';

test('Codex uninstall with corrupted state skips config restore and warns instead of claiming restore', () => {
  const root = makeTempDir();
  try {
    const codexHome = join(root, '.codex');
    mkdirSync(codexHome, { recursive: true });

    const configContent = [
      'model = "gpt-5.3-codex"',
      'openai_base_url = "http://127.0.0.1:18900/proxy/@codex/https%3A%2F%2Fapi.openai.com%2Fv1" # Managed by Context Loom',
      '',
      '[features]',
      'responses_websockets = false # Managed by Context Loom',
      'responses_websockets_v2 = false # Managed by Context Loom',
      '',
    ].join('\n');
    writeFileSync(getCodexConfigPath(codexHome), configContent, 'utf8');
    writeFileSync(getCodexManagedStatePath(codexHome), CORRUPT_STATE, 'utf8');
    installManagedCodexSessionStartHook(codexHome, root);
    assert.equal(hasManagedCodexSessionStartHook(codexHome), true);

    const result = uninstallManagedCodexIntegration(codexHome);

    assert.equal(result.restoredConfig, false);
    assert.match(result.warning ?? '', /unreadable|corrupt/iu);
    assert.equal(readFileSync(getCodexConfigPath(codexHome), 'utf8'), configContent);
    assert.equal(hasManagedCodexSessionStartHook(codexHome), false);
    assert.equal(existsSync(getCodexManagedStatePath(codexHome)), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Codex disconnect toggle with corrupted state warns and does not claim config.toml was restored', async () => {
  const root = makeTempDir();
  try {
    const emptyBin = join(root, 'empty-bin');
    mkdirSync(emptyBin, { recursive: true });
    const codexHome = join(root, '.codex');
    mkdirSync(codexHome, { recursive: true });

    // State is unreadable, so detectCodexIntegration cannot classify this as managed-shim;
    // keep config.toml without a Loom proxy URL so the toggle reaches uninstall.
    const configContent = 'model = "gpt-5.3-codex"\n';
    writeFileSync(getCodexConfigPath(codexHome), configContent, 'utf8');
    writeFileSync(getCodexManagedStatePath(codexHome), CORRUPT_STATE, 'utf8');
    installManagedCodexSessionStartHook(codexHome, root);

    const disconnected = await toggleAgentIntegration(
      { agent: 'codex', enabled: false },
      { env: { PATH: emptyBin }, codexHomeDir: codexHome },
    );

    assert.equal(disconnected.agent.connected, false);
    assert.doesNotMatch(disconnected.message, /restored previous config\.toml/iu);
    assert.match(disconnected.message, /unreadable|corrupt/iu);
    assert.equal(readFileSync(getCodexConfigPath(codexHome), 'utf8'), configContent);
    assert.equal(hasManagedCodexSessionStartHook(codexHome), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Codex install and uninstall still restore previous config.toml with valid state', async () => {
  const root = makeTempDir();
  try {
    const codexHome = join(root, '.codex');
    mkdirSync(codexHome, { recursive: true });
    const original = 'model = "gpt-5.3-codex"\n';
    writeFileSync(getCodexConfigPath(codexHome), original, 'utf8');

    installManagedCodexIntegration({
      codexHome,
      loomBaseUrl: 'http://127.0.0.1:18900',
      projectRootDir: root,
      env: {},
    });
    const result = uninstallManagedCodexIntegration(codexHome);

    assert.equal(result.restoredConfig, true);
    assert.equal(result.warning, undefined);
    assert.equal(readFileSync(getCodexConfigPath(codexHome), 'utf8'), original);
    assert.equal(hasManagedCodexSessionStartHook(codexHome), false);
    assert.equal(existsSync(getCodexHooksPath(codexHome)), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Codex uninstall skips restoring config.toml when externally overwritten by another tool', () => {
  const root = makeTempDir();
  try {
    const codexHome = join(root, '.codex');
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(
      getCodexConfigPath(codexHome),
      'openai_base_url = "https://old-relay.example.com/v1"\n',
      'utf8',
    );

    installManagedCodexIntegration({
      codexHome,
      loomBaseUrl: 'http://127.0.0.1:18900',
      projectRootDir: root,
      env: {},
    });

    // External tool takes over config.toml and points it to a different local proxy.
    const externalConfig = [
      'openai_base_url = "http://127.0.0.1:3425/backend-api/codex"',
      '[model_providers.other]',
      'base_url = "http://127.0.0.1:3425/v1"',
      '',
    ].join('\n');
    writeFileSync(getCodexConfigPath(codexHome), externalConfig, 'utf8');

    const result = uninstallManagedCodexIntegration(codexHome);
    assert.equal(result.restoredConfig, false);
    assert.match(result.warning ?? '', /modified externally/iu);
    assert.equal(readFileSync(getCodexConfigPath(codexHome), 'utf8'), externalConfig);
    assert.equal(existsSync(getCodexManagedStatePath(codexHome)), false);
    assert.equal(hasManagedCodexSessionStartHook(codexHome), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Codex reinstall after external upstream change snapshots the new upstream instead of stale state', () => {
  const root = makeTempDir();
  try {
    const codexHome = join(root, '.codex');
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(
      getCodexConfigPath(codexHome),
      'openai_base_url = "https://old-relay.example.com/v1"\n',
      'utf8',
    );

    installManagedCodexIntegration({
      codexHome,
      loomBaseUrl: 'http://127.0.0.1:18900',
      projectRootDir: root,
      env: {},
    });

    // User switches to a new remote relay directly in config.toml while stale state file remains.
    writeFileSync(
      getCodexConfigPath(codexHome),
      'openai_base_url = "https://new-relay.example.com/v1"\n',
      'utf8',
    );

    const state = installManagedCodexIntegration({
      codexHome,
      loomBaseUrl: 'http://127.0.0.1:18900',
      projectRootDir: root,
      env: {},
    });
    assert.equal(state.upstream, 'https://new-relay.example.com/v1');
    assert.equal(state.previousBaseUrl, 'https://new-relay.example.com/v1');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
