import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PiCurrentBroker } from '../src/pi-current.ts';

const snapshot = {
  capturedAt: '2026-11-13T00:00:00.000Z',
  branchId: 'leaf',
  systemPrompt: '系统\0🙂',
  messages: [{ role: 'user', content: [{ type: 'text', text: '当前分支' }] }],
  tools: [{ name: 'read', description: 'Read', parameters: { type: 'object' } }],
  model: { provider: 'example', id: 'model', api: 'openai-completions' },
  thinkingLevel: 'high',
};
const hello = {
  instanceId: 'instance-a',
  sessionId: 'session',
  revision: 1,
  branchId: 'leaf',
  supported: true,
};

test('current context is requested only while viewed and a changed revision replaces the snapshot', () => {
  let now = 0;
  const broker = new PiCurrentBroker({ now: () => now });
  assert.equal(broker.poll(hello).wanted, false);
  assert.equal(broker.view('session').state, 'waiting');
  const demand = broker.poll(hello);
  assert.equal(demand.wanted, true);
  assert.ok(demand.requestId);
  broker.publish({ ...hello, requestId: demand.requestId, snapshot });
  const ready = broker.view('session');
  assert.equal(ready.state, 'ready');
  assert.deepEqual(ready.snapshot, snapshot);
  assert.deepEqual(broker.cachedSnapshot('session', 'instance-a'), {
    snapshotId: ready.snapshotId,
    snapshot,
  });
  assert.equal(broker.cachedSnapshot('session', 'instance-b'), undefined);
  assert.equal(broker.cachedSnapshot('missing'), undefined);
  assert.equal(broker.poll(hello).wanted, false);
  assert.equal(broker.view('session', undefined, ready.snapshotId).snapshot, undefined);
  assert.equal(broker.poll({ ...hello, revision: 2 }).wanted, true);
  assert.equal(broker.view('session').state, 'waiting');
  broker.publish({
    ...hello,
    revision: 2,
    requestId: demand.requestId,
    snapshot: { ...snapshot, messages: [] },
  });
  assert.deepEqual(broker.view('session').snapshot?.messages, []);
  now = 6000;
  assert.equal(
    broker.poll({ ...hello, revision: 2 }).wanted,
    false,
    'leaving the tab stops body transfers',
  );
  now = 30000;
  assert.equal(broker.view('session').state, 'offline');
  assert.equal(broker.cachedSnapshot('session'), undefined);
});

test('multiple live Pi instances require a choice, and late or foreign replies are rejected', () => {
  const broker = new PiCurrentBroker();
  broker.poll(hello);
  broker.poll({ ...hello, instanceId: 'instance-b', branchId: 'other' });
  const conflict = broker.view('session');
  assert.equal(conflict.state, 'conflict');
  assert.equal(conflict.instances.length, 2);
  assert.equal(broker.poll(hello).wanted, false);
  broker.view('session', 'instance-b');
  const demand = broker.poll({ ...hello, instanceId: 'instance-b', branchId: 'other' });
  assert.ok(demand.requestId);
  assert.throws(
    () => broker.publish({ ...hello, requestId: demand.requestId, snapshot }),
    /requested instance/,
  );
  assert.throws(
    () => broker.publish({ ...hello, instanceId: 'instance-b', requestId: 'old', snapshot }),
    /expired request/,
  );
  broker.publish({
    ...hello,
    instanceId: 'instance-b',
    requestId: demand.requestId,
    snapshot: { ...snapshot, branchId: 'other' },
  });
  assert.equal(broker.view('session', 'instance-b').state, 'ready');
  assert.equal(broker.view('another').state, 'offline');
});

test('eviction uses the configured aggregate snapshot budget', () => {
  let now = 0;
  const bytes = Buffer.byteLength(JSON.stringify(snapshot));
  const broker = new PiCurrentBroker({ maxBytes: bytes * 2, now: () => now });
  for (const sessionId of ['first', 'second', 'third']) {
    now++;
    const client = { ...hello, sessionId, instanceId: sessionId };
    broker.view(sessionId);
    const { requestId } = broker.poll(client);
    assert.ok(requestId);
    broker.publish({ ...client, requestId, snapshot });
  }
  assert.equal(broker.view('first').snapshot, undefined);
  assert.deepEqual(broker.view('second').snapshot, snapshot);
  assert.deepEqual(broker.view('third').snapshot, snapshot);
});

test('client and demand caches evict the least recently used entries', () => {
  const broker = new PiCurrentBroker({ now: () => 0 });
  const clients = Array.from({ length: 64 }, (_, index) => ({
    ...hello,
    instanceId: `instance-${index}`,
  }));
  for (const client of clients) {
    broker.view('session', client.instanceId);
    const { requestId } = broker.poll(client);
    assert.ok(requestId);
    broker.publish({ ...client, requestId, snapshot });
  }
  assert.equal(broker.poll(clients[0]!).wanted, false, 'touch keeps the first client recent');
  const extra = { ...hello, instanceId: 'instance-64' };
  broker.view('session', extra.instanceId);
  const demand = broker.poll(extra);
  assert.ok(demand.requestId);
  broker.publish({ ...extra, requestId: demand.requestId, snapshot });
  assert.deepEqual(broker.cachedSnapshot('session', 'instance-0')?.snapshot, snapshot);
  assert.equal(broker.cachedSnapshot('session', 'instance-1'), undefined);

  // Switching sessionId on an existing instanceId must also refresh its LRU position.
  broker.view('session-switched', 'instance-2');
  const switched = broker.poll({
    ...hello,
    instanceId: 'instance-2',
    sessionId: 'session-switched',
  });
  assert.ok(switched.requestId);
  broker.publish({
    ...hello,
    instanceId: 'instance-2',
    sessionId: 'session-switched',
    requestId: switched.requestId,
    snapshot,
  });
  const extra2 = { ...hello, instanceId: 'instance-65' };
  broker.view('session', extra2.instanceId);
  const demand2 = broker.poll(extra2);
  assert.ok(demand2.requestId);
  broker.publish({ ...extra2, requestId: demand2.requestId, snapshot });
  assert.deepEqual(broker.cachedSnapshot('session-switched', 'instance-2')?.snapshot, snapshot);
  assert.equal(broker.cachedSnapshot('session', 'instance-3'), undefined);

  const demandBroker = new PiCurrentBroker({ now: () => 0 });
  for (let index = 0; index < 32; index++) {
    demandBroker.view(`session-${index}`);
    demandBroker.poll({ ...hello, sessionId: `session-${index}`, instanceId: `instance-${index}` });
  }
  demandBroker.view('session-0');
  demandBroker.view('session-32');
  demandBroker.poll({ ...hello, sessionId: 'session-32', instanceId: 'instance-32' });
  assert.equal(
    demandBroker.poll({ ...hello, sessionId: 'session-0', instanceId: 'instance-0' }).wanted,
    true,
  );
  assert.equal(
    demandBroker.poll({ ...hello, sessionId: 'session-1', instanceId: 'instance-1' }).wanted,
    false,
  );
});

test('unsupported clients, size limits and explicit refresh have truthful states', () => {
  const broker = new PiCurrentBroker({ maxBytes: 1024 });
  broker.poll({ ...hello, supported: false });
  assert.equal(broker.view('session').state, 'unsupported');
  broker.poll(hello);
  const demand = broker.poll(hello);
  assert.ok(demand.requestId);
  assert.throws(
    () =>
      broker.publish({
        ...hello,
        requestId: demand.requestId,
        snapshot: { ...snapshot, systemPrompt: 'x'.repeat(2048) },
      }),
    /exceeds/,
  );
  broker.publish({ ...hello, requestId: demand.requestId, error: '当前上下文超过上限' });
  assert.equal(broker.view('session').state, 'error');
  assert.equal(broker.poll(hello).wanted, false);
  broker.view('session', undefined, undefined, true);
  assert.equal(broker.poll(hello).wanted, true);
});
