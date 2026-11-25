import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeJson } from '../src/json-encode.ts';

const decode = async (value: unknown, chunkBytes = 32) =>
  new TextDecoder().decode(await encodeJson(value, { chunkBytes }));

test('sliced encoding matches JSON.stringify for JSON data', async () => {
  const values: unknown[] = [
    null,
    0,
    -0,
    1.5,
    true,
    false,
    'x"y\n',
    [],
    {},
    [[]],
    [1, 2, [3, { a: null }]],
    { a: undefined, b: 1, d: Symbol('s') },
    { nested: { deep: { deeper: [1, 'two', null, { four: 4 }] } } },
    { u: new Date(0) },
    Array.from({ length: 400 }, (_, index) => ({
      id: `r${index}`,
      n: index,
      s: 'x'.repeat(60),
      nested: { list: [1, 2, 3] },
    })),
  ];
  for (const value of values) assert.equal(await decode(value), JSON.stringify(value) ?? 'null');
});

test('sliced encoding serializes top-level arrays element by element', async () => {
  const parts: string[] = [];
  const text = new TextDecoder().decode(
    await encodeJson(
      Array.from({ length: 6 }, (_, index) => ({ id: index })),
      {
        chunkBytes: 1,
        yield: async () => {
          parts.push('hand');
        },
      },
    ),
  );
  assert.equal(text, JSON.stringify(Array.from({ length: 6 }, (_, index) => ({ id: index }))));
  assert.ok(parts.length >= 6, `expected a hand-off per element, got ${parts.length}`);
});
