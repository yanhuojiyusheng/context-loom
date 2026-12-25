#!/usr/bin/env node
// Verify bilingual docs pairing/links/switchers/purity/headings; optionally scan runtime strings.
// Usage: node scripts/check-docs-i18n.ts [--allow-missing-en] [--runtime]
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ZH = 'docs/zh-CN';
const CJK = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/u;
const LINK = /!?\[[^\]]*\]\(\s*(<[^>]+>|[^)\s]+)[^)]*\)/g;
const GH = /^https:\/\/github\.com\/yanhuojiyusheng\/context-loom\/blob\/main\//;
// Chinese user-input regexes intentionally kept in runtime source.
const titlePatterns = [
  String.raw`/^子\s*agent/iu`,
  '/^审核：?/u',
  '/^(?:继续|继续执行|继续吧|continue|go on)[。.!！]*$/iu',
  String.raw`/^在\s+(?:\/|~\/)\S+\s+/u`,
];
type Ctx = { root: string; allow: boolean; issues: string[] };
const add = (c: Ctx, file: string, line: number | undefined, message: string) =>
  c.issues.push(`${line === undefined ? file : `${file}:${line}`}: ${message}`);
function walk(dir: string, ext: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, ext, out);
    else if (p.endsWith(ext)) out.push(p);
  }
  return out.sort();
}
function switcher(k: string) {
  const p = '../'.repeat(k.split('/').length - 1);
  const en = k === 'AGENTS.md' ? '[简体中文](docs/zh-CN/AGENTS.md)' : `[简体中文](${p}zh-CN/${k})`;
  const zh = k === 'AGENTS.md' ? '[English](../../AGENTS.md)' : `[English](${p}../${k})`;
  return { en: `**English** | ${en}`, zh: `${zh} | **简体中文**` };
}
const blankFences = (raw: string) =>
  raw.replace(/^\s*(```|~~~)[\s\S]*?^\s*\1/gm, (m) => m.replace(/[^\n]/g, ''));
function checkSwitcher(c: Ctx, rel: string, raw: string, want: string, allowSkip: boolean) {
  const lines = raw.split(/\r?\n/);
  const h1 = lines.findIndex((l) => /^#\s+\S/.test(l));
  const i = lines.findIndex((l, idx) => h1 >= 0 && idx > h1 && l.trim() !== '');
  const first = i < 0 ? undefined : { line: i + 1, text: (lines[i] ?? '').trim() };
  if (first?.text === want) return true;
  const english = first?.text.startsWith('**English**') === true;
  if (!(allowSkip && !english))
    add(c, rel, first?.line, first ? `switcher should be "${want}"` : `missing switcher "${want}"`);
  return english;
}
function checkLinks(c: Ctx, rel: string, raw: string) {
  const lines = blankFences(raw)
    .replace(/`[^`]*`/g, '')
    .split(/\r?\n/);
  lines.forEach((line, i) => {
    for (const [, rawT = ''] of line.matchAll(LINK)) {
      const t = rawT.replace(/^<|>$/g, '').split('#')[0] ?? '';
      const gh = GH.test(t);
      const external = /^[a-z][a-z0-9+.-]*:/i.test(t) && !gh;
      if (!t || t.startsWith('//') || external) continue;
      const abs = gh ? join(c.root, t.replace(GH, '')) : resolve(c.root, dirname(rel), t);
      const missing =
        c.allow &&
        abs.startsWith(join(c.root, 'docs')) &&
        abs.endsWith('.md') &&
        !abs.startsWith(join(c.root, ZH)) &&
        existsSync(join(c.root, ZH, abs.slice(join(c.root, 'docs').length + 1)));
      if (!existsSync(abs) && !missing) add(c, rel, i + 1, `broken link "${t}"`);
    }
  });
}
function checkPurity(c: Ctx, rel: string, raw: string) {
  const lines = raw.split(/\r?\n/);
  lines.forEach((line, i) => {
    const sw = /^\*\*English\*\*\s*\|\s*\[简体中文\]/.test(line.trim());
    const bare = line.replace(/"[^"\n]*"|“[^”\n]*”|「[^」\n]*」/g, '');
    if (!sw && CJK.test(bare)) add(c, rel, i + 1, `Chinese text: ${line.trim().slice(0, 80)}`);
  });
}
function headings(raw: string): string {
  const clean = blankFences(raw);
  return Array.from(
    { length: 6 },
    (_, index) => (clean.match(new RegExp(`^#{${index + 1}}[ \\t]+\\S`, 'gm')) ?? []).length,
  ).join('/');
}
const relFiles = (root: string, dir: string) => {
  const base = join(root, dir);
  return walk(base, '.md').map((p) => p.slice(base.length + 1).replaceAll('\\', '/'));
};
function checkDocs(c: Ctx) {
  const { root } = c;
  const en = new Set(relFiles(root, 'docs').filter((p) => !p.startsWith('zh-CN/')));
  const zh = new Set(relFiles(root, ZH));
  if (existsSync(join(root, 'AGENTS.md'))) en.add('AGENTS.md');
  for (const key of [...new Set([...en, ...zh])].sort()) {
    const er = key === 'AGENTS.md' ? key : `docs/${key}`;
    const zr = `${ZH}/${key}`;
    const sw = switcher(key);
    const enRaw = en.has(key) ? readFileSync(join(root, er), 'utf8') : null;
    const zhRaw = zh.has(key) ? readFileSync(join(root, zr), 'utf8') : null;
    if (zhRaw !== null) {
      checkLinks(c, zr, zhRaw);
      checkSwitcher(c, zr, zhRaw, sw.zh, false);
      if (enRaw === null && !c.allow) add(c, zr, undefined, `missing English document ${er}`);
    }
    if (enRaw === null) continue;
    checkLinks(c, er, enRaw);
    if (!checkSwitcher(c, er, enRaw, sw.en, c.allow)) continue;
    checkPurity(c, er, enRaw);
    if (zhRaw === null) {
      add(c, er, undefined, `missing Simplified Chinese document ${zr}`);
      continue;
    }
    if (headings(enRaw) !== headings(zhRaw))
      add(
        c,
        er,
        undefined,
        `heading mismatch with ${zr}: ${headings(enRaw)} vs ${headings(zhRaw)}`,
      );
  }
}
function checkRoot(c: Ctx) {
  const { root } = c;
  const files = [
    ['README.md', /\*\*English\*\*\s*\|\s*\[简体中文\]\([^)]*README\.zh-CN\.md\)/, true],
    ['README.zh-CN.md', /\[English\]\([^)]*README\.md\)\s*\|\s*\*\*简体中文\*\*/, false],
    ['CHANGELOG.md', null, !c.allow],
    ['CONTRIBUTING.md', null, true],
  ] as const;
  if (existsSync(join(root, 'README.md')) !== existsSync(join(root, 'README.zh-CN.md')))
    add(c, 'README.md', undefined, 'README pair incomplete');
  const counts: string[] = [];
  for (const [file, re, purity] of files) {
    const abs = join(root, file);
    if (!existsSync(abs)) continue;
    const raw = readFileSync(abs, 'utf8');
    checkLinks(c, file, raw);
    if (re) counts.push(headings(raw));
    if (re && !re.test(raw)) add(c, file, undefined, 'missing README language switcher');
    if (purity) checkPurity(c, file, raw);
  }
  if (counts.length === 2 && counts[0] !== counts[1])
    add(c, 'README.md', undefined, 'README heading mismatch');
}
function checkRuntime(c: Ctx): number {
  let scanned = 0;
  for (const dir of ['src', 'extensions']) {
    for (const abs of walk(join(c.root, dir), '.ts')) {
      scanned++;
      const file = abs.slice(c.root.length + 1).replaceAll('\\', '/');
      readFileSync(abs, 'utf8')
        .split(/\r?\n/)
        .forEach((line, i) => {
          if (!CJK.test(line) || /^\s*(?:\/\/|\/\*|\*|-- )/.test(line)) return;
          let out = line.replace(/\s+\/\/.*$/, '');
          if (file === 'src/session-title.ts') {
            for (const pattern of titlePatterns) out = out.replace(pattern, '');
          }
          if (CJK.test(out)) add(c, file, i + 1, `Chinese string: ${out.trim().slice(0, 80)}`);
        });
    }
  }
  return scanned;
}
function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  const canonical = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return resolve(p);
    }
  };
  return canonical(fileURLToPath(import.meta.url)) === canonical(resolve(entry));
}
if (isDirectExecution()) {
  const args = process.argv.slice(2);
  const runtime = args.includes('--runtime');
  const c: Ctx = { root: DEFAULT_ROOT, allow: args.includes('--allow-missing-en'), issues: [] };
  checkDocs(c);
  checkRoot(c);
  const scanned = runtime ? checkRuntime(c) : 0;
  for (const issue of c.issues) console.error(issue);
  if (c.issues.length > 0) {
    console.error(`docs:check failed with ${c.issues.length} issue(s)`);
    process.exitCode = 1;
  } else console.log(`docs:check ok${runtime ? ` (${scanned} runtime files clean)` : ''}`);
}
