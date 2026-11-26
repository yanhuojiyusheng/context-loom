import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PiNativeContext } from '../src/pi-current.ts';
import { compactPiCurrentRequest, piCurrentPathValue } from '../src/pi-current-compact.ts';
import { piCurrentRequest } from '../src/pi-current-context.ts';
import { object } from '../src/protocol.ts';
import { requestTokens } from '../src/tokens.ts';

const png =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg';
const imageData = `${png.replace(/=+$/, '')}${'A'.repeat(200_000)}`;
const imageBytes = Buffer.byteLength(imageData, 'base64');

function nativeSnapshot(): PiNativeContext {
  return {
    capturedAt: '2026-01-01T00:00:00Z',
    branchId: 'leaf',
    systemPrompt: 'system',
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'look' },
          { type: 'image', data: imageData, mimeType: 'image/png' },
        ],
      },
      { role: 'assistant', content: 'seen' },
    ],
    tools: [],
    model: { provider: 'local', id: 'local', api: 'openai-completions' },
    thinkingLevel: 'high',
  };
}

test('compact current keeps message order and text while replacing only image payloads', () => {
  const snapshot = nativeSnapshot();
  const full = piCurrentRequest(snapshot);
  const compacted = compactPiCurrentRequest(snapshot);
  assert.equal(compacted.omitted.images, 1);
  assert.equal(compacted.omitted.bytes, imageBytes);
  assert.equal(compacted.request.messages.length, full.messages.length);
  assert.equal(object(compacted.request.messages[1]).role, 'user');
  assert.deepEqual(compacted.request.messages[2], full.messages[2]);

  const fullPart = object(compacted.request.messages[1]);
  const content = Array.isArray(fullPart.content) ? fullPart.content : [];
  assert.deepEqual(content[0], { type: 'text', text: 'look' });
  const stub = object(content[1]);
  assert.deepEqual(stub.image_url, { url: '' });
  assert.deepEqual(stub.loom, {
    ref: 'messages[1].content[1]',
    bytes: imageBytes,
    mimeType: 'image/png',
    width: 1,
    height: 1,
  });
  assert.equal(stub.data, undefined);

  // The exact canonical part stays reachable from the original snapshot.
  const original = piCurrentPathValue(piCurrentRequest(snapshot), 'messages[1].content[1]');
  assert.match(String(object(object(original).image_url).url), /^data:image\/png;base64,/);
  // The source snapshot itself is untouched.
  const sourceContent = object(snapshot.messages[0]).content;
  assert.ok(Array.isArray(sourceContent));
  assert.equal(object(sourceContent[1]).data, imageData);
});

test('compact current drops every inline image shape but leaves remote images alone', () => {
  const snapshot: PiNativeContext = {
    ...nativeSnapshot(),
    contextFormat: 'request',
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'mixed' },
          {
            type: 'image_url',
            image_url: { url: `data:image/png;base64,${imageData}` },
          },
          { type: 'image_url', image_url: { url: 'https://example.test/a.png' } },
          {
            type: 'image',
            source: { type: 'base64', media_type: 'image/png', data: imageData },
          },
        ],
      },
    ],
  };
  const compacted = compactPiCurrentRequest(snapshot);
  assert.equal(compacted.omitted.images, 2);
  const content = object(compacted.request.messages[0]).content;
  assert.ok(Array.isArray(content));
  assert.deepEqual(object(content[1]).image_url, { url: '' });
  assert.equal(object(object(content[1]).loom).ref, 'messages[0].content[1]');
  assert.deepEqual(object(content[2]), {
    type: 'image_url',
    image_url: { url: 'https://example.test/a.png' },
  });
  assert.equal(object(object(content[3]).source).data, '');
  assert.equal(object(object(content[3]).loom).ref, 'messages[0].content[3]');

  const original = piCurrentPathValue(
    piCurrentRequest(snapshot),
    'messages[0].content[3].source.data',
  );
  assert.equal(original, imageData);
});

test('compact current leaves unreadable image payloads intact so token unknowns stay equal', () => {
  const snapshot: PiNativeContext = {
    ...nativeSnapshot(),
    contextFormat: 'request',
    messages: [
      {
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA\nBBBB' } },
          {
            type: 'image',
            source: { type: 'base64', media_type: 'image/png', data: 'not base64' },
          },
        ],
      },
    ],
  };
  const full = piCurrentRequest(snapshot);
  const compacted = compactPiCurrentRequest(snapshot);
  assert.deepEqual(compacted.omitted, { images: 0, bytes: 0 });
  assert.deepEqual(compacted.request, full);
  assert.deepEqual(requestTokens(compacted.request, null), requestTokens(full, null));
});

test('compact current token estimates match the full request exactly', () => {
  const snapshots = [nativeSnapshot()];
  const requestSnapshot = nativeSnapshot();
  requestSnapshot.contextFormat = 'request';
  requestSnapshot.messages = [
    {
      role: 'user',
      content: [
        {
          type: 'image_url',
          image_url: { url: `data:image/png;base64,${imageData}` },
        },
        { type: 'image_url', image_url: { url: 'https://example.test/a.png' } },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: imageData } },
      ],
    },
  ];
  snapshots.push(requestSnapshot);
  for (const snapshot of snapshots) {
    const full = piCurrentRequest(snapshot);
    const compacted = compactPiCurrentRequest(snapshot).request;
    assert.deepEqual(requestTokens(compacted, null), requestTokens(full, null));
  }
});

test('compact current validates base64 shape at both ends of a large payload', () => {
  const part = (data: string) => {
    const snapshot: PiNativeContext = {
      ...nativeSnapshot(),
      contextFormat: 'request',
      messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', data } }] }],
    };
    return compactPiCurrentRequest(snapshot).omitted.images;
  };
  assert.equal(part('A'.repeat(200_000)), 1);
  assert.equal(part(`${'A'.repeat(199_999)}\n`), 0);
  assert.equal(part(`${'A'.repeat(200_000)}=`), 0);
  // A length that cannot be base64 is rejected without scanning the payload.
  assert.equal(part('A'.repeat(200_001)), 0);
});

test('current path lookup refuses prototype and out-of-range traversal', () => {
  const root = { messages: [{ content: ['ok'] }] };
  assert.equal(piCurrentPathValue(root, 'messages[0].content[0]'), 'ok');
  assert.equal(piCurrentPathValue(root, 'messages[1]'), undefined);
  assert.equal(piCurrentPathValue(root, 'messages[0].content[1]'), undefined);
  assert.equal(piCurrentPathValue(root, 'messages.01'), undefined);
  assert.equal(piCurrentPathValue(root, '__proto__.toString'), undefined);
  assert.equal(piCurrentPathValue(root, 'constructor.name'), undefined);
  assert.equal(piCurrentPathValue(root, ''), undefined);
  assert.equal(piCurrentPathValue(root, 'messages[0].content[0].length'), undefined);
});
