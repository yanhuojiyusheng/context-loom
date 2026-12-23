import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { firstUserText } from '../src/server.ts';
import {
  duplicateTitleKey,
  firstUserTitle,
  homeRowTitle,
  isTitleContinuation,
  matchesSessionTitle,
  readSourceTitle,
  titlePreview,
} from '../src/session-title.ts';

test('home row titles use English sentinels while preserving Chinese continuation input', () => {
  assert.equal(isTitleContinuation('继续'), true);
  assert.equal(isTitleContinuation('继续执行！'), true);
  assert.equal(isTitleContinuation('continue'), true);
  assert.equal(isTitleContinuation('continue the work'), false);
  assert.equal(
    homeRowTitle({
      sessionId: 's-audit',
      firstUser: 'audit prompt',
      question: { goalId: 'g-1', objective: '修复缓存统计' },
    }),
    'Audit: 修复缓存统计',
  );
  assert.equal(
    homeRowTitle({
      sessionId: 's-subagent',
      sessionName: 'subagent-scout-0194abcc-8327-4fbc-b025-374f47fe22eb-1',
      firstUser: 'Task: inspect logs',
    }),
    '[Subagent · scout] inspect logs',
  );
  assert.equal(homeRowTitle({ sessionId: '' }), 'Untitled session');
  assert.equal(
    duplicateTitleKey({ sessionId: '', firstUser: null }),
    null,
    'untitled sentinel is not grouped as duplicate',
  );
  assert.deepEqual(
    duplicateTitleKey({
      sessionId: 's-subagent',
      sessionName: 'subagent-scout-0194abcc-8327-4fbc-b025-374f47fe22eb-1',
      firstUser: 'Task: inspect logs',
    }),
    { key: '[subagent · scout] inspect logs', title: '[Subagent · scout] inspect logs' },
  );
  assert.equal(
    matchesSessionTitle('[Subagent · researcher] 分析缓存', 'subagent researcher'),
    true,
  );
  assert.equal(
    matchesSessionTitle('[Subagent · researcher] 分析缓存', '子 agent researcher'),
    true,
  );
  assert.equal(matchesSessionTitle('Audit: 修复缓存统计', '审核：修复缓存统计'), true);
  assert.equal(matchesSessionTitle('审核：修复缓存统计', '审核：修复缓存统计'), true);
  assert.equal(matchesSessionTitle('[Subagent · researcher] 分析缓存', '子 agent other'), false);
  assert.equal(matchesSessionTitle('继续排查缓存问题', '继续'), true);
});

test('old Pi source titles use only a bounded validated file prefix', () => {
  const root = mkdtempSync(join(tmpdir(), 'loom-title-prefix-'));
  try {
    const path = join(root, 'session.jsonl');
    writeFileSync(
      path,
      `${[
        JSON.stringify({ type: 'session', id: 'session' }),
        JSON.stringify({
          type: 'message',
          message: { role: 'user', content: '检查首页排序与标题' },
        }),
        JSON.stringify({
          type: 'message',
          message: { role: 'assistant', content: 'x'.repeat(1024 * 1024) },
        }),
      ].join('\n')}\n`,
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

test('steward status blocks yield their objective and never become titles', () => {
  const objective = '请你审查这个项目形成完整的审查报告 放在~/project 下';
  const active = (task: string) =>
    [
      '[STEWARD ACTIVE team=3 running=0 planned=yes]',
      `<objective>\n${task}\n</objective>`,
      '[TEAM]',
      '- 阿岩(core-review) · reviewer/core · idle',
      '[NOW]',
      '按已确认的计划派活。',
    ].join('\n');
  assert.equal(firstUserText([{ role: 'user', content: active(objective) }]), objective);
  assert.equal(titlePreview(active(objective)), null);
  assert.equal(
    firstUserText([
      {
        role: 'user',
        content: '[STEWARD WRAPPING UP]\n这件事已经收尾。只有用户提出新要求时再动。',
      },
    ]),
    null,
  );
  // 只有「继续」时仍用目标，而不是退回会话 ID。
  assert.equal(
    firstUserText([
      { role: 'user', content: active(objective) },
      { role: 'user', content: '继续' },
    ]),
    objective,
  );
});

test('a pi source title recovers the steward objective from the file itself', () => {
  const objective = '请你审核一下当前项目形成一份审查报告放在~/project下';
  const root = mkdtempSync(join(tmpdir(), 'loom-steward-title-'));
  try {
    const path = join(root, 'session.jsonl');
    writeFileSync(
      path,
      `${[
        JSON.stringify({ type: 'session', id: 'steward' }),
        JSON.stringify({
          type: 'message',
          message: {
            role: 'user',
            content: [
              '[STEWARD ACTIVE team=0 running=0 planned=no]',
              `<objective>\n${objective}\n</objective>`,
              '[NOW]',
              '草案期：hire / talk 都被拦着。',
            ].join('\n'),
          },
        }),
        JSON.stringify({
          type: 'message',
          message: {
            role: 'user',
            content: '[STEWARD WRAPPING UP]\n这件事已经收尾。只有用户提出新要求时再动。',
          },
        }),
      ].join('\n')}\n`,
    );
    assert.equal(readSourceTitle({ root, path, sessionId: 'steward' }), objective);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('session title reading skips malformed lines and handles a long first message line', () => {
  const root = mkdtempSync(join(tmpdir(), 'loom-title-tolerant-'));
  try {
    const path = join(root, 'session.jsonl');
    const title = '容错提取标题';
    writeFileSync(
      path,
      `${[
        JSON.stringify({ type: 'session', id: 'session' }),
        String.fromCharCode(0).repeat(64),
        JSON.stringify({ type: 'message', message: { role: 'user', content: title } }),
      ].join('\n')}\n`,
    );
    assert.equal(readSourceTitle({ root, path, sessionId: 'session' }), title);
    const long = {
      type: 'message',
      message: { role: 'user', content: `超长首行${'x'.repeat(300 * 1024)}` },
    };
    writeFileSync(
      path,
      `${JSON.stringify({ type: 'session', id: 'session' })}\n${JSON.stringify(long)}\n`,
    );
    assert.equal(
      readSourceTitle({ root, path, sessionId: 'session' }),
      firstUserTitle([long.message]),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
