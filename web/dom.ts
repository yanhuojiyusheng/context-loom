import { t } from './i18n.js';
import type { ConfirmDialogStep, ConfirmDialogStepInput, MetaTone } from './types.js';

export const SVG_NS = 'http://www.w3.org/2000/svg';

export function el(id: string): HTMLElement {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing element: ${id}`);
  return element;
}

export function node<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text?: string,
  className?: string,
): HTMLElementTagNameMap[K] {
  const result = document.createElement(tag);
  if (text !== undefined) result.textContent = text;
  if (className) result.className = className;
  return result;
}

export function svg<K extends keyof SVGElementTagNameMap>(tag: K): SVGElementTagNameMap[K] {
  return document.createElementNS(SVG_NS, tag);
}

export function addClass(element: HTMLElement, name: string): void {
  const names = element.className ? element.className.split(' ') : [];
  if (!names.includes(name)) element.className = [...names, name].join(' ');
}

export function removeClass(element: HTMLElement, name: string): void {
  if (!element.className) return;
  element.className = element.className
    .split(' ')
    .filter((item) => item && item !== name)
    .join(' ');
}

export function findElement(
  root: HTMLElement,
  predicate: (item: HTMLElement) => boolean,
): HTMLElement | undefined {
  if (predicate(root)) return root;
  for (const child of Array.from(root.children)) {
    const found = findElement(child as HTMLElement, predicate);
    if (found) return found;
  }
  return undefined;
}

export function collectElements(
  root: HTMLElement,
  predicate: (item: HTMLElement) => boolean,
  out: HTMLElement[] = [],
): HTMLElement[] {
  if (predicate(root)) out.push(root);
  for (const child of Array.from(root.children)) {
    collectElements(child as HTMLElement, predicate, out);
  }
  return out;
}

export class ApiResponseError extends Error {
  constructor(status: number) {
    super(t(`读取失败（${status}）`, `Request failed (${status})`));
    this.status = status;
  }
  readonly status: number;
}

export function readDeadline(signal?: AbortSignal | null): AbortSignal {
  const deadline = AbortSignal.timeout(15_000);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}

/** Writes can wait a little longer (batch imports/sync), but must never hang forever. */
export function writeDeadline(signal?: AbortSignal | null): AbortSignal {
  const deadline = AbortSignal.timeout(60_000);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}

export async function api<T>(path: string, options?: RequestInit): Promise<T> {
  const method = options?.method?.toUpperCase() ?? 'GET';
  const signal = method === 'GET' ? readDeadline(options?.signal) : writeDeadline(options?.signal);
  try {
    const response = await fetch(path, signal ? { ...options, signal } : options);
    if (!response.ok) throw new ApiResponseError(response.status);
    return (response.status === 204 ? null : await response.json()) as T;
  } catch (error) {
    // 浏览器读取响应正文时可能把超时表现为 AbortError，使用请求信号的原始原因。
    throw signal?.aborted ? signal.reason : error;
  }
}

export function isTimeout(error: unknown): boolean {
  return (error as { name?: string } | null)?.name === 'TimeoutError';
}

// 切换选择后旧请求的结果不能再覆写新选择；调用方 abort 后要能认出这次失败不是真错误。
export function isAbort(error: unknown): boolean {
  return (error as { name?: string } | null)?.name === 'AbortError';
}

export function newAbortController(): AbortController | undefined {
  return typeof AbortController === 'function' ? new AbortController() : undefined;
}

export function setMetaText(text: string): void {
  const meta = el('meta');
  meta.replaceChildren();
  meta.textContent = text;
}

export function setMetaPills(items: Array<{ text: string; tone?: MetaTone }>): void {
  const meta = el('meta');
  meta.textContent = '';
  const nodes: HTMLElement[] = [];
  for (const item of items) {
    if (!item.text) continue;
    nodes.push(
      node('span', item.text, item.tone ? `meta-pill meta-pill-${item.tone}` : 'meta-pill'),
    );
  }
  meta.replaceChildren(...nodes);
}

export function showToast(message: string): void {
  const region = document.getElementById('toast-region');
  if (!region) return;
  const toast = node('div', message, 'toast');
  // 用动画结束事件自动清理，不占用全局定时器，且在动画结束后保持 DOM 干净。
  toast.addEventListener('animationend', () => {
    if (region.children[0] === toast) region.replaceChildren();
  });
  region.replaceChildren(toast);
}

export function scheduleUiReset(callback: () => void, ms: number): void {
  // 仅在真实浏览器存在 window.setTimeout 时延时复原，不干扰测试沙箱里的轮询定时器。
  if (typeof window !== 'undefined' && typeof window.setTimeout === 'function') {
    window.setTimeout(callback, ms);
  }
}

export function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText)
    return Promise.resolve(false);
  return navigator.clipboard.writeText(text).then(
    () => true,
    () => false,
  );
}

export function createCopyButton(
  getText: () => string,
  label = t('复制内容', 'Copy'),
): HTMLButtonElement {
  const button = node('button', undefined, 'copy-btn') as HTMLButtonElement;
  button.type = 'button';
  button.setAttribute('aria-label', label);
  button.title = label;
  let copyEpoch = 0;
  button.addEventListener('click', (event) => {
    event?.stopPropagation?.();
    void copyTextToClipboard(getText()).then((ok) => {
      if (!ok) return;
      const epoch = ++copyEpoch;
      button.dataset.copied = 'true';
      button.title = t('已复制', 'Copied');
      showToast(t('已复制到剪贴板', 'Copied to clipboard'));
      scheduleUiReset(() => {
        if (copyEpoch === epoch) {
          delete button.dataset.copied;
          button.title = label;
        }
      }, 1600);
    });
  });
  button.addEventListener('dblclick', (event) => event?.stopPropagation?.());
  return button;
}

interface ConfirmModalElements {
  modal: HTMLElement;
  title: HTMLElement;
  step: HTMLElement;
  message: HTMLElement;
  options: HTMLElement;
  extra: HTMLElement | null;
  details: HTMLElement;
  cancel: HTMLButtonElement;
  ok: HTMLButtonElement;
  optionInputs: HTMLInputElement[];
  extraInput: HTMLInputElement | null;
}

let confirmEls: ConfirmModalElements | null = null;
let activeConfirmDialog: {
  steps: ConfirmDialogStepInput[];
  index: number;
  resolve: (accepted: boolean) => void;
  previousFocus: HTMLElement | null;
} | null = null;

function resolveConfirmStep(stepInput: ConfirmDialogStepInput): ConfirmDialogStep {
  return typeof stepInput === 'function' ? stepInput() : stepInput;
}

function renderActiveConfirmStep(preserveOptions = false): void {
  if (!activeConfirmDialog || !confirmEls) return;
  const { steps, index } = activeConfirmDialog;
  const stepInput = steps[index];
  if (!stepInput) return;
  const step = resolveConfirmStep(stepInput);
  const total = steps.length;
  const isFinal = index === total - 1;
  confirmEls.title.textContent = step.title;
  if (total > 1) {
    confirmEls.step.hidden = false;
    confirmEls.step.textContent = t(
      `第 ${index + 1} / ${total} 步`,
      `Step ${index + 1} of ${total}`,
    );
    if (isFinal) addClass(confirmEls.step, 'is-final');
    else removeClass(confirmEls.step, 'is-final');
  } else {
    confirmEls.step.hidden = true;
    confirmEls.step.textContent = '';
    removeClass(confirmEls.step, 'is-final');
  }
  confirmEls.message.textContent = step.message;
  if (!preserveOptions) {
    const options = step.options ?? [];
    const optionInputs: HTMLInputElement[] = [];
    confirmEls.optionInputs = optionInputs;
    if (options.length) {
      confirmEls.options.hidden = false;
      const children: HTMLElement[] = [];
      if (step.optionsTitle) {
        children.push(node('p', step.optionsTitle, 'modal-options-title'));
      }
      for (const option of options) {
        const label = node('label', undefined, 'modal-option');
        const main = node('span', undefined, 'modal-option-main');
        const checkbox = node('input');
        checkbox.type = 'checkbox';
        checkbox.checked = option.checked;
        checkbox.value = option.id;
        checkbox.dataset.optionId = option.id;
        optionInputs.push(checkbox);
        checkbox.addEventListener('change', () => {
          step.onOptionToggle?.(option.id, checkbox.checked);
          renderActiveConfirmStep(true);
        });
        main.append(checkbox, node('span', option.label));
        label.append(main);
        if (typeof option.count === 'number') {
          label.append(
            node(
              'span',
              t(`${option.count.toLocaleString('en-US')} 条`, option.count.toLocaleString('en-US')),
              'modal-option-count',
            ),
          );
        }
        children.push(label);
      }
      confirmEls.options.replaceChildren(...children);
    } else {
      confirmEls.options.hidden = true;
      confirmEls.options.replaceChildren();
    }
  }
  if (confirmEls.extra) {
    const extra = step.extraOption;
    if (extra) {
      confirmEls.extra.hidden = false;
      const existing = confirmEls.extraInput;
      if (preserveOptions && existing && existing.dataset.optionId === extra.id) {
        existing.checked = extra.checked;
        existing.disabled = Boolean(extra.disabled);
      } else {
        const label = node('label', undefined, 'modal-extra-option');
        const main = node('span', undefined, 'modal-option-main');
        const checkbox = node('input') as HTMLInputElement;
        checkbox.id = `confirm-modal-extra-${extra.id}`;
        checkbox.type = 'checkbox';
        checkbox.checked = extra.checked;
        checkbox.disabled = Boolean(extra.disabled);
        checkbox.value = extra.id;
        checkbox.dataset.optionId = extra.id;
        checkbox.addEventListener('change', () => {
          extra.onToggle(checkbox.checked);
          renderActiveConfirmStep(true);
        });
        main.append(checkbox, node('span', extra.label));
        label.append(main);
        if (extra.hint) label.append(node('small', extra.hint, 'modal-extra-hint'));
        confirmEls.extraInput = checkbox;
        confirmEls.extra.replaceChildren(label);
      }
    } else {
      confirmEls.extra.hidden = true;
      confirmEls.extra.replaceChildren();
      confirmEls.extraInput = null;
    }
  }
  const details = step.details?.filter(Boolean) ?? [];
  if (details.length) {
    confirmEls.details.hidden = false;
    confirmEls.details.replaceChildren(...details.map((text) => node('li', text)));
    if (step.tone === 'danger') addClass(confirmEls.details, 'is-danger');
    else removeClass(confirmEls.details, 'is-danger');
  } else {
    confirmEls.details.hidden = true;
    confirmEls.details.replaceChildren();
    removeClass(confirmEls.details, 'is-danger');
  }
  confirmEls.cancel.textContent = step.cancelLabel ?? t('取消', 'Cancel');
  confirmEls.ok.textContent =
    step.confirmLabel ?? (isFinal ? t('确定', 'Confirm') : t('继续', 'Continue'));
  confirmEls.ok.disabled = Boolean(step.confirmDisabled);
  removeClass(confirmEls.ok, 'is-primary');
  removeClass(confirmEls.ok, 'is-danger');
  addClass(confirmEls.ok, step.tone === 'danger' ? 'is-danger' : 'is-primary');
  if (!preserveOptions) {
    const focusTarget =
      step.tone === 'danger' || confirmEls.ok.disabled ? confirmEls.cancel : confirmEls.ok;
    if (typeof focusTarget.focus === 'function') focusTarget.focus();
  }
}

function closeConfirmDialog(accepted: boolean): void {
  const current = activeConfirmDialog;
  if (!current || !confirmEls) return;
  activeConfirmDialog = null;
  confirmEls.modal.hidden = true;
  confirmEls.options.hidden = true;
  confirmEls.options.replaceChildren();
  confirmEls.optionInputs = [];
  if (confirmEls.extra) {
    confirmEls.extra.hidden = true;
    confirmEls.extra.replaceChildren();
  }
  confirmEls.extraInput = null;
  confirmEls.ok.disabled = false;
  if (typeof document.removeEventListener === 'function') {
    document.removeEventListener('keydown', onConfirmModalKeydown);
  }
  if (current.previousFocus && typeof current.previousFocus.focus === 'function') {
    current.previousFocus.focus();
  }
  current.resolve(accepted);
}

function confirmFocusables(): HTMLElement[] {
  if (!confirmEls || confirmEls.modal.hidden) return [];
  const { cancel, ok, options, optionInputs, extra, extraInput } = confirmEls;
  const controls: HTMLElement[] = [];
  if (!options.hidden) {
    for (const input of optionInputs) {
      if (!input.disabled) controls.push(input);
    }
  }
  if (extra && !extra.hidden && extraInput && !extraInput.disabled) {
    controls.push(extraInput);
  }
  if (!cancel.disabled) controls.push(cancel);
  if (!ok.disabled) controls.push(ok);
  return controls;
}

function onConfirmModalKeydown(event: KeyboardEvent): void {
  if (!activeConfirmDialog) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    closeConfirmDialog(false);
    return;
  }
  if (event.key === 'Tab') {
    const controls = confirmFocusables();
    if (!controls.length) return;
    event.preventDefault();
    const activeElement =
      typeof document !== 'undefined' && 'activeElement' in document
        ? (document.activeElement as HTMLElement | null)
        : null;
    const current = activeElement ? controls.indexOf(activeElement) : -1;
    const next = event.shiftKey
      ? current <= 0
        ? controls.length - 1
        : current - 1
      : current < 0 || current === controls.length - 1
        ? 0
        : current + 1;
    controls[next]?.focus();
  }
}

export function initConfirmModal(): void {
  if (confirmEls) return;
  const elements: ConfirmModalElements = {
    modal: el('confirm-modal'),
    title: el('confirm-modal-title'),
    step: el('confirm-modal-step'),
    message: el('confirm-modal-message'),
    options: el('confirm-modal-options'),
    extra: document.getElementById('confirm-modal-extra'),
    details: el('confirm-modal-details'),
    cancel: el('confirm-modal-cancel') as HTMLButtonElement,
    ok: el('confirm-modal-ok') as HTMLButtonElement,
    optionInputs: [],
    extraInput: null,
  };
  elements.modal.hidden = true;
  elements.options.hidden = true;
  if (elements.extra) elements.extra.hidden = true;
  elements.cancel.addEventListener('click', () => {
    closeConfirmDialog(false);
  });
  elements.ok.addEventListener('click', () => {
    if (!activeConfirmDialog || elements.ok.disabled) return;
    if (activeConfirmDialog.index + 1 < activeConfirmDialog.steps.length) {
      activeConfirmDialog.index++;
      renderActiveConfirmStep();
      return;
    }
    closeConfirmDialog(true);
  });
  elements.modal.addEventListener('click', (event) => {
    if (event.target === elements.modal) closeConfirmDialog(false);
  });
  confirmEls = elements;
}

/**
 * 打开确认弹窗；已有弹窗尚未关闭时，并发调用立即解析为 false，不改变当前弹窗。
 */
export function confirmDialog(
  input: ConfirmDialogStepInput | ConfirmDialogStepInput[],
): Promise<boolean> {
  if (!confirmEls) initConfirmModal();
  const elements = confirmEls;
  const steps = Array.isArray(input) ? input : [input];
  if (!elements || !steps.length || activeConfirmDialog) return Promise.resolve(false);
  const active =
    typeof document !== 'undefined' && 'activeElement' in document
      ? (document.activeElement as HTMLElement | null)
      : null;
  return new Promise<boolean>((resolve) => {
    activeConfirmDialog = { steps, index: 0, resolve, previousFocus: active };
    elements.modal.hidden = false;
    if (typeof document.addEventListener === 'function') {
      document.addEventListener('keydown', onConfirmModalKeydown);
    }
    renderActiveConfirmStep();
  });
}

export function initBackToTop(): void {
  const topButton = document.getElementById('back-to-top');
  if (!topButton || typeof window === 'undefined') return;
  const syncTop = () => {
    topButton.hidden = window.scrollY < Math.max(560, window.innerHeight * 1.4);
  };
  window.addEventListener('scroll', syncTop, { passive: true });
  topButton.addEventListener('click', () => {
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });
  syncTop();
}

// 多主题切换：持久化到 localStorage，选「跟随系统」时随操作系统明暗模式实时响应。
export type ThemeChoice = 'auto' | 'pine' | 'slate' | 'paper' | 'pine-dark' | 'midnight';

export const THEME_CHOICES: readonly ThemeChoice[] = [
  'auto',
  'pine',
  'slate',
  'paper',
  'pine-dark',
  'midnight',
];

const validThemes = new Set<ThemeChoice>(THEME_CHOICES);
const themeListeners = new Set<(choice: ThemeChoice) => void>();
let currentThemeChoice: ThemeChoice | null = null;

export function themeLabel(choice: ThemeChoice): string {
  switch (choice) {
    case 'auto':
      return t('跟随系统', 'System');
    case 'pine':
      return t('松林 · 浅色', 'Pine · Light');
    case 'slate':
      return t('雾蓝 · 浅色', 'Slate · Light');
    case 'paper':
      return t('暖纸 · 浅色', 'Paper · Light');
    case 'pine-dark':
      return t('松墨 · 深色', 'Pine · Dark');
    case 'midnight':
      return t('午夜 · 深色', 'Midnight · Dark');
  }
}

function isThemeChoice(v: unknown): v is ThemeChoice {
  return typeof v === 'string' && validThemes.has(v as ThemeChoice);
}

function systemDarkMedia(): MediaQueryList | null {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: dark)')
    : null;
}

export function getThemeChoice(): ThemeChoice {
  if (currentThemeChoice !== null) return currentThemeChoice;
  try {
    const saved = typeof localStorage !== 'undefined' ? localStorage.getItem('loom-theme') : null;
    currentThemeChoice = isThemeChoice(saved) ? saved : 'auto';
  } catch {
    currentThemeChoice = 'auto';
  }
  return currentThemeChoice;
}

function applyThemeChoice(choice: ThemeChoice): void {
  currentThemeChoice = choice;
  const media = systemDarkMedia();
  const root = (document as { documentElement?: HTMLElement }).documentElement;
  if (root) {
    const dark =
      choice === 'pine-dark' ||
      choice === 'midnight' ||
      (choice === 'auto' && Boolean(media?.matches));
    root.dataset.theme = choice === 'auto' ? (dark ? 'pine-dark' : 'pine') : choice;
    root.dataset.colorMode = dark ? 'dark' : 'light';
  }
  const picker = document.getElementById('theme-select') as HTMLSelectElement | null;
  if (picker && picker.value !== choice) picker.value = choice;
}

export function setThemeChoice(next: ThemeChoice, announce = true): void {
  const choice = isThemeChoice(next) ? next : 'auto';
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem('loom-theme', choice);
  } catch {
    // 私密模式等环境可能禁止写入 localStorage，仅当前页生效即可。
  }
  applyThemeChoice(choice);
  for (const listener of themeListeners) listener(choice);
  if (announce) showToast(t(`已切换主题：${themeLabel(choice)}`, `Theme: ${themeLabel(choice)}`));
}

export function onThemeChange(listener: (choice: ThemeChoice) => void): () => void {
  themeListeners.add(listener);
  return () => themeListeners.delete(listener);
}

export function initThemePicker(): void {
  const media = systemDarkMedia();
  applyThemeChoice(getThemeChoice());
  const picker = document.getElementById('theme-select') as HTMLSelectElement | null;
  picker?.addEventListener('change', () => {
    const next = isThemeChoice(picker.value) ? picker.value : 'auto';
    setThemeChoice(next, true);
  });
  media?.addEventListener?.('change', () => {
    if (getThemeChoice() === 'auto') applyThemeChoice('auto');
  });
}
