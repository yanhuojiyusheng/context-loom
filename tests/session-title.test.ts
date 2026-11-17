import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { firstUserText } from '../src/server.ts';
import { readSourceTitle } from '../src/session-title.ts';

test('old Pi source titles use only a bounded validated file prefix', () => {
  const root = mkdtempSync(join(tmpdir(), 'loom-title-prefix-'));
  try {
    const path = join(root, 'session.jsonl');
    writeFileSync(
      path,
      [
        JSON.stringify({ type: 'session', id: 'session' }),
        JSON.stringify({
          type: 'message',
          message: { role: 'user', content: '检查首页排序与标题' },
        }),
        JSON.stringify({
          type: 'message',
          message: { role: 'assistant', content: 'x'.repeat(1024 * 1024) },
        }),
      ].join('\n') + '\n',
    );
    const source = { root, path, sessionId: 'session' };
    assert.equal(readSourceTitle(source), '检查首页排序与标题');
    assert.equal(readSourceTitle({ ...source, sessionId: 'another' }), null);
    assert.equal(readSourceTitle({ ...source, root: join(root, 'missing') }), null);
    const link = join(root, 'link.jsonl');
    symlinkSync(path, link);
    assert.equal(readSourceTitle({ ...source, path: link }), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('session title previews ignore generated context and fall back to the explicit user goal', () => {
  const goal = {
    role: 'user',
    content:
      '[PI GOAL ACTIVE goalId=g]\nRules are not a title.\n<untrusted_objective>\n在 /home/user/project 完成游戏原生 arm64 移植\n</untrusted_objective>',
  };
  const wrappers = [
    { role: 'user', content: '<pi_goal_continuation goal_id="g"/>' },
    {
      role: 'user',
      content:
        '<acp type="text">m1</acp>\nThe conversation history before this point was compacted into the following summary: old task',
    },
    { role: 'user', content: '[Compressed conversation section] — old progress' },
    { role: 'user', content: '# Conversation\n[User]: previous task' },
  ];
  assert.equal(
    firstUserText([...wrappers, goal, { role: 'user', content: '继续' }]),
    '完成游戏原生 arm64 移植',
  );
  assert.equal(
    firstUserText([...wrappers, goal, { role: 'user', content: '检查游戏启动崩溃' }]),
    '检查游戏启动崩溃',
  );
  assert.equal(firstUserText(wrappers), null);
});

test('session titles skip injected compression reminders in user messages', () => {
  const title = '目前本地分支的修改和远程重复了，你可以看看';
  for (const hint of [
    'This is an efficiency nudge to compress early and keep context lean — not an overflow warning.',
    '⚠️ Context limit reached. Compress old context before continuing.',
    '[ACP refs] Current context reference state.',
    '<acp type="text">m1</acp>\nThis is an efficiency nudge to compress early.',
  ]) {
    assert.equal(firstUserText([{ role: 'user', content: hint }]), null);
    assert.equal(
      firstUserText([
        { role: 'user', content: hint },
        { role: 'user', content: title },
      ]),
      title,
    );
  }
});

test('session titles skip subagent notifications, including truncated cached previews', () => {
  const title = '目前有很多失败错误你分析一下原因';
  const notices = [
    '<pi_subagents_notice type="subagent_control_notice" origin="automated message from the pi-subagents extension, not typed by the user">Control event</pi_subagents_notice>',
    '<acp type="text">m1</acp>\n<pi_subagents_notice type="subagent-notify" origin="automated message from the pi-subagents extension, not typed by the user">Background task completed.</pi_subagents_notice>',
    '<pi_subagents_notice type="subagent_control_notice" origin="…',
    '<pi_subagents_notice>Short event</pi_subagents_notice>',
  ];
  for (const notice of notices) {
    assert.equal(firstUserText([{ role: 'user', content: notice }]), null);
    assert.equal(
      firstUserText([
        { role: 'user', content: notice },
        { role: 'user', content: [{ type: 'input_text', text: title }] },
      ]),
      title,
    );
  }
  const question = '为什么 <pi_subagents_notice> 会变成标题？';
  assert.equal(firstUserText([{ role: 'user', content: question }]), question);
});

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
