import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createPiProxyExtension,
  type PiExtensionApi,
  type PiExtensionContext,
} from '../extensions/pi.ts';
import {
  createLoomCommand,
  openLocalUrl,
  type PiCommandContext,
  type PiCommandDefinition,
  type PiNotifyLevel,
} from '../extensions/pi-command.ts';
import { configuredDataDir, type ServiceInfo, type StoppedService } from '../src/service.ts';

function makeContext(sessionId = 'sess-123') {
  const notices: Array<{ message: string; level: PiNotifyLevel | undefined }> = [];
  const ctx: PiExtensionContext & PiCommandContext = {
    modelRegistry: {},
    sessionManager: {
      getSessionId: () => sessionId,
      getLeafId: () => null,
    },
    ui: {
      notify(message, type) {
        notices.push({ message, level: type });
      },
    },
  };
  return { ctx, notices };
}

test('createPiProxyExtension registers /loom command and syncs readiness on start/stop/restart', async () => {
  const commands = new Map<string, PiCommandDefinition>();
  const handlers = new Map<string, (event: unknown, ctx: PiExtensionContext) => unknown>();
  const api: PiExtensionApi = {
    registerCommand(name, command) {
      commands.set(name, command);
    },
    registerProvider() {},
    on(event, handler) {
      handlers.set(event, handler);
    },
  };

  let running: ServiceInfo | null = null;
  let ensureCalls = 0;
  let stopCalls = 0;
  const opened: string[] = [];

  createPiProxyExtension(
    api,
    async () => {
      ensureCalls++;
      running = {
        service: 'context-loom',
        protocolVersion: 1,
        pid: 4321,
        dataDir: configuredDataDir(),
      };
      return running;
    },
    {
      journal: false,
      check: async () => running !== null,
      command: {
        find: async () => running,
        stop: async (): Promise<StoppedService | null> => {
          stopCalls++;
          if (!running) return null;
          const prev = running;
          running = null;
          return { ...prev, receipt: { status: 'confirmed' } };
        },
        openUrl: async (url) => {
          opened.push(url);
        },
        agentDir: () => '/mock/.pi/agent',
      },
    },
  );

  const loom = commands.get('loom');
  assert.ok(loom, '/loom command should be registered');

  assert.deepEqual(
    loom.getArgumentCompletions?.('st')?.map((item) => item.value),
    ['status', 'start', 'stop'],
  );
  assert.equal(loom.getArgumentCompletions?.('status extra'), null);
  assert.equal(loom.getArgumentCompletions?.('zzz'), null);

  const { ctx, notices } = makeContext('sess/alpha');

  // Default (status) when not running
  await loom.handler('', ctx);
  assert.equal(notices.at(-1)?.level, 'warning');
  assert.match(notices.at(-1)?.message ?? '', /not running/i);

  // /loom start
  await loom.handler('start', ctx);
  assert.equal(ensureCalls, 1);
  assert.equal(notices.at(-1)?.level, 'info');
  assert.match(notices.at(-1)?.message ?? '', /pid 4321/);
  assert.match(notices.at(-1)?.message ?? '', /\?session=sess%2Falpha/);

  // /loom open reuses running service and opens session URL
  await loom.handler('open', ctx);
  assert.equal(ensureCalls, 1);
  assert.equal(opened.length, 1);
  assert.match(opened[0] ?? '', /^http:\/\/127\.0\.0\.1:\d+\/\?session=sess%2Falpha$/);

  // /loom restart stops then starts
  await loom.handler('restart', ctx);
  assert.equal(stopCalls, 1);
  assert.equal(ensureCalls, 2);
  assert.match(notices.at(-1)?.message ?? '', /restarted/i);

  // /loom stop
  await loom.handler('stop', ctx);
  assert.equal(stopCalls, 2);
  assert.equal(running, null);
  assert.match(notices.at(-1)?.message ?? '', /stopped \(pid 4321\)/i);

  // /loom help mentions Pi-installed CLI path
  await loom.handler('help', ctx);
  assert.match(notices.at(-1)?.message ?? '', /\/loom open/);
  assert.match(notices.at(-1)?.message ?? '', /node_modules/);

  // Clean up extension shutdown hook
  await handlers.get('session_shutdown')?.({}, ctx);
});

test('createLoomCommand handles edge cases: open failure, stop receipts, dataDir mismatch, invalid args', async () => {
  let ready = false;
  let startedCount = 0;
  let openCalls = 0;
  let running: ServiceInfo | null = {
    service: 'context-loom',
    protocolVersion: 1,
    pid: 999,
    dataDir: '/other/data',
  };
  let nextReceipt: StoppedService['receipt'] = { status: 'unconfirmed' };

  const cmd = createLoomCommand({
    baseUrl: 'http://127.0.0.1:18900',
    dataDir: '/expected/data',
    isReady: () => ready,
    setReady: (v) => {
      ready = v;
    },
    find: async () => running,
    ensure: async () => {
      running = {
        service: 'context-loom',
        protocolVersion: 1,
        pid: 1001,
        dataDir: '/expected/data',
      };
      return running;
    },
    stop: async () => {
      if (!running) return null;
      const prev = running;
      running = null;
      return { ...prev, receipt: nextReceipt };
    },
    onStarted: () => {
      startedCount++;
    },
    openUrl: async () => {
      openCalls++;
      throw new Error('xdg-open ENOENT');
    },
  });

  const { ctx, notices } = makeContext('');

  // status with dataDir mismatch warns and does not mark ready
  await cmd.handler('status', ctx);
  assert.equal(ready, false);
  assert.equal(notices.at(-1)?.level, 'warning');
  assert.match(notices.at(-1)?.message ?? '', /dataDir mismatch/);
  assert.match(notices.at(-1)?.message ?? '', /Panel: http:\/\/127\.0\.0\.1:18900\n/);

  // open refuses a service running with another dataDir instead of opening it
  await cmd.handler('open', ctx);
  assert.equal(openCalls, 0);
  assert.equal(notices.at(-1)?.level, 'warning');
  assert.match(notices.at(-1)?.message ?? '', /dataDir mismatch/);

  // stop with unconfirmed receipt warns
  await cmd.handler('stop', ctx);
  assert.equal(notices.at(-1)?.level, 'warning');
  assert.match(notices.at(-1)?.message ?? '', /unconfirmed/);

  // stop when already stopped reports info
  await cmd.handler('stop', ctx);
  assert.equal(notices.at(-1)?.level, 'info');
  assert.match(notices.at(-1)?.message ?? '', /not running/i);

  // open auto-starts when stopped and falls back to a manual URL notice when browser launch fails
  await cmd.handler('open', ctx);
  assert.equal(openCalls, 1);
  assert.equal(notices.at(-1)?.level, 'warning');
  assert.match(notices.at(-1)?.message ?? '', /Open manually: http:\/\/127\.0\.0\.1:18900/);
  assert.equal(ready, true);
  assert.equal(startedCount, 1);

  // stop with failed receipt warns with error detail
  nextReceipt = { status: 'failed', error: 'flush timeout' };
  await cmd.handler('stop', ctx);
  assert.equal(notices.at(-1)?.level, 'warning');
  assert.match(notices.at(-1)?.message ?? '', /flush timeout/);

  // unknown subcommand & extra args
  await cmd.handler('bogus', ctx);
  assert.equal(notices.at(-1)?.level, 'warning');
  assert.match(notices.at(-1)?.message ?? '', /Unknown subcommand/);

  await cmd.handler('status extra', ctx);
  assert.equal(notices.at(-1)?.level, 'warning');
  assert.match(notices.at(-1)?.message ?? '', /Usage: \/loom/);
});

test('openLocalUrl refuses non-loopback URLs', async () => {
  await assert.rejects(() => openLocalUrl('https://example.com'), /non-loopback/);
  await assert.rejects(() => openLocalUrl('http://192.168.1.10:18900'), /non-loopback/);
});
