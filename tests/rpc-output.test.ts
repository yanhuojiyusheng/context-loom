import assert from 'node:assert/strict';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { type RpcEvent, readRpcOutput } from '../scripts/rpc-output.ts';

test('RPC stdout keeps diagnostics and still delivers later events', async () => {
  const stdout = new PassThrough();
  const events: RpcEvent[] = [];
  const diagnostics: string[] = [];
  readRpcOutput(
    stdout,
    (event) => events.push(event),
    (line) => diagnostics.push(line),
  );
  const ended = once(stdout, 'end');
  const buffer = Buffer.from(
    'notice\r\n{not JSON}\n42\n {"type":"ready","id":"会话"}\n{"type":"agent_end"}',
  );
  const split = buffer.indexOf(Buffer.from('会')) + 1;
  stdout.write(buffer.subarray(0, split));
  stdout.end(buffer.subarray(split));
  await ended;
  assert.deepEqual(diagnostics, ['notice', '{not JSON}', '42']);
  assert.deepEqual(events, [{ type: 'ready', id: '会话' }, { type: 'agent_end' }]);
});
