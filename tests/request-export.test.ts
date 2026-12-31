import assert from 'node:assert/strict';
import test from 'node:test';
import type { Detail } from '../web/types.ts';
import { loadWebAppSource, runWebApp } from './load-web-app.ts';

const source = await loadWebAppSource(new URL('../web/request-export.ts', import.meta.url));

function loadExporter(extraSandbox: Record<string, unknown> = {}) {
  const sandbox: Record<string, unknown> = {
    URL,
    Blob,
    ...extraSandbox,
  };
  runWebApp(source, sandbox);
  return sandbox as unknown as {
    formatRequestExport: (detail: Detail, format: 'markdown' | 'text', title?: string) => string;
    exportFilename: (detail: Detail, format: 'markdown' | 'text') => string;
    downloadTextFile: (filename: string, content: string, mimeType: string) => boolean;
  };
}

function sampleDetail(): Detail {
  const forwarded = {
    model: 'claude-opus-4',
    tools: [
      {
        type: 'function',
        function: {
          name: 'read',
          description: 'Read a file from disk.',
          parameters: {
            type: 'object',
            properties: { path: { type: 'string' } },
            required: ['path'],
          },
        },
      },
    ],
    messages: [
      { role: 'system', content: 'You are a helpful assistant.' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Inspect ```ts\nconst x = 1;\n``` please.' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
        ],
      },
      {
        role: 'assistant',
        reasoning_content: 'Need to read the file first.',
        content: 'Let me read it.',
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'read', arguments: '{"path":"a.ts"}' },
          },
        ],
      },
      {
        role: 'tool',
        name: 'read',
        tool_call_id: 'call_1',
        content: 'export const x = 1;',
      },
    ],
  };
  return {
    id: '12345678-aaaa-4bbb-8ccc-1234567890ab',
    sessionId: 'session-export-1',
    branchId: 'main',
    createdAt: '2026-12-31T02:00:00.000Z',
    complete: true,
    status: 200,
    error: null,
    client: 'dsh',
    model: 'claude-opus-4',
    requestBodyBytes: 2048,
    request: forwarded,
    forwardedRequest: forwarded,
    response: {
      complete: true,
      raw: '',
      usage: {
        prompt_tokens: 1200,
        completion_tokens: 80,
        prompt_tokens_details: { cached_tokens: 900 },
      },
      messages: [
        {
          role: 'assistant',
          reasoning_content: 'Looks clean.',
          content: 'The file exports `x = 1`.',
        },
      ],
    },
  };
}

test('formatRequestExport renders complete Markdown with safe fences and image placeholders', () => {
  const { formatRequestExport, exportFilename } = loadExporter();
  const detail = sampleDetail();
  const md = formatRequestExport(detail, 'markdown', 'Inspect a.ts');
  assert.match(md, /^# Inspect a\.ts/m);
  assert.match(md, /12345678-aaaa-4bbb-8ccc-1234567890ab/);
  assert.match(md, /claude-opus-4/);
  assert.match(md, /75\.0%/);
  assert.match(md, /## 系统提示词 \(1\)[\s\S]*You are a helpful assistant\./);
  assert.ok(
    md.indexOf('## 系统提示词 (1)') < md.indexOf('## 工具定义 (1)'),
    'system prompt section appears prominently before tool definitions',
  );
  assert.match(md, /## 工具定义 \(1\)[\s\S]*### read/);
  assert.match(md, /Read a file from disk\./);
  assert.match(md, /\[image: image\/png\]/);
  assert.doesNotMatch(md, /AAAA/);
  assert.match(md, /Need to read the file first\./);
  assert.match(md, /"path": "a\.ts"/);
  assert.match(md, /export const x = 1;/);
  assert.match(md, /The file exports `x = 1`\./);
  assert.equal(exportFilename(detail, 'markdown'), 'loom-request-12345678-aaa.md');
});

test('formatRequestExport extracts top-level system and instructions fields when messages has none', () => {
  const { formatRequestExport } = loadExporter();
  const detail = sampleDetail();
  detail.forwardedRequest = {
    model: 'claude-opus-4',
    system: [{ type: 'text', text: 'Top-level Anthropic system prompt' }],
    messages: [{ role: 'user', content: 'hello' }],
  };
  const md = formatRequestExport(detail, 'markdown', 'Anthropic');
  assert.match(md, /## 系统提示词 \(1\)[\s\S]*Top-level Anthropic system prompt/);
});

test('formatRequestExport renders readable plain text and escapes nested backticks in Markdown', () => {
  const { formatRequestExport, exportFilename } = loadExporter();
  const detail = sampleDetail();
  detail.response.messages = [
    {
      role: 'assistant',
      content: [{ type: 'tool_result', name: 'read', content: '```md\nhello\n```' }],
    },
  ];
  const md = formatRequestExport(detail, 'markdown', 'Nested Fences');
  assert.match(md, /````\n```md\nhello\n```\n````/);

  const txt = formatRequestExport(detail, 'text', 'Plain Title');
  assert.match(txt, /^Plain Title\n=+/);
  assert.match(txt, /\[tool\] read/);
  assert.match(txt, /\[01 system\]/);
  assert.match(txt, /\[03 assistant\]/);
  assert.match(txt, /\[image: image\/png\]/);
  assert.equal(exportFilename(detail, 'text'), 'loom-request-12345678-aaa.txt');
});

test('downloadTextFile triggers anchor download and revokes object URL', () => {
  let clicked = false;
  let removed = false;
  let revoked: string | undefined;
  const link = {
    href: '',
    download: '',
    style: { display: '' },
    click() {
      clicked = true;
    },
    remove() {
      removed = true;
    },
  };
  const { downloadTextFile } = loadExporter({
    URL: {
      createObjectURL: () => 'blob:mock-export',
      revokeObjectURL: (url: string) => {
        revoked = url;
      },
    },
    document: {
      createElement: () => link,
      body: { append: () => {} },
    },
  });
  assert.equal(downloadTextFile('loom-request-demo.md', '# demo', 'text/markdown'), true);
  assert.equal(link.href, 'blob:mock-export');
  assert.equal(link.download, 'loom-request-demo.md');
  assert.equal(clicked, true);
  assert.equal(removed, true);
  assert.equal(revoked, 'blob:mock-export');
});
