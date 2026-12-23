import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadWebAppSource, runWebApp } from './load-web-app.ts';

class FakeNode {
  textContent = '';
  value = '';
  lang = '';
  attrs = new Map<string, string>();
  children: FakeNode[] = [];
  listeners = new Map<string, Array<() => void>>();

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }
  addEventListener(type: string, cb: () => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(cb);
    this.listeners.set(type, list);
  }
  click(): void {
    for (const cb of this.listeners.get('click') ?? []) cb();
  }
  querySelectorAll(): FakeNode[] {
    return this.children;
  }
  querySelector(): FakeNode | null {
    return this.children[0] ?? null;
  }
}

async function loadI18n(options?: { navigatorLanguage?: string; storedLang?: string | null }) {
  const source = await loadWebAppSource(new URL('../web/i18n.ts', import.meta.url));
  const byId = new Map<string, FakeNode>();
  const bySelector = new Map<string, FakeNode>();
  const storage = new Map<string, string>();
  if (options?.storedLang) storage.set('loom-lang', options.storedLang);

  const ensureId = (id: string) => {
    let node = byId.get(id);
    if (!node) {
      node = new FakeNode();
      byId.set(id, node);
    }
    return node;
  };
  const ensureSel = (sel: string) => {
    let node = bySelector.get(sel);
    if (!node) {
      node = new FakeNode();
      bySelector.set(sel, node);
    }
    return node;
  };

  for (const id of [
    'lang-toggle',
    'settings-btn',
    'home-view-active',
    'home-view-trash',
    'conversation',
    'raw',
    'delete',
    'confirm-modal-cancel',
    'confirm-modal-ok',
    'theme-select',
  ]) {
    ensureId(id);
  }
  const themeAuto = new FakeNode();
  themeAuto.value = 'auto';
  const themeDark = new FakeNode();
  themeDark.value = 'pine-dark';
  ensureId('theme-select').children.push(themeAuto, themeDark);

  for (const sel of [
    'header > .brand-tag',
    '#home .home-head h1',
    '#session-page .back-link',
    '#sort-cost button',
  ]) {
    ensureSel(sel);
  }

  const rootEl = new FakeNode();
  const sandbox: Record<string, unknown> = {
    document: {
      documentElement: rootEl,
      getElementById: (id: string) => byId.get(id) ?? null,
      querySelector: (sel: string) => bySelector.get(sel) ?? null,
    },
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    },
    ...(options?.navigatorLanguage !== undefined
      ? { navigator: { language: options.navigatorLanguage } }
      : {}),
  };

  runWebApp(`${source}\nglobalThis.__i18n = __exports;`, sandbox);
  const mod = sandbox.__i18n as typeof import('../web/i18n.ts');
  return { mod, byId, bySelector, rootEl, storage, themeAuto, themeDark };
}

test('defaults to zh when navigator is absent, follows browser language otherwise, and prefers localStorage', async () => {
  const headless = await loadI18n();
  assert.equal(headless.mod.getLang(), 'zh');

  const enBrowser = await loadI18n({ navigatorLanguage: 'en-US' });
  assert.equal(enBrowser.mod.getLang(), 'en');
  assert.equal(enBrowser.mod.locale(), 'en-US');

  const zhBrowser = await loadI18n({ navigatorLanguage: 'zh-CN' });
  assert.equal(zhBrowser.mod.getLang(), 'zh');
  assert.equal(zhBrowser.mod.locale(), 'zh-CN');

  const storedOverride = await loadI18n({ navigatorLanguage: 'en-US', storedLang: 'zh' });
  assert.equal(storedOverride.mod.getLang(), 'zh');
});

test('clicking #lang-toggle switches language, persists choice, updates static DOM, and notifies listeners', async () => {
  const { mod, byId, bySelector, rootEl, storage, themeAuto, themeDark } = await loadI18n({
    navigatorLanguage: 'zh-CN',
  });
  const events: string[] = [];
  mod.onLangChange((lang) => events.push(`listener:${lang}`));
  mod.initLangToggle((lang) => events.push(`toggled:${lang}`));

  assert.equal(mod.getLang(), 'zh');
  assert.equal(rootEl.lang, 'zh-CN');
  assert.equal(byId.get('lang-toggle')?.textContent, 'EN');
  assert.equal(byId.get('settings-btn')?.textContent, '设置');
  assert.equal(mod.displayProvider('未知供应商'), '未知供应商');
  assert.equal(mod.displayProvider('Unknown provider'), '未知供应商');
  assert.equal(mod.displayModel('未知模型'), '未知模型');
  assert.equal(mod.displayModel('Unknown model'), '未知模型');
  assert.equal(mod.displaySessionTitle('Audit: 检查'), '审核：检查');
  assert.equal(mod.displaySessionTitle('审核：检查'), '审核：检查');
  assert.equal(mod.displaySessionTitle('[Subagent · scout] task'), '[子 agent · scout] task');
  assert.equal(mod.displaySessionTitle('[子 agent · scout] task'), '[子 agent · scout] task');
  assert.equal(mod.displaySessionTitle('Untitled session'), '未指定会话');
  assert.equal(mod.displaySessionTitle('未指定会话'), '未指定会话');

  // Switch to English
  byId.get('lang-toggle')?.click();
  assert.equal(mod.getLang(), 'en');
  assert.equal(storage.get('loom-lang'), 'en');
  assert.equal(rootEl.lang, 'en');
  assert.equal(byId.get('lang-toggle')?.textContent, '中文');
  assert.equal(byId.get('settings-btn')?.textContent, 'Settings');
  assert.equal(byId.get('conversation')?.textContent, 'Context');
  assert.equal(bySelector.get('#home .home-head h1')?.textContent, 'Sessions');
  assert.equal(bySelector.get('#session-page .back-link')?.textContent, '← Back to Sessions');
  assert.equal(themeAuto.textContent, 'System');
  assert.equal(themeDark.textContent, 'Pine · Dark');
  assert.equal(mod.displayProvider('未知供应商'), 'Unknown Provider');
  assert.equal(mod.displayProvider('Unknown provider'), 'Unknown Provider');
  assert.equal(mod.displayProvider('OpenAI'), 'OpenAI');
  assert.equal(mod.displayModel('未知模型'), 'Unknown Model');
  assert.equal(mod.displayModel('Unknown model'), 'Unknown Model');
  assert.equal(mod.displaySessionTitle('审核：检查'), 'Audit: 检查');
  assert.equal(mod.displaySessionTitle('Audit: 检查'), 'Audit: 检查');
  assert.equal(mod.displaySessionTitle('[子 agent · scout] task'), '[Subagent · scout] task');
  assert.equal(mod.displaySessionTitle('[Subagent · scout] task'), '[Subagent · scout] task');
  assert.equal(mod.displaySessionTitle('未指定会话'), 'Untitled session');
  assert.equal(mod.displaySessionTitle('Untitled session'), 'Untitled session');
  assert.deepEqual(events, ['listener:en', 'toggled:en']);

  // Switch back to Chinese
  byId.get('lang-toggle')?.click();
  assert.equal(mod.getLang(), 'zh');
  assert.equal(storage.get('loom-lang'), 'zh');
  assert.equal(rootEl.lang, 'zh-CN');
  assert.equal(byId.get('lang-toggle')?.textContent, 'EN');
  assert.equal(byId.get('settings-btn')?.textContent, '设置');
  assert.equal(bySelector.get('#home .home-head h1')?.textContent, '会话');
  assert.deepEqual(events, ['listener:en', 'toggled:en', 'listener:zh', 'toggled:zh']);
});
