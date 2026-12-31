/**
 * Lightweight zero-dependency i18n helper for Context Loom Web UI.
 *
 * Default language:
 * 1. Explicit choice persisted in `localStorage('loom-lang')` (`'zh'` or `'en'`).
 * 2. Browser language (`navigator.language`): non-Chinese locales default to `'en'`;
 *    Chinese locales (and headless/test sandboxes without `navigator`) default to `'zh'`.
 */

export type Lang = 'zh' | 'en';

const STORAGE_KEY = 'loom-lang';

function isLang(value: unknown): value is Lang {
  return value === 'zh' || value === 'en';
}

function detectInitialLang(): Lang {
  try {
    const saved = typeof localStorage !== 'undefined' ? localStorage.getItem(STORAGE_KEY) : null;
    if (isLang(saved)) return saved;
  } catch {
    // Private browsing or sandboxed storage may disallow localStorage access.
  }
  try {
    if (typeof navigator !== 'undefined') {
      const raw =
        (typeof navigator.language === 'string' && navigator.language) ||
        (Array.isArray(navigator.languages) ? navigator.languages[0] : '') ||
        '';
      if (raw && !/^zh\b/i.test(raw)) return 'en';
    }
  } catch {
    // Fallback to zh when navigator is unavailable.
  }
  return 'zh';
}

let currentLang: Lang = detectInitialLang();
const listeners = new Set<(lang: Lang) => void>();

export function getLang(): Lang {
  return currentLang;
}

export function isEn(): boolean {
  return currentLang === 'en';
}

export function locale(): string {
  return currentLang === 'en' ? 'en-US' : 'zh-CN';
}

/** Return the Chinese or English UI string according to the active language. */
export function t(zh: string, en: string): string {
  return currentLang === 'en' ? en : zh;
}

export function canonicalProviderName(provider: string): string {
  const normalized = provider.trim().toLocaleLowerCase();
  return normalized === '未知供应商' || normalized === 'unknown provider'
    ? 'Unknown provider'
    : provider;
}

export function canonicalModelName(model: string): string {
  const normalized = model.trim().toLocaleLowerCase();
  return normalized === '未知模型' || normalized === 'unknown model' ? 'Unknown model' : model;
}

/** Localize backend sentinel labels (legacy Chinese and canonical English) only for display. */
export function displayProvider(name: string): string {
  if (canonicalProviderName(name) === 'Unknown provider')
    return t('未知供应商', 'Unknown Provider');
  return name;
}

export function displayModel(name: string): string {
  if (canonicalModelName(name) === 'Unknown model') return t('未知模型', 'Unknown Model');
  return name;
}

/** Localize backend session-title sentinels (legacy Chinese and canonical English) for display. */
export function displaySessionTitle(title: string): string {
  const audit = title.match(/^(?:Audit:|审核：)\s*(.*)$/su);
  if (audit) return t(`审核：${audit[1]}`, `Audit: ${audit[1]}`);
  const subagent = title.match(/^\[(?:Subagent|子 agent) · ([^\]]*)\]\s*(.*)$/su);
  if (subagent)
    return t(
      `[子 agent · ${subagent[1]}] ${subagent[2]}`,
      `[Subagent · ${subagent[1]}] ${subagent[2]}`,
    );
  if (title === 'Untitled session' || title === '未指定会话')
    return t('未指定会话', 'Untitled session');
  return title;
}

export function onLangChange(listener: (lang: Lang) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function setText(id: string, zh: string, en: string): void {
  if (typeof document === 'undefined') return;
  const el = document.getElementById(id);
  if (el) el.textContent = t(zh, en);
}

function setAttr(id: string, attr: string, zh: string, en: string): void {
  if (typeof document === 'undefined') return;
  const el = document.getElementById(id);
  if (el && typeof el.setAttribute === 'function') el.setAttribute(attr, t(zh, en));
}

function setSelectorText(selector: string, zh: string, en: string): void {
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return;
  const el = document.querySelector(selector);
  if (el) el.textContent = t(zh, en);
}

/** Update all static elements defined in `web/index.html` for the active language. */
export function applyStaticI18n(): void {
  if (typeof document === 'undefined') return;
  const root = (document as { documentElement?: HTMLElement }).documentElement;
  if (root) root.lang = currentLang === 'en' ? 'en' : 'zh-CN';

  setSelectorText('header > .brand-tag', '本地上下文管理', 'Local Context Manager');
  setAttr('theme-select', 'aria-label', '配色主题', 'Color Theme');
  setAttr('theme-select', 'title', '切换配色主题', 'Switch color theme');
  const themeSelect = document.getElementById('theme-select') as HTMLSelectElement | null;
  if (themeSelect && typeof themeSelect.querySelectorAll === 'function') {
    const themeMap: Record<string, [string, string]> = {
      auto: ['跟随系统', 'System'],
      pine: ['松林 · 浅色', 'Pine · Light'],
      slate: ['雾蓝 · 浅色', 'Slate · Light'],
      paper: ['暖纸 · 浅色', 'Paper · Light'],
      'pine-dark': ['松墨 · 深色', 'Pine · Dark'],
      midnight: ['午夜 · 深色', 'Midnight · Dark'],
    };
    for (const option of themeSelect.querySelectorAll('option')) {
      const pair = themeMap[option.value];
      if (pair) option.textContent = t(pair[0], pair[1]);
    }
  }

  const langBtn = document.getElementById('lang-toggle');
  if (langBtn) {
    // Show the target language on the toggle button so users immediately know what clicking does.
    langBtn.textContent = currentLang === 'en' ? '中文' : 'EN';
    if (typeof langBtn.setAttribute === 'function') {
      langBtn.setAttribute(
        'aria-label',
        currentLang === 'en' ? '切换语言为中文' : 'Switch language to English',
      );
      langBtn.setAttribute('title', currentLang === 'en' ? '切换为中文' : 'Switch to English');
    }
  }

  setText('settings-btn', '设置', 'Settings');
  setAttr('settings-btn', 'title', '打开设置', 'Open settings');

  setAttr('pi-sync-failures', 'aria-label', '历史同步失败来源', 'History sync failures');
  setAttr('pi-hidden-sessions', 'aria-label', '已隐藏会话', 'Hidden sessions');

  setSelectorText('#home .home-head h1', '会话', 'Sessions');
  setSelectorText(
    '#home .home-head p',
    '选择会话，查看每次请求的上下文与响应。',
    'Select a session to inspect every request context and response.',
  );
  setAttr('home-overview', 'aria-label', '所有会话总览', 'All Sessions Overview');
  setText('home-view-active', '会话', 'Sessions');
  setText('home-view-trash', '回收站', 'Trash');
  setAttr('session-workspace', 'aria-label', '按工作路径筛选', 'Filter by workspace path');
  const wsSelect = document.getElementById('session-workspace') as HTMLSelectElement | null;
  if (wsSelect && typeof wsSelect.querySelector === 'function') {
    const firstOpt = wsSelect.querySelector('option[value=""]');
    if (firstOpt && !firstOpt.textContent?.includes('(')) {
      firstOpt.textContent = t('全部路径', 'All Workspaces');
    }
  }
  setAttr('session-env', 'aria-label', '按环境筛选', 'Filter by environment');
  const envSelect = document.getElementById('session-env') as HTMLSelectElement | null;
  if (envSelect && typeof envSelect.querySelector === 'function') {
    const firstOpt = envSelect.querySelector('option[value=""]');
    if (firstOpt) {
      firstOpt.textContent = t('全部环境', 'All Environments');
    }
  }
  setAttr('session-search', 'placeholder', '搜索会话标题…', 'Search session titles…');
  setAttr('session-search', 'aria-label', '搜索会话标题', 'Search session titles');
  setText('session-search-clear', '清除', 'Clear');
  setAttr('session-quick-filters', 'aria-label', '快捷清理筛选', 'Quick cleanup filters');
  setSelectorText('#session-quick-filters .quick-filters-label', '快捷筛选', 'Quick Filters');
  setText('quick-filter-duplicates', '重复标题', 'Duplicate Titles');
  setText('quick-filter-dead-workspace', '失效/临时目录', 'Missing / Temp Dir');
  setText('quick-filter-empty-failed', '空/中断会话', 'Empty / Interrupted');
  setText('quick-filter-subagent', '子代理/自动任务', 'Subagent / Auto');
  setText('quick-filter-stale-30d', '30 天前', '> 30d Old');
  setText('quick-filter-stale-90d', '90 天前', '> 90d Old');
  setText(
    'select-older-duplicates',
    '全选旧重复（保留最新）',
    'Select older duplicates (keep latest)',
  );
  setText('restore-sessions', '恢复所选', 'Restore Selected');
  setText('delete-sessions', '删除所选', 'Delete Selected');
  setAttr(
    'select-all-sessions',
    'aria-label',
    '选择当前页所有项',
    'Select all items on current page',
  );
  setSelectorText('#home thead th:nth-child(2)', '会话标题', 'Session');
  setAttr('session-agent-filter', 'aria-label', '按 Agent 筛选', 'Filter by Agent');
  setSelectorText('#session-agent-filter option[value="proxy"]', '代理', 'Proxy');
  setSelectorText('#sort-requests button', '请求数', 'Requests');
  setSelectorText('#sort-tokens button', 'Token 使用总数', 'Total Tokens');
  setSelectorText('#sort-cost button', '估算花费（美元）', 'Est. Cost (USD)');
  setSelectorText('#sort-model button', '最近模型', 'Latest Model');
  setSelectorText('#sort-updated button', '最近更新', 'Last Updated');
  setAttr('session-pagination', 'aria-label', '会话分页', 'Session pagination');

  setSelectorText('#session-page .back-link', '← 返回会话列表', '← Back to Sessions');
  setAttr('session-overview', 'aria-label', '会话总览', 'Session Overview');
  setAttr('cache-chart', 'aria-label', '缓存命中率折线图', 'Cache Hit Rate Chart');
  setAttr('context-chart', 'aria-label', '上下文大小折线图', 'Context Size Chart');
  setAttr('token-map', 'aria-label', '上下文 Token 分布', 'Context Token Breakdown');
  setText('conversation', '上下文', 'Context');
  setText('raw', '原文 · 请求／响应', 'Raw · Req / Res');
  setAttr('toolbar-prev', 'aria-label', '上一条请求', 'Previous request');
  setAttr('toolbar-prev', 'title', '上一条请求', 'Previous request');
  setAttr('toolbar-next', 'aria-label', '下一条请求', 'Next request');
  setAttr('toolbar-next', 'title', '下一条请求', 'Next request');
  setText('export-request', '导出 ▾', 'Export ▾');
  setAttr('export-request', 'title', '导出或复制当前请求', 'Export or copy current request');
  setText('export-md', '导出 Markdown (.md)', 'Export Markdown (.md)');
  setText('export-txt', '导出纯文本 (.txt)', 'Export Plain Text (.txt)');
  setText('export-copy-md', '复制 Markdown', 'Copy Markdown');
  setText('export-copy-txt', '复制纯文本', 'Copy Plain Text');
  setText('delete', '删除此请求', 'Delete Request');

  setText('confirm-modal-title', '确认操作', 'Confirm Action');
  setText('confirm-modal-cancel', '取消', 'Cancel');
  setText('confirm-modal-ok', '确定', 'Confirm');
  setAttr('back-to-top', 'aria-label', '回到顶部', 'Back to top');
  setAttr('back-to-top', 'title', '回到顶部', 'Back to top');
}

export function setLang(next: Lang, options: { persist?: boolean; notify?: boolean } = {}): void {
  const changed = currentLang !== next;
  currentLang = next;
  if (options.persist !== false) {
    try {
      if (typeof localStorage !== 'undefined') localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // Ignore storage write errors in restricted contexts.
    }
  }
  applyStaticI18n();
  if (changed && options.notify !== false) {
    for (const listener of listeners) {
      try {
        listener(next);
      } catch {
        // Keep other listeners running if one fails.
      }
    }
  }
}

export function initLangToggle(onToggled?: (lang: Lang) => void): void {
  currentLang = detectInitialLang();
  applyStaticI18n();
  const btn = document.getElementById('lang-toggle');
  if (!btn) return;
  btn.addEventListener('click', () => {
    const next: Lang = currentLang === 'en' ? 'zh' : 'en';
    setLang(next, { persist: true, notify: true });
    onToggled?.(next);
  });
}
