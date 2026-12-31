import { agentDisplayLabel, createAgentIconBox } from './agent-icon.js';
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
  writeDeadline,
} from './dom.js';
import { formatBytes } from './format.js';
import { getLang, isEn, type Lang, setLang, t } from './i18n.js';
import type {
  AgentConnectionKind,
  AgentId,
  AgentIntegrationStatus,
  AgentsResponse,
  CrossEnvAgentId,
  CrossEnvDetectionResult,
  DshProfileIntegrationStatus,
  LoomSettings,
  LoomSettingsResponse,
  PeerAgentStatus,
  PeerEnvironmentStatus,
  ToggleAgentResponse,
  ToggleCrossEnvResponse,
} from './types.js';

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
let currentAgents: AgentIntegrationStatus[] | null = null;
let agentsError: string | null = null;
let loadingSettings = false;
let loadingAgents = false;
let agentsSectionExpanded = false;
let currentCrossEnv: CrossEnvDetectionResult | null = null;
let crossEnvError: string | null = null;
let loadingCrossEnv = false;
let crossEnvSectionExpanded = false;
let serviceDetailsExpanded = false;
let savingSettings = false;
let templateDraftValue: string | null = null;
let proxyUpstreamDraft: string = PROXY_PRESETS[0].url;
let codexChainUpstreamDraft = 'https://api.openai.com/v1';
const busyAgentKeys = new Set<string>();
const busyCrossEnvKeys = new Set<string>();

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
  agentsSectionExpanded = false;
  crossEnvSectionExpanded = false;
  serviceDetailsExpanded = false;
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

async function fetchAgentIntegrations(): Promise<boolean> {
  if (loadingAgents) return false;
  loadingAgents = true;
  agentsError = null;
  try {
    const resp = await api<Partial<AgentsResponse>>('/api/agents');
    if (Array.isArray(resp?.agents)) {
      currentAgents = resp.agents;
      return true;
    }
    currentAgents = null;
    return false;
  } catch (error) {
    agentsError = error instanceof Error ? error.message : String(error);
    return false;
  } finally {
    loadingAgents = false;
  }
}

export async function reloadAgentIntegrations(notify = true): Promise<void> {
  if (loadingAgents) return;
  if (settingsOpen) renderSettingsPage(true);
  const ok = await fetchAgentIntegrations();
  if (settingsOpen) renderSettingsPage(true);
  if (notify) {
    if (ok) {
      showToast(t('已重新检测本机 Agent', 'Agent detection refreshed'));
    } else if (agentsError) {
      showToast(t(`检测失败：${agentsError}`, `Detection failed: ${agentsError}`));
    }
  }
}

async function fetchCrossEnvIntegrations(): Promise<boolean> {
  if (loadingCrossEnv) return false;
  loadingCrossEnv = true;
  crossEnvError = null;
  if (settingsOpen) renderSettingsPage(true);
  try {
    const resp = await api<CrossEnvDetectionResult>('/api/settings/cross-env');
    if (resp && typeof resp.supported === 'boolean' && Array.isArray(resp.environments)) {
      currentCrossEnv = resp;
      return true;
    }
    currentCrossEnv = null;
    return false;
  } catch (error) {
    crossEnvError = error instanceof Error ? error.message : String(error);
    return false;
  } finally {
    loadingCrossEnv = false;
    if (settingsOpen) renderSettingsPage(true);
  }
}

export async function detectCrossEnvAction(notify = true): Promise<void> {
  if (loadingCrossEnv) return;
  const ok = await fetchCrossEnvIntegrations();
  if (notify) {
    if (ok) {
      showToast(t('已完成跨环境检测', 'Cross-environment detection refreshed'));
    } else if (crossEnvError) {
      showToast(t(`跨环境检测失败：${crossEnvError}`, `Detection failed: ${crossEnvError}`));
    }
  }
}

async function toggleCrossEnvAction(
  env: PeerEnvironmentStatus,
  agent: PeerAgentStatus,
  mode: 'history' | 'live',
  enabled: boolean,
): Promise<boolean> {
  const busyKey = `${env.id}:${agent.id}:${mode}`;
  if (busyCrossEnvKeys.has(busyKey)) {
    showToast(
      t('正在执行上一项跨环境操作，请稍候', 'A cross-environment action is already in progress'),
    );
    return false;
  }
  busyCrossEnvKeys.add(busyKey);
  if (settingsOpen) renderSettingsPage(true);
  try {
    const signal = writeDeadline();
    const response = await fetch('/api/settings/cross-env/toggle', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        environmentId: env.id,
        agent: agent.id as CrossEnvAgentId,
        mode,
        enabled,
      }),
      ...(signal ? { signal } : {}),
    });
    let payload: unknown = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    if (!response.ok) {
      const serverError =
        payload &&
        typeof payload === 'object' &&
        typeof (payload as { error?: unknown }).error === 'string'
          ? (payload as { error: string }).error
          : t(`请求失败（${response.status}）`, `Request failed (${response.status})`);
      showToast(t(`操作失败：${serverError}`, `Operation failed: ${serverError}`));
      return false;
    }
    const data = payload as Partial<ToggleCrossEnvResponse> | null;
    if (data?.result) {
      currentCrossEnv = data.result;
      crossEnvError = null;
    }
    if (data?.settings && currentData) {
      currentData = { ...currentData, settings: data.settings };
      settingsEnv.onSettingsChanged(data.settings);
    }
    if (mode === 'history') {
      showToast(
        enabled
          ? t(
              `已开启 ${agent.name}（${env.label}）跨环境历史同步，正在后台扫描`,
              `Enabled cross-environment history sync for ${agent.name} (${env.label}). Scanning in background.`,
            )
          : t(
              `已关闭 ${agent.name}（${env.label}）跨环境历史同步`,
              `Disabled cross-environment history sync for ${agent.name} (${env.label}).`,
            ),
      );
    } else if (agent.id === 'codex') {
      showToast(
        enabled
          ? t(
              `已为 ${env.label} 的 Codex 开启实时接入（通过 127.0.0.1 端口转发），重启 Windows 端 Codex 后生效`,
              `Connected ${env.label} Codex via 127.0.0.1 localhost forwarding. Restart Windows Codex to apply.`,
            )
          : t(
              `已断开 ${env.label} 的 Codex 实时接入并还原 config.toml`,
              `Disconnected ${env.label} Codex and restored config.toml.`,
            ),
      );
    } else if (agent.id === 'pi') {
      showToast(
        enabled
          ? t(
              `已为 ${env.label} 的 Pi 安装受管扩展（经 \\\\wsl.localhost 加载并连接 127.0.0.1），重启 Windows 端 Pi 或执行 /reload 后生效`,
              `Connected ${env.label} Pi extension shim (via \\\\wsl.localhost -> 127.0.0.1). Restart Windows Pi or run /reload to apply.`,
            )
          : t(
              `已断开 ${env.label} 的 Pi 受管扩展，重启 Windows 端 Pi 或执行 /reload 后生效`,
              `Disconnected managed ${env.label} Pi extension shim. Restart Windows Pi or run /reload.`,
            ),
      );
    } else if (agent.id === 'openclaw') {
      showToast(
        enabled
          ? t(
              `已为 ${env.label} 的 OpenClaw 写入 openclaw.json（\\\\wsl.localhost 插件路径 + 127.0.0.1 转发），重载或重启 Windows OpenClaw Gateway 后生效`,
              `Connected ${env.label} OpenClaw via openclaw.json (\\\\wsl.localhost plugin path -> 127.0.0.1). Reload or restart Windows OpenClaw Gateway.`,
            )
          : t(
              `已断开 ${env.label} 的 OpenClaw 受管插件，重载或重启 Windows OpenClaw Gateway 后生效`,
              `Disconnected managed ${env.label} OpenClaw plugin. Reload or restart Windows OpenClaw Gateway.`,
            ),
      );
    } else {
      showToast(
        enabled
          ? t(
              `已为 ${env.label} 的 Antigravity 安装受管钩子插件并同步历史目录`,
              `Connected ${env.label} Antigravity hook plugin and enabled transcript sync.`,
            )
          : t(
              `已断开 ${env.label} 的 Antigravity 实时钩子插件`,
              `Disconnected ${env.label} Antigravity hook plugin.`,
            ),
      );
    }
    // Refresh /api/settings silently so Service & Storage sync roots reflect the update.
    void api<LoomSettingsResponse>('/api/settings')
      .then((fresh) => {
        currentData = fresh;
        if (settingsOpen) renderSettingsPage(true);
      })
      .catch(() => {});
    return true;
  } catch (error) {
    showToast(
      t(
        `操作失败：${error instanceof Error ? error.message : String(error)}`,
        `Operation failed: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
    return false;
  } finally {
    busyCrossEnvKeys.delete(busyKey);
    if (settingsOpen) renderSettingsPage(true);
  }
}

async function updateHermesConfigAction(
  action: 'pair' | 'context-edit',
  enabled?: boolean,
): Promise<boolean> {
  const busyKey = `hermes:${action}`;
  if (busyAgentKeys.has(busyKey)) {
    showToast(
      t('正在执行上一项 Hermes 配置操作，请稍候', 'A Hermes setting action is already in progress'),
    );
    return false;
  }
  busyAgentKeys.add(busyKey);
  if (settingsOpen) renderSettingsPage(true);
  try {
    const signal = writeDeadline();
    const response = await fetch('/api/agents/hermes/config', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(action === 'pair' ? { action } : { action, enabled: Boolean(enabled) }),
      ...(signal ? { signal } : {}),
    });
    let payload: unknown = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    if (!response.ok) {
      const serverError =
        payload &&
        typeof payload === 'object' &&
        typeof (payload as { error?: unknown }).error === 'string'
          ? (payload as { error: string }).error
          : t(`请求失败（${response.status}）`, `Request failed (${response.status})`);
      showToast(t(`操作失败：${serverError}`, `Operation failed: ${serverError}`));
      return false;
    }
    const result = payload as Partial<ToggleAgentResponse> | null;
    if (Array.isArray(result?.agents)) {
      currentAgents = result.agents;
      agentsError = null;
    } else if (result?.agent && currentAgents) {
      const updated = result.agent;
      currentAgents = currentAgents.map((item) => (item.id === updated.id ? updated : item));
      agentsError = null;
    } else {
      await fetchAgentIntegrations();
    }
    if (action === 'pair') {
      showToast(
        t(
          '已完成 Hermes 服务配对，新开或重启 Hermes 会话后生效',
          'Paired Hermes Agent with this Context Loom server. Start a new session or restart Hermes to apply.',
        ),
      );
    } else {
      showToast(
        enabled
          ? t(
              '已开启 Hermes 上下文编辑（Opt-in），重启或新开 Hermes 会话后生效',
              'Enabled opt-in context editing for Hermes Agent. Start a new session or restart Hermes to apply.',
            )
          : t(
              '已关闭 Hermes 上下文编辑（仅保留实时捕获）',
              'Disabled context editing for Hermes Agent (capture only).',
            ),
      );
    }
    return true;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    showToast(t(`操作失败：${detail}`, `Operation failed: ${detail}`));
    return false;
  } finally {
    busyAgentKeys.delete(busyKey);
    if (settingsOpen) renderSettingsPage(true);
  }
}

async function toggleAgentIntegrationAction(
  agent: AgentId,
  enabled: boolean,
  profile?: string,
): Promise<boolean> {
  const busyKey = profile ? `${agent}:${profile}` : agent;
  if (busyAgentKeys.has(busyKey)) {
    showToast(t('正在执行上一项接入操作，请稍候', 'An integration action is already in progress'));
    return false;
  }
  busyAgentKeys.add(busyKey);
  if (settingsOpen) renderSettingsPage(true);
  try {
    const signal = writeDeadline();
    const response = await fetch('/api/agents/toggle', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent, enabled, ...(profile ? { profile } : {}) }),
      ...(signal ? { signal } : {}),
    });
    let payload: unknown = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    if (!response.ok) {
      const serverError =
        payload &&
        typeof payload === 'object' &&
        typeof (payload as { error?: unknown }).error === 'string'
          ? (payload as { error: string }).error
          : t(`请求失败（${response.status}）`, `Request failed (${response.status})`);
      showToast(t(`操作失败：${serverError}`, `Operation failed: ${serverError}`));
      return false;
    }
    const result = payload as Partial<ToggleAgentResponse> | null;
    if (Array.isArray(result?.agents)) {
      currentAgents = result.agents;
      agentsError = null;
    } else if (result?.agent && currentAgents) {
      const updated = result.agent;
      currentAgents = currentAgents.map((item) => (item.id === updated.id ? updated : item));
      agentsError = null;
    } else {
      await fetchAgentIntegrations();
    }
    if (agent === 'pi') {
      showToast(
        enabled
          ? t(
              '已接入 Pi，重启 Pi 或执行 /reload 后生效',
              'Connected Pi. Restart Pi or run /reload to apply.',
            )
          : t(
              '已断开 Pi 受管扩展，重启 Pi 或执行 /reload 后生效',
              'Disconnected managed Pi extension. Restart Pi or run /reload.',
            ),
      );
    } else if (agent === 'hermes') {
      showToast(
        enabled
          ? t(
              '已接入 Hermes Agent 插件，新开或重启 Hermes 会话后生效',
              'Connected Hermes Agent plugin. Start a new session or restart Hermes to apply.',
            )
          : t(
              '已断开 Hermes Agent 插件，重启 Hermes 后生效',
              'Disconnected Hermes Agent plugin. Restart Hermes to unload.',
            ),
      );
    } else if (agent === 'opencode') {
      showToast(
        enabled
          ? t(
              '已接入 OpenCode 插件，OpenCode 会自动热重载（如未生效请重启 OpenCode）',
              'Connected OpenCode plugin. OpenCode reloads plugins automatically (or restart OpenCode).',
            )
          : t(
              '已断开 OpenCode 受管插件，重启 OpenCode 后完全卸载',
              'Disconnected managed OpenCode plugin. Restart OpenCode if needed.',
            ),
      );
    } else if (agent === 'codex') {
      showToast(
        enabled
          ? t(
              '已接入 Codex CLI（已写入 config.toml 与 SessionStart 自动拉起钩子），新开 Codex 会话后生效',
              'Connected Codex CLI (updated config.toml and SessionStart auto-start hook). Start a new Codex session to apply.',
            )
          : t(
              '已断开 Codex CLI 并无痕还原 config.toml 与 hooks.json',
              'Disconnected Codex CLI and restored previous config.toml and hooks.json.',
            ),
      );
    } else if (agent === 'openclaw') {
      showToast(
        enabled
          ? t(
              '已接入 OpenClaw（已写入 ~/.openclaw/openclaw.json 并开启 allowConversationAccess 与 allowModelRequest），重载或重启 OpenClaw Gateway 后生效',
              'Connected OpenClaw (updated ~/.openclaw/openclaw.json with allowConversationAccess and allowModelRequest). Reload or restart OpenClaw Gateway to activate.',
            )
          : t(
              '已断开 OpenClaw 受管插件，重载或重启 OpenClaw Gateway 后生效',
              'Disconnected managed OpenClaw plugin. Reload or restart OpenClaw Gateway to unload.',
            ),
      );
    } else if (agent === 'antigravity') {
      showToast(
        enabled
          ? t(
              '已接入 Antigravity 受管插件（~/.gemini/config/plugins/context-loom），下一轮对话或重启 Antigravity 后生效',
              'Connected managed Antigravity plugin (~/.gemini/config/plugins/context-loom). Active on next turn or restart.',
            )
          : t(
              '已断开 Antigravity 受管插件，重启 Antigravity 后生效',
              'Disconnected managed Antigravity plugin. Restart Antigravity to unload hooks.',
            ),
      );
    } else {
      const profileName = profile ?? 'web';
      showToast(
        enabled
          ? t(
              `已接入 DSH（${profileName}），重启 DSH 后生效`,
              `Connected DSH (${profileName}). Restart DSH to activate.`,
            )
          : t(
              `已断开 DSH（${profileName}），重启 DSH 后生效`,
              `Disconnected DSH (${profileName}). Restart DSH to unload.`,
            ),
      );
    }
    return true;
  } catch (error) {
    showToast(
      t(
        `操作失败：${error instanceof Error ? error.message : String(error)}`,
        `Operation failed: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
    return false;
  } finally {
    busyAgentKeys.delete(busyKey);
    if (settingsOpen) renderSettingsPage(true);
  }
}

export async function loadSettingsPage(): Promise<void> {
  if (loadingSettings) return;
  loadingSettings = true;
  try {
    const [settingsResult] = await Promise.allSettled([
      api<LoomSettingsResponse>('/api/settings'),
      fetchAgentIntegrations(),
    ]);
    if (settingsResult.status === 'rejected') {
      throw settingsResult.reason;
    }
    currentData = settingsResult.value;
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

function buildCodexChainProxyUrl(
  proxyBase: string,
  rawUpstream: string,
): { url: string; valid: boolean } {
  const trimmed = rawUpstream.trim().replace(/\/+$/, '');
  if (!trimmed) return { url: '', valid: false };
  let originAndPath = trimmed;
  if (typeof URL === 'function') {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return { url: '', valid: false };
      }
      originAndPath = `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
    } catch {
      return { url: '', valid: false };
    }
  } else if (!/^https?:\/\/[^/\s]+/i.test(trimmed)) {
    return { url: '', valid: false };
  }
  if (originAndPath.endsWith('/backend-api/codex')) {
    const prefix = originAndPath.slice(0, -'/backend-api/codex'.length);
    return {
      url: `${proxyBase}@codex/${encodeURIComponent(prefix)}/backend-api/codex`,
      valid: true,
    };
  }
  return { url: `${proxyBase}@codex/${encodeURIComponent(originAndPath)}`, valid: true };
}

function renderCodexExternalProxyHelper(idPrefix: string): HTMLElement {
  const proxyBase = currentData?.info?.proxyBase || 'http://127.0.0.1:18900/proxy/';
  const wrap = node('div', undefined, 'codex-chain-helper');
  wrap.append(
    node(
      'div',
      t(
        '上游串联地址（填入现有本地代理的 Provider Base URL，无需改 config.toml）',
        'Chained Upstream URL (paste into your existing local proxy provider Base URL; leaves config.toml untouched)',
      ),
      'agent-profiles-title muted',
    ),
  );
  const inputRow = node('div', undefined, 'codex-chain-row');
  const upstreamInput = node('input', undefined, 'settings-input mono') as HTMLInputElement;
  upstreamInput.id = `${idPrefix}-chain-upstream`;
  upstreamInput.type = 'url';
  upstreamInput.placeholder = 'https://api.openai.com/v1';
  upstreamInput.value = codexChainUpstreamDraft;
  upstreamInput.setAttribute(
    'aria-label',
    t('Codex 真实上游 Base URL', 'Codex real upstream Base URL'),
  );

  const outputCode = node('code', '', 'agent-cmd-code mono');
  outputCode.id = `${idPrefix}-chain-output`;
  const copyBtn = node(
    'button',
    t('复制串联地址', 'Copy Chained URL'),
    'settings-copy-btn',
  ) as HTMLButtonElement;
  copyBtn.id = `${idPrefix}-chain-copy`;
  copyBtn.type = 'button';

  const sync = () => {
    const built = buildCodexChainProxyUrl(proxyBase, upstreamInput.value);
    outputCode.textContent = built.valid
      ? built.url
      : t('请输入有效的 http:// 或 https:// 上游地址', 'Enter a valid http:// or https:// URL');
    copyBtn.disabled = !built.valid;
  };
  upstreamInput.addEventListener('input', () => {
    codexChainUpstreamDraft = upstreamInput.value;
    sync();
  });
  copyBtn.addEventListener('click', () => {
    const built = buildCodexChainProxyUrl(proxyBase, upstreamInput.value);
    if (!built.valid) return;
    void copyTextToClipboard(built.url).then((ok) => {
      if (ok) showToast(t('已复制 @codex 串联代理地址', '@codex chained proxy URL copied'));
      else showToast(t('复制失败，请手动选中复制', 'Copy failed; please copy manually'));
    });
  });
  sync();

  const outRow = node('div', undefined, 'agent-cmd-row');
  outRow.append(outputCode, copyBtn);
  inputRow.append(upstreamInput);
  wrap.append(inputRow, outRow);
  return wrap;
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

function connectionKindLabel(kind: AgentConnectionKind): string {
  switch (kind) {
    case 'managed-shim':
      return t('受管扩展', 'Managed shim');
    case 'pi-package':
      return t('Pi 包管理', 'Pi package');
    case 'dsh-bundle':
      return t('DSH 组合包', 'DSH bundle');
    case 'hermes-plugin':
      return t('Hermes 插件', 'Hermes plugin');
    case 'opencode-plugin':
      return t('OpenCode 配置', 'OpenCode config');
    case 'openclaw-plugin':
      return t('OpenClaw 插件', 'OpenClaw plugin');
    case 'antigravity-plugin':
      return t('Antigravity 插件', 'Antigravity plugin');
    case 'codex-config':
      return t('Codex 手动配置', 'Manual Codex config');
    case 'unmanaged-file':
      return t('未受管文件', 'Unmanaged file');
    default:
      return '';
  }
}

function localizedAgentNote(agent: AgentIntegrationStatus): string | null {
  if (agent.id === 'pi') {
    if (agent.connectionKind === 'unmanaged-file') {
      return t(
        `检测到未受 Context Loom 管理的扩展文件（${agent.configDir}/extensions/context-loom.ts），为避免覆盖自定义扩展，请手动编辑或删除。`,
        agent.note ??
          'Found an unmanaged extension file; edit or remove it manually to avoid overwriting custom code.',
      );
    }
    if (agent.connectionKind === 'pi-package') {
      return t(
        '当前通过 Pi 包管理器安装接入；如需卸载请在终端运行下方命令。',
        'Managed by the Pi package manager. Run the command below to uninstall safely.',
      );
    }
    if (!agent.installed) {
      return t(
        '未在 PATH 或 ~/.pi/agent 中检测到 Pi。安装后点击右上角「重新检测」。',
        'Pi was not detected on PATH or under ~/.pi/agent. Click "Re-detect" after installing.',
      );
    }
    return null;
  }
  if (agent.id === 'dsh') {
    if (!agent.installed) {
      return t(
        '未在 PATH 或 ~/.dsh 中检测到 DeepSeek Harness (dsh)。安装后点击右上角「重新检测」。',
        'DeepSeek Harness (dsh) was not detected on PATH or under ~/.dsh. Click "Re-detect" after installing.',
      );
    }
    if (!agent.binaryPath) {
      return t(
        '检测到 ~/.dsh 数据目录，但 PATH 中未找到 dsh 命令。请将 dsh 加入 PATH，或在 DSH 插件页面中安装 context-loom。',
        'Found ~/.dsh data directory, but the "dsh" CLI is not on PATH. Add dsh to PATH or install context-loom via the DSH Plugins page.',
      );
    }
    return null;
  }
  if (agent.id === 'hermes') {
    if (!agent.installed) {
      return t(
        '未在 PATH 或 ~/.hermes 中检测到 Hermes Agent。安装后点击右上角「重新检测」。',
        'Hermes Agent ("hermes") was not detected on PATH or under ~/.hermes. Click "Re-detect" after installing.',
      );
    }
    if (!agent.binaryPath) {
      return t(
        '检测到 ~/.hermes 数据目录，但 PATH 中未找到 hermes 命令。请将 hermes 加入 PATH 以启用一键接入。',
        'Found ~/.hermes data directory, but the "hermes" CLI is not on PATH. Add hermes to PATH to enable one-click setup.',
      );
    }
    if (!agent.connected && agent.note?.includes('currently disabled')) {
      return t(
        '已检测到 ~/.hermes/plugins/context-loom 插件但尚未启用，点击右侧「一键接入」或运行 hermes plugins enable context-loom 启用。',
        agent.note,
      );
    }
    if (agent.connected && agent.hermes && !agent.hermes.paired) {
      return t(
        '插件已启用但尚未与本机 Context Loom 完成配对鉴权，未配对前将跳过捕获与编辑。点击下方「一键配对」或运行配对命令即可完成配置。',
        'Plugin is enabled but not yet paired with this Context Loom server. Capture and editing are skipped until paired; click Pair now below or run the pairing command.',
      );
    }
    if (agent.connected && agent.note?.includes('Marketplace')) {
      return t(
        '当前通过 Hermes Marketplace / 手动方式安装；断开接入仅禁用插件，不会删除插件目录。',
        agent.note,
      );
    }
    return null;
  }
  if (agent.id === 'opencode') {
    if (agent.connectionKind === 'unmanaged-file') {
      return t(
        `检测到未受 Context Loom 管理的插件文件（${agent.configDir}/plugins/context-loom.js），为避免覆盖自定义插件，请手动编辑或删除。`,
        agent.note ??
          'Found an unmanaged OpenCode plugin file; edit or remove it manually to avoid overwriting custom code.',
      );
    }
    if (agent.connectionKind === 'opencode-plugin') {
      return t(
        '当前已在 opencode.json(c) 中配置接入；如需卸载请在终端运行下方命令。',
        'Managed by OpenCode configuration. Run the command below to uninstall safely.',
      );
    }
    if (!agent.installed) {
      return t(
        '未在 PATH 或 ~/.config/opencode 中检测到 OpenCode。安装后点击右上角「重新检测」。',
        'OpenCode was not detected on PATH or under ~/.config/opencode. Click "Re-detect" after installing.',
      );
    }
    return null;
  }
  if (agent.id === 'codex') {
    if (agent.connectionKind === 'codex-config') {
      return t(
        `检测到 ${agent.configDir}/config.toml 已手动指向 Context Loom；为避免覆盖自定义配置，请手动编辑。`,
        agent.note ??
          'Codex config.toml manually points to Context Loom; edit it manually to disconnect.',
      );
    }
    if (agent.externalProxy) {
      return t(
        `检测到 ${agent.configDir}/config.toml 当前由其他本地代理（${agent.externalProxy.url}）接管。为避免互相覆写配置，未启用一键修改；可在该代理的上游地址填入下方 @codex 串联代理地址，或使用只读历史同步 / loom wrap codex。`,
        `Codex config.toml is currently routed through another local proxy (${agent.externalProxy.url}). Automatic editing is paused to prevent conflicts; chain the @codex proxy URL below as that proxy's upstream, run "loom wrap codex", or use read-only History Sync.`,
      );
    }
    if (!agent.installed) {
      return t(
        '未在 PATH 或 ~/.codex 中检测到 Codex CLI。安装后点击右上角「重新检测」。',
        'Codex CLI was not detected on PATH or under ~/.codex. Click "Re-detect" after installing.',
      );
    }
    if (agent.note?.includes('ChatGPT login')) {
      return t(
        '检测到 ChatGPT 账号登录；一键接入将路由至 /proxy/@codex/.../backend-api/codex 并安装 SessionStart 自动拉起钩子。',
        agent.note,
      );
    }
    if (agent.note?.includes('custom provider')) {
      return t(
        '检测到自定义 model_provider；一键接入将改写该 provider 的 base_url 并在断开时无痕还原。',
        agent.note,
      );
    }
    return null;
  }
  if (agent.id === 'openclaw') {
    if (agent.connectionKind === 'openclaw-plugin') {
      return t(
        '当前通过 OpenClaw 插件管理安装接入；如需卸载请在终端运行下方命令。',
        'Managed by OpenClaw plugin installation. Run the command below to uninstall safely.',
      );
    }
    if (!agent.installed) {
      return t(
        '未在 PATH 或 ~/.openclaw 中检测到 OpenClaw。安装后点击右上角「重新检测」。',
        'OpenClaw was not detected on PATH or under ~/.openclaw. Click "Re-detect" after installing.',
      );
    }
    if (agent.connected) {
      return t(
        '已通过 ~/.openclaw/openclaw.json 接入并开启 allowConversationAccess 与 allowModelRequest，支持实时捕获与代理侧上下文编辑。',
        'Connected via ~/.openclaw/openclaw.json with allowConversationAccess and allowModelRequest enabled for live capture and proxy-side context editing.',
      );
    }
    return t(
      '一键接入将更新 ~/.openclaw/openclaw.json（写入 plugins.load.paths 与 plugins.entries.context-loom，并开启 allowConversationAccess 与 allowModelRequest）。',
      'Connecting updates ~/.openclaw/openclaw.json (plugins.load.paths + plugins.entries.context-loom with allowConversationAccess and allowModelRequest enabled).',
    );
  }
  if (agent.id === 'antigravity') {
    if (agent.connectionKind === 'antigravity-plugin') {
      return t(
        '检测到未受 Context Loom 管理的 Antigravity 插件目录（~/.gemini/config/plugins/context-loom），请手动管理或删除。',
        'Found an unmanaged Antigravity plugin directory (~/.gemini/config/plugins/context-loom); manage or remove it directly.',
      );
    }
    if (!agent.installed) {
      return t(
        '未在 PATH 或 ~/.gemini/antigravity* 中检测到 Google Antigravity（agy）。安装后点击右上角「重新检测」。',
        'Google Antigravity ("agy") was not detected on PATH or under ~/.gemini/antigravity*. Click "Re-detect" after installing.',
      );
    }
    if (!agent.connected && agent.note?.includes('disabled')) {
      return t(
        '插件已安装但在 ~/.gemini/config/config.json 中被禁用，请在 Antigravity 设置中重新启用或运行 agy plugin enable context-loom。',
        agent.note,
      );
    }
    if (agent.connected) {
      return t(
        '已通过 ~/.gemini/config/plugins/context-loom 接入生命周期钩子（SessionStart / PostInvocation / Stop）与只读 transcript 同步（支持 CLI / App / IDE 三端精准 Token 与缓存命中统计）。',
        'Connected via ~/.gemini/config/plugins/context-loom lifecycle hooks (SessionStart / PostInvocation / Stop) and read-only transcript sync across CLI, App, and IDE.',
      );
    }
    return t(
      '一键接入将安装受管 Antigravity 插件到 ~/.gemini/config/plugins/context-loom，配合只读历史同步实现准实时会话与 Token/缓存统计（不修改官方模型请求或本地轨迹）。',
      'Connecting installs the managed Antigravity plugin into ~/.gemini/config/plugins/context-loom for near real-time hook sync and read-only transcript analytics (never mutates official requests or local transcripts).',
    );
  }
  return agent.note ?? null;
}

function renderDshProfileRow(
  agent: AgentIntegrationStatus,
  profile: DshProfileIntegrationStatus,
): HTMLElement {
  const row = node('div', undefined, 'agent-profile-row');
  row.setAttribute('data-profile', profile.name);

  const info = node('div', undefined, 'agent-profile-info');
  const titleLine = node('div', undefined, 'agent-profile-title');
  titleLine.append(node('code', profile.name, 'agent-profile-name mono'));

  if (profile.connected) {
    titleLine.append(node('span', t('已接入', 'Connected'), 'settings-badge is-ok'));
  } else if (profile.installedDependency) {
    titleLine.append(
      node('span', t('已安装未启用', 'Installed (disabled)'), 'settings-badge is-warn'),
    );
  } else if (!profile.initialized) {
    titleLine.append(node('span', t('未初始化', 'Not initialized'), 'settings-badge is-muted'));
  } else {
    titleLine.append(node('span', t('未接入', 'Not connected'), 'settings-badge is-muted'));
  }
  info.append(titleLine);

  if (profile.desktopManaged) {
    info.append(
      node(
        'div',
        profile.initialized
          ? t(
              '桌面端配置：修改前请先退出 DeepSeek Harness Desktop。',
              'Desktop profile: quit DeepSeek Harness Desktop before modifying.',
            )
          : t(
              '请先启动一次 DeepSeek Harness Desktop 完成初始化，退出后再接入。',
              'Launch DeepSeek Harness Desktop once to initialize this profile, then quit before connecting.',
            ),
        'agent-profile-hint muted',
      ),
    );
  }

  const busyKey = `dsh:${profile.name}`;
  const isBusy = busyAgentKeys.has(busyKey);
  const canClick = agent.canToggle && (!profile.desktopManaged || profile.initialized) && !isBusy;
  const actionBtn = node(
    'button',
    isBusy
      ? t('处理中…', 'Working…')
      : profile.connected
        ? t('断开接入', 'Disconnect')
        : t('一键接入', 'Connect'),
    profile.connected ? 'settings-copy-btn' : 'btn-primary agent-action-btn',
  ) as HTMLButtonElement;
  actionBtn.id = `agent-toggle-dsh-${profile.name}`;
  actionBtn.type = 'button';
  actionBtn.disabled = !canClick;
  actionBtn.addEventListener('click', () => {
    void toggleAgentIntegrationAction('dsh', !profile.connected, profile.name);
  });

  row.append(info, actionBtn);
  return row;
}

function renderAgentIntegrationItem(agent: AgentIntegrationStatus): HTMLElement {
  const item = node('div', undefined, 'agent-item');
  item.setAttribute('data-agent-id', agent.id);

  const head = node('div', undefined, 'agent-item-head');
  const titleWrap = node('div', undefined, 'agent-item-title-wrap');
  titleWrap.append(createAgentIconBox(agent.id), node('span', agent.name, 'agent-item-name'));

  if (agent.installed) {
    titleWrap.append(node('span', t('已安装', 'Installed'), 'settings-badge is-ok'));
  } else {
    titleWrap.append(node('span', t('未检测到', 'Not detected'), 'settings-badge is-muted'));
  }

  if (agent.connected) {
    titleWrap.append(node('span', t('已接入', 'Connected'), 'settings-badge is-ok'));
    const kindText = connectionKindLabel(agent.connectionKind);
    if (kindText) {
      titleWrap.append(node('span', kindText, 'settings-badge is-muted'));
    }
  } else if (agent.installed) {
    titleWrap.append(node('span', t('未接入', 'Not connected'), 'settings-badge is-warn'));
  }

  head.append(titleWrap);

  // Single-action toggle button for agents without per-profile targets (Pi, Hermes, OpenCode, Codex, OpenClaw, Antigravity).
  if (
    agent.id === 'pi' ||
    agent.id === 'hermes' ||
    agent.id === 'opencode' ||
    agent.id === 'codex' ||
    agent.id === 'openclaw' ||
    agent.id === 'antigravity'
  ) {
    const actions = node('div', undefined, 'agent-item-actions');
    const isBusy = busyAgentKeys.has(agent.id);
    if (agent.canToggle) {
      const btn = node(
        'button',
        isBusy
          ? t('处理中…', 'Working…')
          : agent.connected
            ? t('断开接入', 'Disconnect')
            : t('一键接入', 'Connect'),
        agent.connected ? 'settings-copy-btn' : 'btn-primary agent-action-btn',
      ) as HTMLButtonElement;
      btn.id = `agent-toggle-${agent.id}`;
      btn.type = 'button';
      btn.disabled = isBusy;
      btn.addEventListener('click', () => {
        void toggleAgentIntegrationAction(agent.id, !agent.connected);
      });
      actions.append(btn);
    } else if (agent.connectionKind === 'pi-package') {
      actions.append(node('span', t('由 Pi 包管理', 'Managed by Pi'), 'settings-badge is-muted'));
    } else if (agent.connectionKind === 'opencode-plugin') {
      actions.append(
        node('span', t('由 OpenCode 配置管理', 'Managed by OpenCode'), 'settings-badge is-muted'),
      );
    } else if (agent.connectionKind === 'openclaw-plugin') {
      actions.append(
        node('span', t('由 OpenClaw 插件管理', 'Managed by OpenClaw'), 'settings-badge is-muted'),
      );
    } else if (agent.connectionKind === 'antigravity-plugin') {
      actions.append(
        node(
          'span',
          t('由 Antigravity 插件管理', 'Managed by Antigravity'),
          'settings-badge is-muted',
        ),
      );
    } else if (agent.connectionKind === 'codex-config') {
      actions.append(
        node('span', t('由 Codex 配置管理', 'Managed by Codex'), 'settings-badge is-muted'),
      );
    } else if (agent.externalProxy) {
      actions.append(
        node(
          'span',
          t(
            `已有本地代理 (${agent.externalProxy.host})`,
            `Local proxy (${agent.externalProxy.host})`,
          ),
          'settings-badge is-warn',
        ),
      );
    }
    if (actions.children.length > 0) head.append(actions);
  }

  item.append(head);

  const meta = node('div', undefined, 'agent-meta');
  const cliLine = node('div', undefined, 'agent-meta-row');
  cliLine.append(
    node('span', t('命令路径', 'CLI Path'), 'agent-meta-label'),
    node(
      'code',
      agent.binaryPath ?? t('未在 PATH 中检测到', 'Not found on PATH'),
      'agent-meta-value mono',
    ),
  );
  const dirLine = node('div', undefined, 'agent-meta-row');
  dirLine.append(
    node('span', t('配置目录', 'Config Dir'), 'agent-meta-label'),
    node(
      'code',
      agent.configDirExists
        ? agent.configDir
        : `${agent.configDir}${t('（未创建）', ' (not created)')}`,
      'agent-meta-value mono',
    ),
  );
  meta.append(cliLine, dirLine);
  item.append(meta);

  const noteText = localizedAgentNote(agent);
  if (noteText) {
    item.append(node('div', noteText, 'agent-note muted'));
  }

  if (agent.id === 'codex' && agent.externalProxy) {
    item.append(renderCodexExternalProxyHelper('local-codex'));
  }

  if (agent.id === 'hermes' && agent.connected && agent.hermes) {
    const hermesInfo = agent.hermes;
    const controlsWrap = node('div', undefined, 'agent-profiles');
    controlsWrap.append(
      node(
        'div',
        t('Hermes 安全与编辑设置', 'Hermes Security & Editing'),
        'agent-profiles-title muted',
      ),
    );

    const pairRow = node('div', undefined, 'agent-profile-row');
    const pairInfo = node('div', undefined, 'agent-profile-info');
    const pairTitle = node('div', undefined, 'agent-profile-title');
    pairTitle.append(
      node('span', t('本地服务配对鉴权', 'Local Service Pairing'), 'agent-profile-name'),
      node(
        'span',
        hermesInfo.paired ? t('已配对', 'Paired') : t('未配对', 'Not paired'),
        hermesInfo.paired ? 'settings-badge is-ok' : 'settings-badge is-warn',
      ),
    );
    pairInfo.append(
      pairTitle,
      node(
        'div',
        t(
          'Hermes 插件在发送对话数据或接受改写前会通过 LOOM_AUTH_TOKEN 校验本机 Context Loom 身份；校验未通过时自动跳过，不影响模型请求。',
          'Hermes verifies this local Context Loom service via LOOM_AUTH_TOKEN before sending conversation data or accepting edits; unverified listeners are skipped.',
        ),
        'agent-profile-hint muted',
      ),
    );
    const pairBusy = busyAgentKeys.has('hermes:pair');
    const pairBtn = node(
      'button',
      pairBusy
        ? t('配对中…', 'Pairing…')
        : hermesInfo.paired
          ? t('重新配对', 'Re-pair')
          : t('一键配对', 'Pair now'),
      hermesInfo.paired ? 'settings-copy-btn' : 'btn-primary agent-action-btn',
    ) as HTMLButtonElement;
    pairBtn.id = 'agent-hermes-pair';
    pairBtn.type = 'button';
    pairBtn.disabled = !agent.canToggle || pairBusy;
    pairBtn.addEventListener('click', () => {
      void updateHermesConfigAction('pair');
    });
    pairRow.append(pairInfo, pairBtn);
    controlsWrap.append(pairRow);

    const editRow = node('div', undefined, 'agent-profile-row');
    const editInfo = node('div', undefined, 'agent-profile-info');
    const editTitle = node('div', undefined, 'agent-profile-title');
    editTitle.append(
      node('span', t('允许上下文编辑（Opt-in）', 'Context Editing (Opt-in)'), 'agent-profile-name'),
      node(
        'span',
        hermesInfo.contextEditEnabled
          ? t('已开启', 'Enabled')
          : t('已关闭（默认）', 'Disabled (default)'),
        hermesInfo.contextEditEnabled ? 'settings-badge is-ok' : 'settings-badge is-muted',
      ),
    );
    editInfo.append(
      editTitle,
      node(
        'div',
        t(
          '默认关闭。开启后，已配对的 Context Loom 可在请求发出前替换消息、系统提示词（system/instructions）、模型（model）和工具定义（tools），不会修改 Hermes 本地 state.db。',
          'Disabled by default. When enabled, a paired Context Loom server may replace outgoing messages, system instructions, model, and tools before dispatch without modifying Hermes state.db.',
        ),
        'agent-profile-hint muted',
      ),
    );
    const editBusy = busyAgentKeys.has('hermes:context-edit');
    const editBtn = node(
      'button',
      editBusy
        ? t('更新中…', 'Updating…')
        : hermesInfo.contextEditEnabled
          ? t('关闭编辑', 'Disable')
          : t('开启编辑', 'Enable'),
      hermesInfo.contextEditEnabled ? 'settings-copy-btn' : 'btn-primary agent-action-btn',
    ) as HTMLButtonElement;
    editBtn.id = 'agent-hermes-context-edit';
    editBtn.type = 'button';
    editBtn.disabled = !agent.canToggle || editBusy;
    editBtn.addEventListener('click', () => {
      void updateHermesConfigAction('context-edit', !hermesInfo.contextEditEnabled);
    });
    editRow.append(editInfo, editBtn);
    controlsWrap.append(editRow);

    if (!hermesInfo.paired && hermesInfo.pairCommand) {
      const maskedDisplay = hermesInfo.pairCommand.startsWith('hermes loom --pair ')
        ? 'hermes loom --pair ••••••••••••••••'
        : hermesInfo.pairCommand;
      const pairCmdRow = node('div', undefined, 'agent-cmd-row');
      pairCmdRow.append(
        node('span', t('手动配对命令', 'Manual pair'), 'agent-cmd-label muted'),
        node('code', maskedDisplay, 'agent-cmd-code mono'),
        createCopyAction(
          () => hermesInfo.pairCommand,
          t('复制', 'Copy'),
          t('已复制配对命令', 'Pairing command copied'),
        ),
      );
      controlsWrap.append(pairCmdRow);
    }

    item.append(controlsWrap);
  }

  if (agent.id === 'dsh' && agent.profiles && agent.profiles.length > 0) {
    const profilesWrap = node('div', undefined, 'agent-profiles');
    profilesWrap.append(
      node('div', t('DSH Profile（接入目标）', 'DSH Profiles'), 'agent-profiles-title muted'),
    );
    for (const profile of agent.profiles) {
      profilesWrap.append(renderDshProfileRow(agent, profile));
    }
    item.append(profilesWrap);
  }

  const primaryConnected =
    agent.id === 'dsh'
      ? (agent.profiles?.find((profile) => profile.name === 'web')?.connected ?? agent.connected)
      : agent.connected;
  const manualCommand = primaryConnected ? agent.uninstallCommand : agent.installCommand;
  if (manualCommand) {
    const cmdRow = node('div', undefined, 'agent-cmd-row');
    cmdRow.append(
      node(
        'span',
        primaryConnected
          ? t('手动卸载命令', 'Manual uninstall')
          : t('手动接入命令', 'Manual install'),
        'agent-cmd-label muted',
      ),
      node('code', manualCommand, 'agent-cmd-code mono'),
      createCopyAction(() => manualCommand, t('复制', 'Copy'), t('已复制命令', 'Command copied')),
    );
    item.append(cmdRow);
  }

  return item;
}

function renderAgentIntegrationsCard(): HTMLElement | null {
  if (currentAgents === null && agentsError === null) return null;

  const card = node('section', undefined, 'settings-card');
  card.id = 'settings-agent-integrations';

  const cardHead = node('div', undefined, 'settings-card-head');
  const headLeft = node('div', undefined, 'settings-card-head-left');
  headLeft.append(node('h2', t('Agent 接入', 'Agent Integrations'), 'settings-card-title'));

  if (currentAgents) {
    const installedCount = currentAgents.filter((a) => a.installed).length;
    const connectedCount = currentAgents.filter((a) => a.connected).length;
    headLeft.append(
      node(
        'span',
        t(
          `已检测 ${installedCount} 个 · 已接入 ${connectedCount} 个`,
          `${installedCount} detected · ${connectedCount} connected`,
        ),
        connectedCount > 0 ? 'settings-badge is-ok' : 'settings-badge is-muted',
      ),
    );
  } else if (agentsError) {
    headLeft.append(node('span', t('检测失败', 'Detection failed'), 'settings-badge is-warn'));
  }

  const headActions = node('div', undefined, 'settings-card-head-actions');
  const detectBtn = node(
    'button',
    loadingAgents ? t('检测中…', 'Detecting…') : t('重新检测', 'Re-detect'),
    'settings-copy-btn',
  ) as HTMLButtonElement;
  detectBtn.id = 'setting-agents-redetect';
  detectBtn.type = 'button';
  detectBtn.disabled = loadingAgents;
  detectBtn.addEventListener('click', () => {
    void reloadAgentIntegrations(true);
  });

  const toggleBtn = node(
    'button',
    agentsSectionExpanded ? t('收起', 'Collapse') : t('展开', 'Expand'),
    'settings-copy-btn settings-collapse-btn',
  ) as HTMLButtonElement;
  toggleBtn.id = 'setting-agents-toggle';
  toggleBtn.type = 'button';
  toggleBtn.setAttribute('aria-expanded', String(agentsSectionExpanded));
  toggleBtn.setAttribute('aria-controls', 'settings-agent-integrations-body');
  toggleBtn.addEventListener('click', () => {
    agentsSectionExpanded = !agentsSectionExpanded;
    renderSettingsPage(true);
  });

  headActions.append(detectBtn, toggleBtn);
  cardHead.append(headLeft, headActions);

  const body = node('div', undefined, 'settings-agent-body');
  body.id = 'settings-agent-integrations-body';
  body.hidden = !agentsSectionExpanded;
  body.append(
    node(
      'p',
      t(
        '自动检测本机已安装的受支持 Agent，并配置是否接入 Context Loom。接入或断开后，请重启对应 Agent（Pi 可执行 /reload）使更改生效。',
        'Automatically detects supported agents installed on this machine so you can connect or disconnect Context Loom. Restart the target agent (or run /reload in Pi) after changes.',
      ),
      'settings-card-desc muted',
    ),
  );

  if (agentsError) {
    body.append(
      node(
        'div',
        t(`检测本机 Agent 失败：${agentsError}`, `Failed to detect local agents: ${agentsError}`),
        'note note-warn',
      ),
    );
  }

  if (currentAgents && currentAgents.length > 0) {
    const list = node('div', undefined, 'agent-list');
    for (const agent of currentAgents) {
      list.append(renderAgentIntegrationItem(agent));
    }
    body.append(list);
  }

  card.append(cardHead, body);
  return card;
}

function localizedPeerAgentNote(
  hostKind: CrossEnvDetectionResult['hostKind'],
  env: PeerEnvironmentStatus,
  agent: PeerAgentStatus,
): string | null {
  if (hostKind === 'wsl' && env.kind === 'windows') {
    if (agent.id === 'codex') {
      if (agent.liveConnectionKind === 'unmanaged') {
        return t(
          `检测到 Windows 端 ${agent.configDir}/config.toml 已手动指向 Context Loom，请手动编辑。`,
          agent.liveNote ??
            'Windows Codex config.toml manually points to Context Loom; edit it directly.',
        );
      }
      if (agent.externalProxy) {
        return t(
          `检测到 Windows 端 config.toml 当前由其他本地代理（${agent.externalProxy.url}）接管。直接覆写会与该代理冲突（且 WSL NAT 模式下无法访问 Windows 127.0.0.1）；推荐开启「历史同步」实现零冲突查看，或将下方 @codex 串联代理地址填入该本地代理的上游地址。`,
          `Windows Codex config.toml is already routed through another local proxy (${agent.externalProxy.url}). Overwriting config.toml would conflict with it (and WSL NAT cannot reach Windows 127.0.0.1). Enable History Sync for zero-conflict inspection, or paste the @codex chained proxy URL below into that proxy's upstream.`,
        );
      }
      return agent.liveConnected
        ? t(
            '已通过 Windows 端 .codex/config.toml 路由至本机 127.0.0.1（利用 WSL2 localhost 转发），支持 Codex 桌面端与 CLI。',
            'Connected via Windows .codex/config.toml routed to 127.0.0.1 via WSL2 localhost forwarding (Codex Desktop & CLI).',
          )
        : t(
            '「实时接入」仅改写 Windows 端 .codex/config.toml（不写入 Linux 路径到 hooks.json），通过 WSL2 localhost 转发捕获 Codex 桌面端与 CLI 请求。',
            'Live Capture updates Windows .codex/config.toml (without writing Linux paths to hooks.json) to capture Codex Desktop & CLI via WSL2 localhost forwarding.',
          );
    }
    if (agent.id === 'antigravity') {
      if (agent.liveConnectionKind === 'unmanaged') {
        return t(
          '检测到未受管的 Windows 端 Antigravity 插件目录，请手动管理。',
          agent.liveNote ?? 'Found an unmanaged Antigravity plugin on Windows.',
        );
      }
      return agent.liveConnected
        ? t(
            '已在 Windows 端 .gemini/config/plugins/context-loom 安装受管钩子插件，通过 127.0.0.1 触发准实时同步。',
            'Managed hook plugin installed in Windows .gemini/config/plugins/context-loom; notifies Loom over 127.0.0.1.',
          )
        : t(
            '「实时接入」会在 Windows 端安装跨平台钩子插件，并自动开启 Windows Antigravity 历史目录同步。',
            'Live Capture installs the cross-platform hook plugin on Windows and automatically enables Windows Antigravity history sync.',
          );
    }
    if (agent.id === 'pi') {
      if (agent.liveConnectionKind === 'unmanaged') {
        return t(
          '检测到未受 Context Loom 管理的 Windows 端 Pi 扩展或包安装，请直接在 Windows 侧管理。',
          agent.liveNote ??
            'Windows Pi already has an unmanaged extension or Pi package install; manage it directly.',
        );
      }
      return agent.liveConnected
        ? t(
            '已在 Windows 端 .pi/agent/extensions/context-loom.ts 安装受管扩展（经 \\\\wsl.localhost 加载并路由至本机 127.0.0.1），支持实时捕获与代理侧上下文编辑。',
            'Connected via Windows .pi/agent/extensions/context-loom.ts (loaded over \\\\wsl.localhost and routed to 127.0.0.1) for live capture and proxy-side context editing.',
          )
        : t(
            '「实时接入」会在 Windows 端写入受管 Pi 扩展（经 \\\\wsl.localhost 加载本机编译产物并通过 127.0.0.1 转发），重启 Windows Pi 或执行 /reload 生效。',
            'Live Capture writes a managed extension shim in Windows .pi/agent/extensions/context-loom.ts (via \\\\wsl.localhost -> 127.0.0.1). Restart Windows Pi or run /reload.',
          );
    }
    if (agent.id === 'openclaw') {
      if (agent.liveConnectionKind === 'unmanaged') {
        return t(
          'Windows 端 OpenClaw 插件由外部管理安装，请在 Windows 侧手动卸载。',
          agent.liveNote ?? 'Windows OpenClaw plugin is managed externally; uninstall it directly.',
        );
      }
      return agent.liveConnected
        ? t(
            '已通过 Windows 端 .openclaw/openclaw.json 接入（\\\\wsl.localhost 插件路径、autoStart=false，直连 WSL Loom 127.0.0.1），支持实时捕获与代理侧上下文编辑。',
            'Connected via Windows .openclaw/openclaw.json (\\\\wsl.localhost plugin path, autoStart=false, routed to WSL Loom over 127.0.0.1).',
          )
        : t(
            '「实时接入」将更新 Windows 端 .openclaw/openclaw.json（写入 \\\\wsl.localhost 插件路径并直连 WSL 127.0.0.1），重载或重启 Windows OpenClaw Gateway 后生效。',
            'Live Capture updates Windows .openclaw/openclaw.json (\\\\wsl.localhost plugin path -> WSL 127.0.0.1). Reload or restart Windows OpenClaw Gateway.',
          );
    }
    return t(
      '当前支持只读历史同步（无需改动 Windows 端配置）；如需实时捕获请在 Windows 端 DSH 插件页安装 context-loom。',
      'Read-only History Sync is supported without modifying Windows configs; install context-loom in Windows DSH Plugins for live capture.',
    );
  }
  if (hostKind === 'windows' && env.kind === 'wsl') {
    if (agent.id === 'codex' || agent.id === 'antigravity') {
      return t(
        'Windows → WSL 方向默认提供只读历史同步（经 \\\\wsl.localhost 读取）；WSL 默认 NAT 模式下容器内 127.0.0.1 无法直连宿主机，实时接入需先在 .wslconfig 启用 networkingMode=mirrored。',
        'Windows -> WSL provides zero-config read-only History Sync via \\\\wsl.localhost. Live capture from WSL to Windows requires networkingMode=mirrored in .wslconfig.',
      );
    }
    return t(
      '通过 \\\\wsl.localhost 只读同步 WSL 中的本地会话历史，不会修改 WSL 侧配置文件。',
      'Reads WSL session history read-only via \\\\wsl.localhost without modifying WSL configs.',
    );
  }
  return agent.liveNote ?? null;
}

function renderCrossEnvAgentRow(
  hostKind: CrossEnvDetectionResult['hostKind'],
  env: PeerEnvironmentStatus,
  agent: PeerAgentStatus,
): HTMLElement {
  const item = node('div', undefined, 'agent-item cross-env-agent-item');
  item.setAttribute('data-cross-env', env.id);
  item.setAttribute('data-agent', agent.id);

  const head = node('div', undefined, 'agent-item-head');
  const titleWrap = node('div', undefined, 'agent-item-title-wrap');
  titleWrap.append(createAgentIconBox(agent.id));
  titleWrap.append(node('span', agent.name, 'agent-item-name'));

  if (agent.historySyncEnabled) {
    titleWrap.append(node('span', t('历史同步中', 'History sync on'), 'settings-badge is-ok'));
  }
  if (agent.liveConnected) {
    titleWrap.append(
      node(
        'span',
        agent.liveConnectionKind === 'unmanaged'
          ? t('实时已接入（手动）', 'Live (manual)')
          : t('实时已接入', 'Live connected'),
        'settings-badge is-ok',
      ),
    );
  }
  if (agent.externalProxy) {
    titleWrap.append(
      node(
        'span',
        t(
          `已有本地代理 (${agent.externalProxy.host})`,
          `Local proxy (${agent.externalProxy.host})`,
        ),
        'settings-badge is-warn',
      ),
    );
  }
  if (!agent.historySyncEnabled && !agent.liveConnected && !agent.externalProxy) {
    titleWrap.append(node('span', t('未接入', 'Not connected'), 'settings-badge is-muted'));
  }

  const actions = node('div', undefined, 'agent-item-actions');

  const histBusy = busyCrossEnvKeys.has(`${env.id}:${agent.id}:history`);
  const histBtn = node(
    'button',
    histBusy
      ? t('处理中…', 'Working…')
      : agent.historySyncEnabled
        ? t('关闭历史同步', 'Disable History')
        : t('开启历史同步', 'Enable History'),
    agent.historySyncEnabled ? 'settings-copy-btn' : 'btn-primary agent-action-btn',
  ) as HTMLButtonElement;
  histBtn.id = `cross-env-history-${env.id.replace(/[^a-zA-Z0-9_-]/g, '_')}-${agent.id}`;
  histBtn.type = 'button';
  histBtn.disabled = !agent.canHistorySync || histBusy;
  histBtn.addEventListener('click', () => {
    void toggleCrossEnvAction(env, agent, 'history', !agent.historySyncEnabled);
  });
  actions.append(histBtn);

  if (agent.canLiveConnect || agent.liveConnected) {
    const liveBusy = busyCrossEnvKeys.has(`${env.id}:${agent.id}:live`);
    const liveBtn = node(
      'button',
      liveBusy
        ? t('处理中…', 'Working…')
        : agent.liveConnected
          ? t('断开实时接入', 'Disconnect Live')
          : t('开启实时接入', 'Connect Live'),
      agent.liveConnected ? 'settings-copy-btn' : 'btn-primary agent-action-btn',
    ) as HTMLButtonElement;
    liveBtn.id = `cross-env-live-${env.id.replace(/[^a-zA-Z0-9_-]/g, '_')}-${agent.id}`;
    liveBtn.type = 'button';
    liveBtn.disabled = !agent.canLiveConnect || liveBusy;
    liveBtn.addEventListener('click', () => {
      void toggleCrossEnvAction(env, agent, 'live', !agent.liveConnected);
    });
    actions.append(liveBtn);
  }

  head.append(titleWrap, actions);
  item.append(head);

  const meta = node('div', undefined, 'agent-meta');
  const pathRow = node('div', undefined, 'agent-meta-row');
  pathRow.append(
    node('span', t('数据目录', 'Data dir'), 'agent-meta-label'),
    node('code', agent.sessionRoots.join(', ') || agent.configDir, 'agent-meta-value mono'),
  );
  meta.append(pathRow);
  item.append(meta);

  const note = localizedPeerAgentNote(hostKind, env, agent);
  if (note) {
    item.append(node('div', note, 'agent-note muted'));
  }
  if (agent.id === 'codex' && agent.externalProxy) {
    item.append(
      renderCodexExternalProxyHelper(`cross-env-${env.id.replace(/[^a-zA-Z0-9_-]/g, '_')}-codex`),
    );
  }

  return item;
}

function renderCrossEnvCard(settings: LoomSettings): HTMLElement {
  const card = node('section', undefined, 'settings-card');
  card.id = 'settings-cross-env';

  const configuredRootCount = Object.values(settings.crossEnv?.extraRoots ?? {}).reduce(
    (sum, list) => sum + (Array.isArray(list) ? list.length : 0),
    0,
  );

  const cardHead = node('div', undefined, 'settings-card-head');
  const headLeft = node('div', undefined, 'settings-card-head-left');
  headLeft.append(
    node(
      'h2',
      t('跨环境接入（Windows / WSL）', 'Cross-Environment (Windows / WSL)'),
      'settings-card-title',
    ),
  );

  if (loadingCrossEnv) {
    headLeft.append(node('span', t('检测中…', 'Detecting…'), 'settings-badge is-muted'));
  } else if (crossEnvError) {
    headLeft.append(node('span', t('检测失败', 'Detection failed'), 'settings-badge is-warn'));
  } else if (currentCrossEnv) {
    if (!currentCrossEnv.supported) {
      headLeft.append(
        node('span', t('当前系统不适用', 'Not applicable'), 'settings-badge is-muted'),
      );
    } else {
      const envCount = currentCrossEnv.environments.length;
      const activeCount = currentCrossEnv.environments.reduce(
        (sum, env) =>
          sum + env.agents.filter((a) => a.historySyncEnabled || a.liveConnected).length,
        0,
      );
      headLeft.append(
        node(
          'span',
          t(
            `${envCount} 个对端环境 · ${activeCount} 项已启用`,
            `${envCount} peer env · ${activeCount} active`,
          ),
          activeCount > 0 ? 'settings-badge is-ok' : 'settings-badge is-muted',
        ),
      );
    }
  } else if (configuredRootCount > 0) {
    headLeft.append(
      node(
        'span',
        t(`已启用 ${configuredRootCount} 个跨环境目录`, `${configuredRootCount} roots active`),
        'settings-badge is-ok',
      ),
    );
  } else {
    headLeft.append(node('span', t('按需检测', 'On-demand'), 'settings-badge is-muted'));
  }

  const headActions = node('div', undefined, 'settings-card-head-actions');
  const detectBtn = node(
    'button',
    loadingCrossEnv
      ? t('检测中…', 'Detecting…')
      : currentCrossEnv
        ? t('重新检测', 'Re-detect')
        : t('检测', 'Detect'),
    'settings-copy-btn',
  ) as HTMLButtonElement;
  detectBtn.id = 'setting-cross-env-detect';
  detectBtn.type = 'button';
  detectBtn.disabled = loadingCrossEnv;
  detectBtn.addEventListener('click', () => {
    crossEnvSectionExpanded = true;
    void detectCrossEnvAction(true);
  });

  const toggleBtn = node(
    'button',
    crossEnvSectionExpanded ? t('收起', 'Collapse') : t('展开', 'Expand'),
    'settings-copy-btn settings-collapse-btn',
  ) as HTMLButtonElement;
  toggleBtn.id = 'setting-cross-env-toggle';
  toggleBtn.type = 'button';
  toggleBtn.setAttribute('aria-expanded', String(crossEnvSectionExpanded));
  toggleBtn.setAttribute('aria-controls', 'settings-cross-env-body');
  toggleBtn.addEventListener('click', () => {
    crossEnvSectionExpanded = !crossEnvSectionExpanded;
    renderSettingsPage(true);
    if (crossEnvSectionExpanded && currentCrossEnv === null && !loadingCrossEnv) {
      void detectCrossEnvAction(false);
    }
  });

  headActions.append(detectBtn, toggleBtn);
  cardHead.append(headLeft, headActions);

  const body = node('div', undefined, 'settings-agent-body');
  body.id = 'settings-cross-env-body';
  body.hidden = !crossEnvSectionExpanded;
  body.append(
    node(
      'p',
      t(
        '仅在点击检测或展开时扫描 Windows 宿主机与 WSL 发行版中的 Agent（不会在后台启动休眠的 WSL）。支持双向跨环境只读历史同步，以及 WSL → Windows 方向的 Codex / Antigravity / Pi / OpenClaw 实时接入。',
        'Scans peer Windows host or WSL distributions only on demand (never wakes sleeping WSL VMs in the background). Supports bidirectional read-only History Sync and WSL -> Windows live capture for Codex, Antigravity, Pi, and OpenClaw.',
      ),
      'settings-card-desc muted',
    ),
  );

  if (crossEnvError) {
    body.append(
      node(
        'div',
        t(
          `检测跨环境 Agent 失败：${crossEnvError}`,
          `Cross-environment detection failed: ${crossEnvError}`,
        ),
        'note note-warn',
      ),
    );
  } else if (loadingCrossEnv && !currentCrossEnv) {
    body.append(
      node(
        'div',
        t('正在检测对端环境与已安装的 Agent…', 'Detecting peer environments and agents…'),
        'note muted',
      ),
    );
  } else if (currentCrossEnv) {
    if (!currentCrossEnv.supported) {
      body.append(
        node(
          'div',
          t(
            '当前运行环境既不是 Windows 也不是 WSL，跨环境接入仅适用于 Windows 宿主机与 WSL 互通场景。',
            'Cross-environment integration is only applicable on Windows (for WSL distros) and inside WSL (for the Windows host).',
          ),
          'note muted',
        ),
      );
    } else if (currentCrossEnv.environments.length === 0) {
      body.append(
        node(
          'div',
          currentCrossEnv.hostKind === 'wsl'
            ? t(
                '未在 /mnt/c/Users 下检测到可访问的 Windows 用户目录。',
                'No accessible Windows user directories were detected under /mnt/c/Users.',
              )
            : t(
                '未检测到已安装且可访问主目录的 WSL 发行版。',
                'No WSL distributions with accessible home directories were detected.',
              ),
          'note muted',
        ),
      );
    } else {
      const hostHint =
        currentCrossEnv.hostKind === 'wsl'
          ? t(
              `当前位于 WSL${currentCrossEnv.hostDistro ? `（${currentCrossEnv.hostDistro}）` : ''}，已检测到以下 Windows 宿主机用户：`,
              `Running inside WSL${currentCrossEnv.hostDistro ? ` (${currentCrossEnv.hostDistro})` : ''}. Detected Windows host users:`,
            )
          : t(
              '当前位于 Windows，已检测到以下 WSL 发行版用户（通过 \\\\wsl.localhost 只读同步历史）：',
              'Running on Windows. Detected WSL distribution users (read-only History Sync via \\\\wsl.localhost):',
            );
      body.append(node('div', hostHint, 'cross-env-host-hint muted'));

      const envList = node('div', undefined, 'cross-env-list');
      for (const env of currentCrossEnv.environments) {
        const group = node('div', undefined, 'cross-env-group');
        const groupHead = node('div', undefined, 'cross-env-group-head');
        const groupTitle = node('div', undefined, 'cross-env-group-title');
        groupTitle.append(
          node('span', env.kind === 'windows' ? 'Windows' : 'WSL', 'settings-badge is-muted'),
          node('span', env.label, 'cross-env-group-name'),
        );
        groupHead.append(groupTitle, node('code', env.homeDir, 'cross-env-group-path mono muted'));
        group.append(groupHead);

        const installedAgents = env.agents.filter((a) => a.installed);
        const notInstalledAgents = env.agents.filter((a) => !a.installed);
        if (installedAgents.length === 0) {
          group.append(
            node(
              'div',
              t(
                '该用户目录下未检测到已安装的 Codex / Antigravity / Pi / DSH / OpenClaw。',
                'No installed Codex, Antigravity, Pi, DSH, or OpenClaw data directories were detected in this home directory.',
              ),
              'cross-env-empty muted',
            ),
          );
        } else {
          const agentList = node('div', undefined, 'agent-list');
          for (const agent of installedAgents) {
            agentList.append(renderCrossEnvAgentRow(currentCrossEnv.hostKind, env, agent));
          }
          group.append(agentList);
          if (notInstalledAgents.length > 0) {
            group.append(
              node(
                'div',
                t(
                  `未检测到：${notInstalledAgents.map((a) => a.name).join('、')}`,
                  `Not detected: ${notInstalledAgents.map((a) => a.name).join(', ')}`,
                ),
                'cross-env-missing muted',
              ),
            );
          }
        }
        envList.append(group);
      }
      body.append(envList);
    }
  }

  card.append(cardHead, body);
  return card;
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

  // Card 1: Agent Integrations (auto-detected) — placed first for visibility
  const agentsCard = renderAgentIntegrationsCard();
  if (agentsCard) container.append(agentsCard);

  // Card 1b: Cross-Environment (Windows / WSL) — on-demand detection
  container.append(renderCrossEnvCard(settings));

  // Card 2: Appearance & Context Editing Preferences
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

  // Card 3: Service & Storage Overview
  if (info) {
    const serviceCard = node('section', undefined, 'settings-card');
    serviceCard.id = 'settings-service-overview';
    const serviceHead = node('div', undefined, 'settings-card-head');
    const headLeft = node('div', undefined, 'settings-card-head-left');
    headLeft.append(
      node('h2', t('服务与存储概览', 'Service & Storage'), 'settings-card-title'),
      node(
        'span',
        t('仅本机回环 · Pi / DSH 只读同步', 'Loopback Only · Pi / DSH Read-Only'),
        'settings-badge is-ok',
      ),
    );
    const serviceHeadActions = node('div', undefined, 'settings-card-head-actions');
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
    const serviceDetailsToggle = node(
      'button',
      serviceDetailsExpanded ? t('收起详情', 'Hide Details') : t('展开详情', 'Details'),
      'settings-copy-btn settings-collapse-btn',
    ) as HTMLButtonElement;
    serviceDetailsToggle.id = 'setting-service-details-toggle';
    serviceDetailsToggle.type = 'button';
    serviceDetailsToggle.setAttribute('aria-expanded', String(serviceDetailsExpanded));
    serviceDetailsToggle.setAttribute('aria-controls', 'settings-service-details-body');
    serviceDetailsToggle.addEventListener('click', () => {
      serviceDetailsExpanded = !serviceDetailsExpanded;
      renderSettingsPage(true);
    });
    serviceHeadActions.append(refreshBtn, serviceDetailsToggle);
    serviceHead.append(headLeft, serviceHeadActions);
    serviceCard.append(serviceHead);

    const statsGrid = node('div', undefined, 'settings-stats');
    statsGrid.id = 'settings-service-stats';
    const versionText = info.version ? `v${info.version}` : '—';
    const pidText =
      typeof info.pid === 'number'
        ? t(`进程 PID ${info.pid}`, `PID ${info.pid}`)
        : t('本机后台服务', 'Local daemon');
    statsGrid.append(createStatTile(t('版本与进程', 'Version & Process'), versionText, pidText));

    if (info.storage) {
      const s = info.storage;
      const reclaimable =
        typeof s.reclaimableBytes === 'number' && s.reclaimableBytes >= 32 * 1024 * 1024
          ? s.reclaimableBytes
          : 0;
      const dbSub =
        reclaimable > 0 && s.autoVacuum !== 2
          ? t(
              `WAL ${formatBytes(s.walBytes)} · 可回收 ${formatBytes(reclaimable)}（运行 loom compact --confirm 释放）`,
              `WAL ${formatBytes(s.walBytes)} · ${formatBytes(reclaimable)} reclaimable (run loom compact --confirm)`,
            )
          : s.walBytes > 0
            ? t(`WAL 日志 ${formatBytes(s.walBytes)}`, `WAL ${formatBytes(s.walBytes)}`)
            : t('WAL 已合并', 'WAL clean');
      statsGrid.append(
        createStatTile(t('SQLite 数据库', 'SQLite Database'), formatBytes(s.databaseBytes), dbSub),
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

    const serviceDetailsBody = node('div', undefined, 'settings-service-details');
    serviceDetailsBody.id = 'settings-service-details-body';
    serviceDetailsBody.hidden = !serviceDetailsExpanded;
    serviceDetailsBody.append(
      node(
        'p',
        t(
          '代理仅监听 127.0.0.1，转发时剥离认证密钥、绝不写入磁盘；Pi 与 DSH 历史同步默认只读、编辑仅在代理层生效（仅在首页删除会话时显式勾选才将本地会话文件移入 7 天回收站）。',
          'Proxy binds strictly to 127.0.0.1 and strips auth headers before persistence. Pi and DSH history sync is read-only by default and context edits apply solely at the proxy layer (local session files are only moved into 7-day Trash when explicitly opted in during session deletion).',
        ),
        'settings-card-desc muted',
      ),
    );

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
    if (Array.isArray(info.dshRoots) && info.dshRoots.length > 0) {
      for (let i = 0; i < info.dshRoots.length; i++) {
        const rootPath = info.dshRoots[i] ?? '';
        const label =
          info.dshRoots.length === 1
            ? t('DSH 同步目录', 'DSH Sync Root')
            : t(`DSH 同步目录 #${i + 1}`, `DSH Sync Root #${i + 1}`);
        kvList.append(createKvRow(label, rootPath));
      }
    } else if (Array.isArray(info.dshRoots)) {
      kvList.append(
        createKvRow(t('DSH 同步目录', 'DSH Sync Root'), t('未配置', 'Not configured'), false),
      );
    }
    if (info.agentRoots) {
      for (const [agentKey, rootPaths] of Object.entries(info.agentRoots)) {
        if (agentKey === 'dsh' || agentKey === 'pi' || !Array.isArray(rootPaths)) continue;
        const agentName = agentDisplayLabel(agentKey);
        if (rootPaths.length > 0) {
          for (let i = 0; i < rootPaths.length; i++) {
            const rootPath = rootPaths[i] ?? '';
            const label =
              rootPaths.length === 1
                ? t(`${agentName} 同步目录`, `${agentName} Sync Root`)
                : t(`${agentName} 同步目录 #${i + 1}`, `${agentName} Sync Root #${i + 1}`);
            kvList.append(createKvRow(label, rootPath));
          }
        } else {
          kvList.append(
            createKvRow(
              t(`${agentName} 同步目录`, `${agentName} Sync Root`),
              t('未配置', 'Not configured'),
              false,
            ),
          );
        }
      }
    }
    serviceDetailsBody.append(
      kvList,
      node(
        'div',
        t(
          '离线维护命令（终端执行）：loom logs 查看诊断 · loom backup <file> 备份 · loom prune 清理旧记录 · loom storage report 查看空间',
          'CLI maintenance: loom logs (diagnostics) · loom backup <file> · loom prune · loom storage report',
        ),
        'settings-cli-hint mono',
      ),
    );
    serviceCard.append(serviceDetailsBody);
    container.append(serviceCard);

    // Card 4: Proxy URL Builder
    const proxyCard = node('section', undefined, 'settings-card');
    proxyCard.append(
      node('h2', t('本地代理地址生成器', 'Local Proxy URL Builder'), 'settings-card-title'),
      node(
        'p',
        t(
          'Pi 与 DSH 接入后会自动接管模型流量。如果你需要手动验证或将其他工具的 Base URL 经本机代理转发（支持 OpenAI Chat Completions / Responses、Anthropic Messages、Google Interactions），可在下方生成编码后的本地代理地址：',
          'Pi and DSH integrations route traffic automatically. To test manually or forward another client through this local proxy (OpenAI Chat Completions / Responses, Anthropic Messages, Google Interactions), build an encoded proxy URL below:',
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
