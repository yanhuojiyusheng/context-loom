import { api, confirmDialog, copyTextToClipboard, node, showToast } from './dom.js';
import { t } from './i18n.js';
import type { LoomSettings, LoomSettingsResponse } from './types.js';

const DEFAULT_PLACEHOLDER = '[已由 Context Loom 省略工具输出：{name}，约 {tokens} tokens]';

let settingsOpen = false;
let currentData: LoomSettingsResponse | null = null;
let loadingSettings = false;
let savingSettings = false;
let templateDraftValue: string | null = null;

export const settingsEnv = {
  onClose: (): void => {},
  onSettingsChanged: (_settings: LoomSettings): void => {},
};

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

async function savePatch(patch: Partial<LoomSettings>, successMessage: string): Promise<boolean> {
  if (savingSettings) {
    showToast(t('正在保存上一项设置，请稍候', 'Saving previous setting, please wait'));
    if (settingsOpen) renderSettingsPage(true);
    return false;
  }
  savingSettings = true;
  try {
    const result = await api<{ settings: LoomSettings }>('/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    });
    currentData = { ...(currentData ?? { settings: result.settings }), settings: result.settings };
    if (patch.edit?.toolPlaceholderTemplate !== undefined) templateDraftValue = null;
    settingsEnv.onSettingsChanged(result.settings);
    if (settingsOpen) renderSettingsPage(patch.edit?.toolPlaceholderTemplate === undefined);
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
        '所有配置均保存在本机 Loom 数据库中；上下文编辑默认仅在代理转发层生效，不触碰 Agent 原始会话。',
        'All settings are stored locally in the Loom SQLite database. Context edits apply only at the proxy layer by default without modifying original agent sessions.',
      ),
      'muted',
    ),
  );
  head.append(back, titleWrap);
  container.append(head);

  // Card 1: Edit defaults
  const editCard = node('section', undefined, 'settings-card');
  editCard.append(
    node('h2', t('上下文编辑偏好', 'Context Editing Preferences'), 'settings-card-title'),
    node(
      'p',
      t(
        '控制编辑模式下的草稿应用节奏与工具输出清空后的默认占位文本。',
        'Configure draft apply behavior and the default placeholder template when replacing tool outputs.',
      ),
      'settings-card-desc muted',
    ),
  );

  // Apply mode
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
  editCard.append(applyRow);

  // Placeholder template
  const tplRow = node('div', undefined, 'settings-row settings-row-stack');
  const tplInfo = node('div', undefined, 'settings-row-info');
  tplInfo.append(
    node('div', t('工具输出清空占位模板', 'Tool Output Placeholder Template'), 'settings-label'),
    node(
      'div',
      t(
        '清空工具输出时保留配对骨架、将冗长输出替换为此文本。支持变量：{name}（工具名）、{tokens}（原估算 token 数）。',
        'Replaces verbose tool outputs while preserving tool_call/tool_result pairing. Variables: {name} (tool name), {tokens} (estimated original tokens).',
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
    );
  });
  const resetTplBtn = node('button', t('恢复默认', 'Reset Default')) as HTMLButtonElement;
  resetTplBtn.type = 'button';
  resetTplBtn.addEventListener('click', () => {
    templateDraftValue = DEFAULT_PLACEHOLDER;
    tplInput.value = DEFAULT_PLACEHOLDER;
    tplPreview.textContent = `${previewPrefix}${DEFAULT_PLACEHOLDER.replaceAll('{name}', 'bash').replaceAll('{tokens}', '14,200')}`;
    void savePatch(
      { edit: { ...settings.edit, toolPlaceholderTemplate: DEFAULT_PLACEHOLDER } },
      t('已恢复默认占位模板', 'Default placeholder template restored'),
    );
  });
  tplBtns.append(saveTplBtn, resetTplBtn);
  tplControls.append(tplInput, tplBtns);
  tplRow.append(tplInfo, tplControls, tplPreview);
  editCard.append(tplRow);
  container.append(editCard);

  // Card 2: Pi local session writeback gate
  const piCard = node('section', undefined, 'settings-card settings-card-gated');
  const piHead = node('div', undefined, 'settings-card-head');
  piHead.append(
    node(
      'h2',
      t('Pi 本地会话落盘设置（高级）', 'Pi Local Session Writeback (Advanced)'),
      'settings-card-title',
    ),
    node(
      'span',
      settings.pi.writebackEnabled
        ? t('门禁已开启', 'Gate Enabled')
        : t('默认关闭 · 只读安全模式', 'Off by Default · Read-Only Safe Mode'),
      settings.pi.writebackEnabled ? 'settings-badge is-warn' : 'settings-badge is-ok',
    ),
  );
  piCard.append(
    piHead,
    node(
      'p',
      t(
        '默认情况下 Context Loom 永远不会修改 Pi 的本地 JSONL 会话文件，编辑只在代理转发时生效。只有在此显式开启开关后，编辑界面才会暴露与 Pi 本地历史交互的入口。',
        'By default, Context Loom never modifies local Pi JSONL session files; edits apply only at the proxy layer. Only when explicitly enabled here will local writeback controls appear.',
      ),
      'settings-card-desc muted',
    ),
  );

  const gateRow = node('div', undefined, 'settings-row');
  const gateInfo = node('div', undefined, 'settings-row-info');
  gateInfo.append(
    node(
      'div',
      t('允许将编辑结果落盘到 Pi 本地会话', 'Allow writing edits to local Pi sessions'),
      'settings-label',
    ),
    node(
      'div',
      t(
        '开启后仅允许安全另存为独立分支或由 Pi 扩展受管追加，绝不覆盖历史旧行。',
        'When enabled, writes are restricted to safe standalone session copies or managed extension appends — never overwriting existing JSONL lines.',
      ),
      'settings-hint muted',
    ),
  );
  const gateLabel = node('label', undefined, 'settings-switch');
  const gateCheck = node('input') as HTMLInputElement;
  gateCheck.id = 'setting-pi-writeback-enabled';
  gateCheck.name = 'piWritebackEnabled';
  gateCheck.type = 'checkbox';
  gateCheck.checked = settings.pi.writebackEnabled;
  gateCheck.setAttribute(
    'aria-label',
    t('允许将编辑结果落盘到 Pi 本地会话', 'Allow writing edits to local Pi sessions'),
  );
  const gateText = node(
    'span',
    settings.pi.writebackEnabled ? t('已开启', 'Enabled') : t('已关闭', 'Disabled'),
  );
  gateCheck.addEventListener('change', async () => {
    const want = gateCheck.checked;
    if (want) {
      const ok = await confirmDialog({
        title: t('开启 Pi 本地会话落盘门禁', 'Enable Pi Local Writeback Gate'),
        message: t(
          '确定开启「允许将编辑结果落盘到 Pi 本地会话」吗？',
          'Are you sure you want to allow writing edits to local Pi sessions?',
        ),
        details: [
          t(
            '开启后，会话编辑模式将允许触发 Pi 本地会话导出／同步选项。',
            'When enabled, Edit Mode exposes local Pi session export/sync options.',
          ),
          t(
            '为避免与运行中的 Pi 进程产生文件写竞争，默认策略为「另存为独立新会话文件」，不会修改原 JSONL。',
            'To avoid write races with running Pi processes, the default strategy exports a standalone session file without modifying the original JSONL.',
          ),
          t(
            '当前阶段先保存该安全门禁策略，实际导出／追加写回动作将在下一里程碑接入。',
            'This currently stores the safety gate policy; writeback actions will be wired in an upcoming milestone.',
          ),
        ],
        confirmLabel: t('确认开启', 'Enable'),
        tone: 'danger',
      });
      if (!ok) {
        gateCheck.checked = false;
        return;
      }
    }
    const saved = await savePatch(
      { pi: { ...settings.pi, writebackEnabled: want } },
      want
        ? t('已开启 Pi 本地落盘门禁', 'Pi local writeback gate enabled')
        : t('已关闭 Pi 本地落盘门禁', 'Pi local writeback gate disabled'),
    );
    if (!saved) gateCheck.checked = !want;
  });
  gateLabel.append(gateCheck, gateText);
  gateRow.append(gateInfo, gateLabel);
  piCard.append(gateRow);

  const modeRow = node('div', undefined, 'settings-row');
  const modeInfo = node('div', undefined, 'settings-row-info');
  modeInfo.append(
    node('div', t('Pi 落盘写入方式', 'Pi Writeback Strategy'), 'settings-label'),
    node(
      'div',
      t(
        '「另存为新会话」零并发冲突；「扩展受管追加」需运行中的 Pi 版本支持通过扩展追加 context_edit。',
        '"Export standalone copy" avoids write races; "Managed extension append" requires a Pi version supporting extension-managed context_edit appends.',
      ),
      'settings-hint muted',
    ),
  );
  const modeSelect = node('select', undefined, 'settings-select') as HTMLSelectElement;
  modeSelect.id = 'setting-pi-writeback-mode';
  modeSelect.name = 'piWritebackMode';
  modeSelect.setAttribute('aria-label', t('Pi 落盘写入方式', 'Pi Writeback Strategy'));
  modeSelect.disabled = !settings.pi.writebackEnabled;
  const mExport = node(
    'option',
    t('另存为独立 Pi 会话文件（推荐）', 'Export standalone Pi session file (Recommended)'),
  ) as HTMLOptionElement;
  mExport.value = 'export-branch';
  const mAppend = node(
    'option',
    t('通过 Pi 扩展进程内追加 context_edit', 'Append context_edit via Pi extension'),
  ) as HTMLOptionElement;
  mAppend.value = 'append-edit';
  modeSelect.append(mExport, mAppend);
  modeSelect.value = settings.pi.writebackMode;
  modeSelect.addEventListener('change', () => {
    const next = modeSelect.value === 'append-edit' ? 'append-edit' : 'export-branch';
    void savePatch(
      { pi: { ...settings.pi, writebackMode: next } },
      t('Pi 落盘写入方式已更新', 'Pi writeback strategy updated'),
    );
  });
  modeRow.append(modeInfo, modeSelect);
  piCard.append(modeRow);

  if (info) {
    const metaBox = node('div', undefined, 'settings-meta-box');
    metaBox.append(
      node(
        'div',
        t(`Loom 数据目录：${info.dataDir}`, `Loom Data Dir: ${info.dataDir}`),
        'mono settings-meta-line',
      ),
      node(
        'div',
        t(
          `Pi 同步目录：${info.piRoots.length ? info.piRoots.join(' · ') : '未配置'}`,
          `Pi Sync Roots: ${info.piRoots.length ? info.piRoots.join(' · ') : 'Not configured'}`,
        ),
        'mono settings-meta-line',
      ),
    );
    piCard.append(metaBox);
  }
  container.append(piCard);

  // Card 3: Multi-agent proxy reference
  if (info?.proxyBase) {
    const proxyCard = node('section', undefined, 'settings-card');
    proxyCard.append(
      node(
        'h2',
        t('通用代理接入（面向多 Agent）', 'Universal Proxy Access (Multi-Agent)'),
        'settings-card-title',
      ),
      node(
        'p',
        t(
          'Context Loom 的上下文编辑和预设裁剪直接运行在 HTTP 代理层，支持 OpenAI Chat Completions、OpenAI Responses 与 Anthropic Messages。未来接入 Hermes、DSH 等其他 Agent 时，只需将上游 Base URL 经本机代理转发即可复用整套能力。',
          'Context Loom runs context editing and presets directly at the HTTP proxy layer for OpenAI Chat Completions, OpenAI Responses, and Anthropic Messages. Any agent that forwards its upstream Base URL through this local proxy can reuse the full toolset.',
        ),
        'settings-card-desc muted',
      ),
    );
    const sampleUrl = `${info.proxyBase}${encodeURIComponent('https://api.openai.com/v1')}`;
    const codeRow = node('div', undefined, 'settings-code-row');
    const code = node('code', sampleUrl, 'settings-code mono');
    const copyBtn = node('button', t('复制示例地址', 'Copy Example URL')) as HTMLButtonElement;
    copyBtn.type = 'button';
    copyBtn.addEventListener('click', () => {
      void copyTextToClipboard(sampleUrl).then((ok) => {
        if (ok) showToast(t('已复制代理示例地址', 'Proxy example URL copied'));
      });
    });
    codeRow.append(code, copyBtn);
    proxyCard.append(codeRow);
    container.append(proxyCard);
  }

  page.replaceChildren(container);
}
