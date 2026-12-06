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

test('sliced encoding follows native omission, array padding and toJSON semantics', async () => {
  const sparse = new Array<unknown>(4);
  sparse[2] = 'present';
  const omit = { toJSON: () => undefined };
  const keyed = { toJSON: (key: string) => key };
  const callable = Object.assign(() => undefined, { toJSON: (key: string) => ({ key }) });
  const values = [
    [undefined, () => undefined, Symbol('element'), sparse, omit, keyed, callable],
    { omit, keyed, callable, nested: { value: { toJSON: () => Symbol('omitted') } } },
    { toJSON: () => [omit, { toJSON: () => false }] },
    { toJSON: () => ({ toJSON: () => 'do not call a second time', property: true }) },
    keyed,
    callable,
  ];
  for (const value of values) assert.equal(await decode(value), JSON.stringify(value));
});

test('sliced encoding invokes toJSON even when the function shadows call', async () => {
  const omit = { toJSON: Object.assign(() => undefined, { call: null }) };
  const keyed = {
    text: 'kept',
    toJSON: Object.assign(
      function (this: { text: string }, key: string) {
        return `${key}=${this.text}`;
      },
      { call: null },
    ),
  };
  for (const value of [{ omit, keyed }, [omit, keyed]]) {
    assert.equal(await decode(value), JSON.stringify(value));
  }
});

test('sliced encoding preserves null for a top-level result without a JSON representation', async () => {
  for (const value of [undefined, Symbol('root'), () => undefined, { toJSON: () => undefined }]) {
    assert.equal(JSON.stringify(value), undefined);
    assert.equal(await decode(value), 'null');
  }
});

test('sliced encoding matches native JSON on reproducibly generated nested data', async () => {
  let seed = 0x12345678;
  const next = (limit: number) => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return (seed >>> 16) % limit;
  };
  const leaves = [null, false, 42, 'text', undefined, Symbol('leaf'), () => undefined];
  function generate(depth: number): unknown {
    const kind = next(depth === 0 ? 1 : 4);
    if (kind === 0) return leaves[next(leaves.length)];
    if (kind === 1) {
      const items = new Array<unknown>(next(5));
      for (let index = 0; index < items.length; index++) {
        if (next(3) !== 0) items[index] = generate(depth - 1);
      }
      return items;
    }
    if (kind === 2) return { first: generate(depth - 1), second: generate(depth - 1) };
    const result = generate(depth - 1);
    return { toJSON: () => result };
  }
  for (let index = 0; index < 120; index++) {
    const value = generate(4);
    assert.equal(await decode(value), JSON.stringify(value) ?? 'null', `sample ${index}`);
  }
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

test('sliced encoding rejects circular graphs while allowing shared non-cyclic references', async () => {
  const shared = { ok: true };
  assert.equal(await decode({ a: shared, b: shared }), JSON.stringify({ a: shared, b: shared }));
  const cycle: Record<string, unknown> = { name: 'root' };
  cycle.self = cycle;
  await assert.rejects(encodeJson(cycle), TypeError);
});
