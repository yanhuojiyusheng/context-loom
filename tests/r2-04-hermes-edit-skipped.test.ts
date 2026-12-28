import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AsyncStorage } from '../src/async-storage.ts';
import {
  HERMES_AUTH_NONCE_HEADER,
  HERMES_AUTH_SIGNATURE_HEADER,
  signHermesRequest,
} from '../src/hermes-auth.ts';
import { createLoomServer } from '../src/server.ts';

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

const request = {
  model: 'gpt-4o',
  messages: [{ role: 'user', content: 'hello' }],
};

async function setup(t: { after: (fn: () => Promise<void>) => void }) {
  const dir = await mkdtemp(join(tmpdir(), 'loom-r2-04-'));
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  await storage.waitUntilReady();
  const loom = createLoomServer({
    dataDir: dir,
    storage,
    piRoots: [],
    dshRoots: [],
    hermesRoots: [],
  });
  const base = await listen(loom);
  t.after(async () => {
    await close(loom);
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { base, storage, token: loom.hermesAuthToken };
}

function signedHeaders(token: string, body: string) {
  const nonce = randomBytes(16).toString('hex');
  return {
    'content-type': 'application/json',
    [HERMES_AUTH_NONCE_HEADER]: nonce,
    [HERMES_AUTH_SIGNATURE_HEADER]: signHermesRequest(
      token,
      'POST',
      '/api/agents/hermes/rewrite',
      nonce,
      body,
    ),
  };
}

test('Hermes rewrite returns a skipped lookup summary when lookup times out', async (t) => {
  const { base, storage, token } = await setup(t);
  storage.getActiveContextEditForProxy = () => new Promise(() => {});

  const bodyStr = JSON.stringify({ sessionId: 'hermes-timeout-session', request });
  const res = await fetch(`${base}/api/agents/hermes/rewrite`, {
    method: 'POST',
    headers: signedHeaders(token, bodyStr),
    body: bodyStr,
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    changed?: boolean;
    summary?: { skippedReason?: string; changed?: boolean; error?: string };
  };
  assert.equal(body.changed, false);
  assert.equal(body.summary?.changed, false);
  assert.match(body.summary?.skippedReason ?? '', /timed out/i);
});

test('Hermes rewrite returns a skipped lookup summary when lookup throws', async (t) => {
  const { base, storage, token } = await setup(t);
  storage.getActiveContextEditForProxy = async () => {
    throw new Error('read pool unavailable');
  };

  const bodyStr = JSON.stringify({ sessionId: 'hermes-error-session', request });
  const res = await fetch(`${base}/api/agents/hermes/rewrite`, {
    method: 'POST',
    headers: signedHeaders(token, bodyStr),
    body: bodyStr,
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    changed?: boolean;
    summary?: { skippedReason?: string; changed?: boolean; error?: string };
  };
  assert.equal(body.changed, false);
  assert.equal(body.summary?.changed, false);
  assert.match(body.summary?.error ?? '', /read pool unavailable/);
});
