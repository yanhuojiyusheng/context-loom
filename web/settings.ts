import {
  api,
  copyTextToClipboard,
  getThemeChoice,
  node,
  onThemeChange,
  setThemeChoice,
  showToast,
  THEME_CHOICES,
  type ThemeChoice,
  themeLabel,
} from './dom.js';
import { formatBytes } from './format.js';
import { getLang, isEn, type Lang, setLang, t } from './i18n.js';
import type { LoomSettings, LoomSettingsResponse } from './types.js';

const DEFAULT_PLACEHOLDER_ZH = '[已由 Context Loom 省略工具输出：{name}，约 {tokens} tokens]';
const DEFAULT_PLACEHOLDER_EN = '[Tool output omitted by Context Loom: {name}, ~{tokens} tokens]';

const PROXY_PRESETS = [
  { label: 'OpenAI', url: 'https://api.openai.com/v1' },
  { label: 'Anthropic', url: 'https://api.anthropic.com' },
  { label: 'Google', url: 'https://generativelanguage.googleapis.com' },
  { label: 'DeepSeek', url: 'https://api.deepseek.com/v1' },
] as const;

let settingsOpen = false;
let currentData: LoomSettingsResponse | null = null;
let loadingSettings = false;
let savingSettings = false;
let templateDraftValue: string | null = null;
let proxyUpstreamDraft: string = PROXY_PRESETS[0].url;

export const settingsEnv = {
  onClose: (): void => {},
  onSettingsChanged: (_settings: LoomSettings): void => {},
};

onThemeChange((choice) => {
  if (!settingsOpen) return;
  const select = document.getElementById('setting-theme') as HTMLSelectElement | null;
  if (select && select.value !== choice) select.value = choice;
});

export function isSettingsOpen(): boolean {
  return settingsOpen;
}

export function getCachedSettings(): LoomSettings | null {
  return currentData?.settings ?? null;
}

export async function openSettingsPage(): Promise<void> {
  const page = document.getElementById('settings-page');
  const btn = document.getElementById('settings-btn');
  if (!page) return;
  settingsOpen = true;
  templateDraftValue = null;
  if (btn) btn.setAttribute('aria-pressed', 'true');
  const home = document.getElementById('home');
  const sessionPage = document.getElementById('session-page');
  if (home) home.hidden = true;
  if (sessionPage) sessionPage.hidden = true;
  page.hidden = false;
  if (!currentData) {
    page.replaceChildren(node('div', t('正在读取设置…', 'Loading settings…'), 'empty is-loading'));
  }
  await loadSettingsPage();
}

export function closeSettingsPage(): void {
  if (!settingsOpen) return;
  settingsOpen = false;
  const page = document.getElementById('settings-page');
  const btn = document.getElementById('settings-btn');
  if (page) page.hidden = true;
  if (btn) btn.setAttribute('aria-pressed', 'false');
  settingsEnv.onClose();
}

export async function loadSettingsPage(): Promise<void> {
  if (loadingSettings) return;
  loadingSettings = true;
  try {
    currentData = await api<LoomSettingsResponse>('/api/settings');
    settingsEnv.onSettingsChanged(currentData.settings);
    if (settingsOpen) renderSettingsPage();
  } catch (error) {
    const page = document.getElementById('settings-page');
    if (page && settingsOpen) {
      page.replaceChildren(
        node(
          'div',
          t(
            `读取设置失败：${error instanceof Error ? error.message : String(error)}`,
            `Failed to load settings: ${error instanceof Error ? error.message : String(error)}`,
          ),
          'note note-warn',
        ),
      );
    }
  } finally {
    loadingSettings = false;
  }
}

async function savePatch(
  patch: Partial<LoomSettings>,
  successMessage: string,
  options: { clearsTemplateDraft?: boolean } = {},
): Promise<boolean> {
  if (savingSettings) {
    showToast(t('正在保存上一项设置，请稍候', 'Saving previous setting, please wait'));
    if (settingsOpen) renderSettingsPage(true);
    return false;
  }
  savingSettings = true;
  const submittedTemplateDraft = options.clearsTemplateDraft ? templateDraftValue : undefined;
  try {
    const result = await api<{ settings: LoomSettings }>('/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    });
    currentData = { ...(currentData ?? { settings: result.settings }), settings: result.settings };
    if (options.clearsTemplateDraft && templateDraftValue === submittedTemplateDraft)
      templateDraftValue = null;
    settingsEnv.onSettingsChanged(result.settings);
    if (settingsOpen) renderSettingsPage(true);
    showToast(successMessage);
    return true;
  } catch (error) {
    showToast(
      t(
        `保存失败：${error instanceof Error ? error.message : String(error)}`,
        `Save failed: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
    // Re-rendering from currentData reverts toggle/select controls while keeping unsaved template text.
    if (settingsOpen) renderSettingsPage(true);
    return false;
  } finally {
    savingSettings = false;
  }
}

export function rerenderSettingsPage(): void {
  if (settingsOpen) renderSettingsPage(true);
}

function panelOrigin(proxyBase: string): string {
  try {
    return new URL(proxyBase).origin;
  } catch {
    return proxyBase.replace(/\/proxy\/?$/, '');
  }
}

function buildProxyUrl(proxyBase: string, rawUpstream: string): { url: string; valid: boolean } {
  const trimmed = rawUpstream.trim().replace(/\/+$/, '');
  if (!trimmed) return { url: '', valid: false };
  if (typeof URL === 'function') {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return { url: '', valid: false };
      }
      return { url: `${proxyBase}${encodeURIComponent(trimmed)}`, valid: true };
    } catch {
      return { url: '', valid: false };
    }
  }
  if (!/^https?:\/\/[^/\s]+/i.test(trimmed)) return { url: '', valid: false };
  return { url: `${proxyBase}${encodeURIComponent(trimmed)}`, valid: true };
}

function createCopyAction(getValue: () => string, label: string, copiedToast: string): HTMLElement {
  const btn = node('button', label, 'settings-copy-btn') as HTMLButtonElement;
  btn.type = 'button';
  btn.addEventListener('click', () => {
    const text = getValue();
    if (!text) return;
    void copyTextToClipboard(text).then((ok) => {
      if (ok) showToast(copiedToast);
      else showToast(t('复制失败，请手动选中复制', 'Copy failed; please copy manually'));
    });
  });
  return btn;
}

function createKvRow(label: string, value: string, copyable = true): HTMLElement {
  const row = node('div', undefined, 'settings-kv-row');
  row.append(node('span', label, 'settings-kv-label'));
  const valWrap = node('div', undefined, 'settings-kv-value-wrap');
  valWrap.append(node('code', value, 'settings-kv-value mono'));
  if (copyable && value) {
    valWrap.append(
      createCopyAction(() => value, t('复制', 'Copy'), t(`已复制${label}`, `${label} copied`)),
    );
  }
  row.append(valWrap);
  return row;
}

function createStatTile(label: string, primary: string, detail: string): HTMLElement {
  const tile = node('div', undefined, 'settings-stat');
  tile.append(
    node('div', label, 'settings-stat-label'),
    node('div', primary, 'settings-stat-value mono'),
    node('div', detail, 'settings-stat-detail muted'),
  );
  return tile;
}

function renderSettingsPage(preserveTemplateDraft = false): void {
  const page = document.getElementById('settings-page');
  if (!page || !currentData) return;
  const preservedTemplateValue = preserveTemplateDraft
    ? (templateDraftValue ?? undefined)
    : undefined;
  const { settings, info } = currentData;

  const container = node('div', undefined, 'settings-shell');

  // Top bar
  const head = node('div', undefined, 'settings-head');
  const back = node('button', t('← 返回', '← Back'), 'settings-back') as HTMLButtonElement;
  back.type = 'button';
  back.addEventListener('click', () => closeSettingsPage());
  const titleWrap = node('div', undefined, 'settings-title-wrap');
  titleWrap.append(
    node('h1', t('设置', 'Settings')),
    node(
      'p',
      t(
        '管理界面偏好、上下文编辑规则与本地服务运行状态。所有记录均保存在本机，绝不上传云端。',
        'Manage interface preferences, context editing behavior, and local service status. All data stays on this machine.',
      ),
      'muted',
    ),
  );
  head.append(back, titleWrap);
  container.append(head);

  // Card 1: Appearance & Context Editing Preferences
  const prefCard = node('section', undefined, 'settings-card');
  prefCard.append(
    node('h2', t('界面与编辑偏好', 'Appearance & Editing'), 'settings-card-title'),
    node(
      'p',
      t(
        '即时调整界面语言与配色主题，并配置编辑模式下的草稿生效节奏与工具输出占位模板。',
        'Customize UI language and theme, plus draft apply behavior and tool output replacement templates.',
      ),
      'settings-card-desc muted',
    ),
  );

  // Language row
  const langRow = node('div', undefined, 'settings-row');
  const langInfo = node('div', undefined, 'settings-row-info');
  langInfo.append(
    node('div', t('界面语言', 'Interface Language'), 'settings-label'),
    node(
      'div',
      t(
        '与顶栏切换按钮实时同步，仅保存在当前浏览器。',
        'Stays in sync with the top-right toggle and persists in this browser.',
      ),
      'settings-hint muted',
    ),
  );
  const langSelect = node('select', undefined, 'settings-select') as HTMLSelectElement;
  langSelect.id = 'setting-language';
  langSelect.name = 'language';
  langSelect.setAttribute('aria-label', t('界面语言', 'Interface Language'));
  const optZh = node('option', '简体中文') as HTMLOptionElement;
  optZh.value = 'zh';
  const optEn = node('option', 'English') as HTMLOptionElement;
  optEn.value = 'en';
  langSelect.append(optZh, optEn);
  langSelect.value = getLang();
  langSelect.addEventListener('change', () => {
    const next: Lang = langSelect.value === 'en' ? 'en' : 'zh';
    if (next === getLang()) return;
    setLang(next);
    showToast(next === 'en' ? 'Switched to English' : '已切换为中文');
  });
  langRow.append(langInfo, langSelect);
  prefCard.append(langRow);

  // Theme row
  const themeRow = node('div', undefined, 'settings-row');
  const themeInfo = node('div', undefined, 'settings-row-info');
  themeInfo.append(
    node('div', t('配色主题', 'Color Theme'), 'settings-label'),
    node(
      'div',
      t(
        '默认跟随操作系统浅色/深色模式，与顶栏主题选择器实时同步。',
        'Follows OS light/dark preference by default; synced with the header theme picker.',
      ),
      'settings-hint muted',
    ),
  );
  const themeSelect = node('select', undefined, 'settings-select') as HTMLSelectElement;
  themeSelect.id = 'setting-theme';
  themeSelect.name = 'theme';
  themeSelect.setAttribute('aria-label', t('配色主题', 'Color Theme'));
  for (const choice of THEME_CHOICES) {
    const opt = node('option', themeLabel(choice)) as HTMLOptionElement;
    opt.value = choice;
    themeSelect.append(opt);
  }
  themeSelect.value = getThemeChoice();
  themeSelect.addEventListener('change', () => {
    setThemeChoice(themeSelect.value as ThemeChoice, true);
  });
  themeRow.append(themeInfo, themeSelect);
  prefCard.append(themeRow);

  // Apply mode row
  const applyRow = node('div', undefined, 'settings-row');
  const applyInfo = node('div', undefined, 'settings-row-info');
  applyInfo.append(
    node('div', t('草稿生效方式', 'Draft Apply Mode'), 'settings-label'),
    node(
      'div',
      t(
        '默认「手动应用」：编辑实时存草稿，确认后再点击「应用到下一次请求」，避免半成品发往上游。',
        'Default "Manual": edits are saved as drafts until you click "Apply to Next Request", preventing half-finished edits from being forwarded.',
      ),
      'settings-hint muted',
    ),
  );
  const applySelect = node('select', undefined, 'settings-select') as HTMLSelectElement;
  applySelect.id = 'setting-default-apply-mode';
  applySelect.name = 'defaultApplyMode';
  applySelect.setAttribute('aria-label', t('草稿生效方式', 'Draft Apply Mode'));
  const optManual = node(
    'option',
    t('手动点击「应用」生效（推荐）', 'Apply manually on click (Recommended)'),
  ) as HTMLOptionElement;
  optManual.value = 'manual';
  const optAuto = node(
    'option',
    t('保存草稿即自动生效', 'Auto-apply on draft save'),
  ) as HTMLOptionElement;
  optAuto.value = 'auto';
  applySelect.append(optManual, optAuto);
  applySelect.value = settings.edit.defaultApplyMode;
  applySelect.addEventListener('change', () => {
    const next = applySelect.value === 'auto' ? 'auto' : 'manual';
    void savePatch(
      { edit: { ...settings.edit, defaultApplyMode: next } },
      next === 'auto'
        ? t('已切换为保存即自动生效', 'Switched to auto-apply on save')
        : t('已切换为手动点击应用生效', 'Switched to manual apply'),
    );
  });
  applyRow.append(applyInfo, applySelect);
  prefCard.append(applyRow);

  // Placeholder template row
  const tplRow = node('div', undefined, 'settings-row settings-row-stack');
  const tplInfo = node('div', undefined, 'settings-row-info');
  tplInfo.append(
    node('div', t('工具输出清空占位模板', 'Tool Output Placeholder Template'), 'settings-label'),
    node(
      'div',
      t(
        '清空冗长工具输出时保留 tool_call / tool_result 配对骨架，并将输出替换为此文本。支持变量：{name}（工具名）、{tokens}（原估算 token 数）。',
        'Replaces verbose tool outputs while preserving tool_call / tool_result pairing. Variables: {name} (tool name), {tokens} (estimated original tokens).',
      ),
      'settings-hint muted',
    ),
  );
  const tplControls = node('div', undefined, 'settings-tpl-controls');
  const tplInput = node('input', undefined, 'settings-input') as HTMLInputElement;
  tplInput.id = 'setting-placeholder-template';
  tplInput.name = 'toolPlaceholderTemplate';
  tplInput.type = 'text';
  tplInput.maxLength = 500;
  tplInput.value = preservedTemplateValue ?? settings.edit.toolPlaceholderTemplate;
  tplInput.setAttribute(
    'aria-label',
    t('工具输出清空占位模板', 'Tool Output Placeholder Template'),
  );
  const previewPrefix = t('预览：', 'Preview: ');
  const tplPreview = node(
    'div',
    `${previewPrefix}${tplInput.value.replaceAll('{name}', 'bash').replaceAll('{tokens}', '14,200')}`,
    'settings-preview mono',
  );
  tplInput.addEventListener('input', () => {
    templateDraftValue = tplInput.value;
    tplPreview.textContent = `${previewPrefix}${tplInput.value.replaceAll('{name}', 'bash').replaceAll('{tokens}', '14,200')}`;
  });
  const tplBtns = node('div', undefined, 'settings-btn-group');
  const saveTplBtn = node(
    'button',
    t('保存模板', 'Save Template'),
    'btn-primary',
  ) as HTMLButtonElement;
  saveTplBtn.type = 'button';
  saveTplBtn.addEventListener('click', () => {
    templateDraftValue = tplInput.value;
    const val = tplInput.value.trim();
    if (!val) {
      showToast(t('占位模板不能为空', 'Placeholder template cannot be empty'));
      return;
    }
    void savePatch(
      { edit: { ...settings.edit, toolPlaceholderTemplate: val } },
      t('占位模板已保存', 'Placeholder template saved'),
      { clearsTemplateDraft: true },
    );
  });
  const resetTplBtn = node('button', t('恢复默认', 'Reset Default')) as HTMLButtonElement;
  resetTplBtn.type = 'button';
  resetTplBtn.addEventListener('click', () => {
    const defaultTpl = isEn() ? DEFAULT_PLACEHOLDER_EN : DEFAULT_PLACEHOLDER_ZH;
    templateDraftValue = defaultTpl;
    tplInput.value = defaultTpl;
    tplPreview.textContent = `${previewPrefix}${defaultTpl.replaceAll('{name}', 'bash').replaceAll('{tokens}', '14,200')}`;
    void savePatch(
      { edit: { ...settings.edit, toolPlaceholderTemplate: defaultTpl } },
      t('已恢复默认占位模板', 'Default placeholder template restored'),
      { clearsTemplateDraft: true },
    );
  });
  tplBtns.append(saveTplBtn, resetTplBtn);
  tplControls.append(tplInput, tplBtns);
  tplRow.append(tplInfo, tplControls, tplPreview);
  prefCard.append(tplRow);
  container.append(prefCard);

  // Card 2: Service & Storage Overview
  if (info) {
    const serviceCard = node('section', undefined, 'settings-card');
    const serviceHead = node('div', undefined, 'settings-card-head');
    const headLeft = node('div', undefined, 'settings-card-head-left');
    headLeft.append(
      node('h2', t('服务与存储概览', 'Service & Storage'), 'settings-card-title'),
      node(
        'span',
        t('仅本机回环 · Pi 只读同步', 'Loopback Only · Pi Read-Only'),
        'settings-badge is-ok',
      ),
    );
    const refreshBtn = node(
      'button',
      t('刷新状态', 'Refresh'),
      'settings-copy-btn',
    ) as HTMLButtonElement;
    refreshBtn.type = 'button';
    refreshBtn.addEventListener('click', () => {
      void loadSettingsPage().then(() => {
        showToast(t('已刷新服务与存储状态', 'Service & storage status refreshed'));
      });
    });
    serviceHead.append(headLeft, refreshBtn);
    serviceCard.append(
      serviceHead,
      node(
        'p',
        t(
          '代理仅监听 127.0.0.1，转发时剥离认证密钥、绝不写入磁盘；Pi 历史同步默认只读、编辑仅在代理层生效（仅在首页删除会话时显式勾选才将 Pi 文件移入 7 天回收站）。',
          'Proxy binds strictly to 127.0.0.1 and strips auth headers before persistence. Pi history sync is read-only by default and context edits apply solely at the proxy layer (Pi files are only moved into 7-day Trash when explicitly opted in during session deletion).',
        ),
        'settings-card-desc muted',
      ),
    );

    const statsGrid = node('div', undefined, 'settings-stats');
    const versionText = info.version ? `v${info.version}` : '—';
    const pidText =
      typeof info.pid === 'number'
        ? t(`进程 PID ${info.pid}`, `PID ${info.pid}`)
        : t('本机后台服务', 'Local daemon');
    statsGrid.append(createStatTile(t('版本与进程', 'Version & Process'), versionText, pidText));

    if (info.storage) {
      const s = info.storage;
      statsGrid.append(
        createStatTile(
          t('SQLite 数据库', 'SQLite Database'),
          formatBytes(s.databaseBytes),
          s.walBytes > 0
            ? t(`WAL 日志 ${formatBytes(s.walBytes)}`, `WAL ${formatBytes(s.walBytes)}`)
            : t('WAL 已合并', 'WAL clean'),
        ),
        createStatTile(
          t('日志与备份', 'Logs & Backups'),
          formatBytes(s.logBytes + s.backupBytes),
          s.backupCount > 0
            ? t(
                `日志 ${formatBytes(s.logBytes)} · ${s.backupCount} 份备份`,
                `Logs ${formatBytes(s.logBytes)} · ${s.backupCount} ${s.backupCount === 1 ? 'backup' : 'backups'}`,
              )
            : t(
                `日志 ${formatBytes(s.logBytes)} · 0 份备份`,
                `Logs ${formatBytes(s.logBytes)} · 0 backups`,
              ),
        ),
        createStatTile(
          t('数据目录总占用', 'Total Footprint'),
          formatBytes(s.totalBytes),
          s.otherBytes > 0
            ? t(
                `含离线暂存 ${formatBytes(s.otherBytes)}`,
                `Incl. ${formatBytes(s.otherBytes)} other`,
              )
            : t('不含模型密钥', 'No credentials stored'),
        ),
      );
    }
    serviceCard.append(statsGrid);

    const kvList = node('div', undefined, 'settings-kv-list');
    kvList.append(
      createKvRow(t('面板地址', 'Panel URL'), panelOrigin(info.proxyBase)),
      createKvRow(t('数据目录', 'Data Directory'), info.dataDir),
    );
    if (info.diagnosticLog) {
      kvList.append(createKvRow(t('诊断日志', 'Diagnostic Log'), info.diagnosticLog));
    }
    if (info.piRoots.length > 0) {
      for (let i = 0; i < info.piRoots.length; i++) {
        const rootPath = info.piRoots[i] ?? '';
        const label =
          info.piRoots.length === 1
            ? t('Pi 同步目录', 'Pi Sync Root')
            : t(`Pi 同步目录 #${i + 1}`, `Pi Sync Root #${i + 1}`);
        kvList.append(createKvRow(label, rootPath));
      }
    } else {
      kvList.append(
        createKvRow(t('Pi 同步目录', 'Pi Sync Root'), t('未配置', 'Not configured'), false),
      );
    }
    serviceCard.append(kvList);

    serviceCard.append(
      node(
        'div',
        t(
          '离线维护命令（终端执行）：loom logs 查看诊断 · loom backup <file> 备份 · loom prune 清理旧记录 · loom storage report 查看空间',
          'CLI maintenance: loom logs (diagnostics) · loom backup <file> · loom prune · loom storage report',
        ),
        'settings-cli-hint mono',
      ),
    );
    container.append(serviceCard);

    // Card 3: Proxy URL Builder
    const proxyCard = node('section', undefined, 'settings-card');
    proxyCard.append(
      node('h2', t('本地代理地址生成器', 'Local Proxy URL Builder'), 'settings-card-title'),
      node(
        'p',
        t(
          'Pi 扩展会自动接管模型流量。如果你需要手动验证或将其他工具的 Base URL 经本机代理转发（支持 OpenAI Chat Completions / Responses、Anthropic Messages、Google Interactions），可在下方生成编码后的本地代理地址：',
          'The Pi extension routes traffic automatically. To test manually or forward another client through this local proxy (OpenAI Chat Completions / Responses, Anthropic Messages, Google Interactions), build an encoded proxy URL below:',
        ),
        'settings-card-desc muted',
      ),
    );

    const chips = node('div', undefined, 'settings-preset-chips');
    const upstreamInput = node('input', undefined, 'settings-input mono') as HTMLInputElement;
    upstreamInput.id = 'setting-proxy-upstream';
    upstreamInput.type = 'url';
    upstreamInput.placeholder = 'https://api.openai.com/v1';
    upstreamInput.value = proxyUpstreamDraft;
    upstreamInput.setAttribute('aria-label', t('上游 Base URL', 'Upstream Base URL'));

    const outputCode = node('code', '', 'settings-code mono');
    const copyProxyBtn = node(
      'button',
      t('复制代理地址', 'Copy Proxy URL'),
      'btn-primary',
    ) as HTMLButtonElement;
    copyProxyBtn.type = 'button';

    const syncProxyPreview = () => {
      const built = buildProxyUrl(info.proxyBase, upstreamInput.value);
      outputCode.textContent = built.valid
        ? built.url
        : t(
            '请输入有效的 http:// 或 https:// 上游地址',
            'Enter a valid http:// or https:// upstream URL',
          );
      outputCode.className = built.valid ? 'settings-code mono' : 'settings-code mono is-invalid';
      copyProxyBtn.disabled = !built.valid;
    };

    for (const preset of PROXY_PRESETS) {
      const chip = node('button', preset.label, 'settings-chip') as HTMLButtonElement;
      chip.id = `setting-proxy-preset-${preset.label.toLowerCase()}`;
      chip.type = 'button';
      chip.addEventListener('click', () => {
        proxyUpstreamDraft = preset.url;
        upstreamInput.value = preset.url;
        syncProxyPreview();
      });
      chips.append(chip);
    }

    upstreamInput.addEventListener('input', () => {
      proxyUpstreamDraft = upstreamInput.value;
      syncProxyPreview();
    });
    copyProxyBtn.addEventListener('click', () => {
      const built = buildProxyUrl(info.proxyBase, upstreamInput.value);
      if (!built.valid) return;
      void copyTextToClipboard(built.url).then((ok) => {
        if (ok) showToast(t('已复制本地代理地址', 'Local proxy URL copied'));
        else showToast(t('复制失败，请手动选中复制', 'Copy failed; please copy manually'));
      });
    });

    syncProxyPreview();
    const inputRow = node('div', undefined, 'settings-tpl-controls');
    inputRow.append(upstreamInput);
    const codeRow = node('div', undefined, 'settings-code-row');
    codeRow.append(outputCode, copyProxyBtn);
    proxyCard.append(chips, inputRow, codeRow);
    container.append(proxyCard);
  }

  page.replaceChildren(container);
}
