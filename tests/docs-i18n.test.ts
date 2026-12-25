import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('documentation checks distinguish incomplete translations, broken links and runtime text', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'loom-docs-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ['docs/zh-CN', 'src', 'scripts'])
    mkdirSync(join(root, dir), { recursive: true });
  const script = join(root, 'scripts/check-docs-i18n.ts');
  copyFileSync(new URL('../scripts/check-docs-i18n.ts', import.meta.url), script);
  const check = (...args: string[]) =>
    spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
  writeFileSync(
    join(root, 'docs/zh-CN/a.md'),
    '# 中文\n\n[English](../a.md) | **简体中文**\n\n## 示例',
  );
  assert.equal(check('--allow-missing-en').status, 0);
  assert.match(check().stderr, /missing English document/);
  const en = join(root, 'docs/a.md');
  const header = '# English\n\n**English** | [简体中文](zh-CN/a.md)\n\n';
  writeFileSync(en, `${header}未翻译 [data](gone.json)`);
  const result = check();
  assert.equal(result.status, 1);
  for (const text of ['heading mismatch', 'broken link', 'Chinese text'])
    assert.ok(result.stderr.includes(text), result.stderr);
  writeFileSync(
    en,
    `${header}## Example\n\n### Extra detail\n\n"继续" and \`[example](gone.json)\``,
  );
  const missingLevel = check();
  assert.equal(missingLevel.status, 1);
  assert.match(missingLevel.stderr, /heading mismatch/);
  const zh = join(root, 'docs/zh-CN/a.md');
  writeFileSync(
    zh,
    '# 中文\n\n[English](../a.md) | **简体中文**\n\n## 示例\n\n#### 标题级别不一致',
  );
  const levelOnly = check();
  assert.equal(levelOnly.status, 1);
  assert.match(levelOnly.stderr, /heading mismatch/);
  writeFileSync(zh, '# 中文\n\n[English](../a.md) | **简体中文**\n\n## 示例\n\n### 中文细节');
  writeFileSync(
    en,
    `${header}## Example\n\n### Extra detail\n\n"继续" and \`[example](gone.json)\``,
  );
  assert.equal(check().status, 0);
  writeFileSync(join(root, 'src/example.ts'), '// 注释\nthrow new Error("错误");');
  assert.match(check('--runtime').stderr, /example.ts:2: Chinese string/);

  // Reproduces macOS tmpdir (/var -> /private/var) where argv[1] traverses a symlink.
  const aliasParent = mkdtempSync(join(tmpdir(), 'loom-docs-link-'));
  t.after(() => rmSync(aliasParent, { recursive: true, force: true }));
  const symlinkedRoot = join(aliasParent, 'linked');
  let linked = false;
  try {
    symlinkSync(root, symlinkedRoot, 'dir');
    linked = true;
  } catch {
    // Windows without symlink privilege
  }
  if (linked) {
    const viaLink = spawnSync(
      process.execPath,
      [join(symlinkedRoot, 'scripts/check-docs-i18n.ts'), '--runtime'],
      { encoding: 'utf8' },
    );
    assert.equal(viaLink.status, 1);
    assert.match(viaLink.stderr, /example.ts:2: Chinese string/);
  }
});
