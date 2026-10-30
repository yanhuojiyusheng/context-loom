import assert from 'node:assert/strict';
import { test } from 'node:test';
import { firstUserText } from '../src/server.ts';

test('session titles keep the first user text without leading markup', () => {
  assert.equal(
    firstUserText([
      { role: 'system', content: 'instructions' },
      { role: 'user', content: '<acp tokens="2" type="text">m00001</acp>\n你好' },
    ]),
    '你好',
  );
  assert.equal(
    firstUserText([
      {
        role: 'user',
        content: [
          { type: 'text', text: '看下这个' },
          { type: 'image_url', image_url: {} },
        ],
      },
    ]),
    '看下这个',
  );
  assert.equal(firstUserText([{ role: 'user', content: '  多行\n文本  ' }]), '多行 文本');
  assert.equal(firstUserText([{ role: 'user', content: '<b>只有标记</b>' }]), '<b>只有标记</b>');
  assert.equal(firstUserText([{ role: 'system', content: '仅系统提示词' }]), null);
  assert.equal(firstUserText(undefined), null);
  const long = firstUserText([{ role: 'user', content: '字'.repeat(200) }]);
  assert.equal(long?.length, 121);
  assert(long?.endsWith('…'));
});
