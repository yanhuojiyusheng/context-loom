import { agentDisplayLabel, agentShortLabel } from './agent-icon.js';
import { api, el, newAbortController, node, svg } from './dom.js';
import {
  assignSeriesColors,
  CHART_OTHER_COLOR,
  CHART_TOP_LIMIT,
  cacheStats,
  chartAxisTop,
  formatAxisTokens,
  formatTokens,
  inferRowProvider,
  object,
  providerDisplayName,
  tokenCount,
  tokenOrUnknown,
} from './format.js';
import { canonicalModelName, displayModel, displayProvider, locale, t } from './i18n.js';
import type {
  AgentSessionModelSummary,
  AgentSessionUsageSummary,
  CacheStats,
  Detail,
  HomeCostTotal,
  ModelUsage,
  PiSource,
  Summary,
} from './types.js';

export interface HomeCostChartState {
  totals: HomeCostTotal[] | null;
  error: boolean;
  stale: boolean;
  generatedAt: string | null;
  visibleHistoryCount: number;
  workspace?: string;
  workspaceLabel?: string;
  agent?: string;
  agentLabel?: string;
}

export interface SessionChartContext {
  sessionId: string | null;
  selected: string | null;
  records: Summary[];
  piSource: PiSource | undefined;
  piChart: { sourceId: string; items: Summary[] } | undefined;
  agentUsage: AgentSessionUsageSummary | null;
  cwd?: string | null;
  editing: boolean;
}

export const chartEnv: {
  getHomeCostState: () => HomeCostChartState;
  onSyncHomeModelFilter: () => void;
  onRenderHomeOverview: () => void;
  getSessionContext: () => SessionChartContext;
  onSelectRequest: (id: string, updateChart?: boolean) => void;
  onJumpToChartPoint: (item: Summary) => void;
} = {
  getHomeCostState: () => ({
    totals: null,
    error: false,
    stale: false,
    generatedAt: null,
    visibleHistoryCount: 0,
  }),
  onSyncHomeModelFilter: () => {},
  onRenderHomeOverview: () => {},
  getSessionContext: () => ({
    sessionId: null,
    selected: null,
    records: [],
    piSource: undefined,
    piChart: undefined,
    agentUsage: null,
    editing: false,
  }),
  onSelectRequest: () => {},
  onJumpToChartPoint: () => {},
};

const chartBox = { width: 640, height: 280, top: 28, right: 14, bottom: 44, left: 46 };
// 旧服务的列表没有 usage。用量跟随当前摘要对象，只保留图表需要的数字；
// 摘要移出列表后，补载结果也可以被回收。
const legacyUsage = new WeakMap<Summary, CacheStats>();
const usageBatchSize = 8;
let usageLoad: { controller: AbortController | undefined } | undefined;

export function summaryCacheStats(item: Summary): CacheStats {
  return legacyUsage.get(item) ?? cacheStats(item.usage);
}

export function migrateLegacyUsage(previousRecords: Summary[], next: Summary[]): void {
  usageLoad?.controller?.abort();
  usageLoad = undefined;
  let previousById: Map<string, Summary> | undefined;
  for (const item of next) {
    if (Object.hasOwn(item, 'usage')) continue;
    previousById ??= new Map(previousRecords.map((record) => [record.id, record]));
    const previous = previousById.get(item.id);
    const stats = previous && legacyUsage.get(previous);
    if (stats && JSON.stringify(previous) === JSON.stringify(item)) legacyUsage.set(item, stats);
  }
}

export async function fillUsage(items: Summary[]): Promise<void> {
  if (usageLoad) return;
  const missing = items.filter((item) => !Object.hasOwn(item, 'usage') && !legacyUsage.has(item));
  if (!missing.length) return;
  const load = { controller: newAbortController() };
  usageLoad = load;
  const signal = load.controller?.signal;
  for (let offset = 0; offset < missing.length && usageLoad === load; offset += usageBatchSize) {
    await Promise.all(
      missing.slice(offset, offset + usageBatchSize).map(async (item) => {
        let usage: unknown;
        try {
          usage = (await api<Detail>(`/api/requests/${item.id}`, signal ? { signal } : undefined))
            .response.usage;
        } catch {
          // Keep unavailable usage unknown until the summary changes.
        }
        if (usageLoad === load) legacyUsage.set(item, cacheStats(usage));
      }),
    );
  }
  if (usageLoad !== load) return;
  usageLoad = undefined;
  renderChart();
}

let modelChartMetric: 'tokens' | 'amount' | 'count' = 'tokens';
let modelChartSplit: 'provider' | 'modelAt' | 'model' = 'provider';
// 首页默认只看最近 30 天：全量数据点太密，读不出近期趋势；需要时再手动切「所有」。
let modelChartDays: 1 | 7 | 30 | undefined = 30;
let selectedChartModel: string | undefined;
let selectedChartDrillModel: string | undefined;
let modelChartOtherExpanded = false;
let activeModelChartPanel: HTMLElement | null = null;
let activeModelChartLegend: HTMLElement | null = null;
let activeModelChartScroller: HTMLElement | null = null;
let modelChartLegendScrollTop = 0;
let modelChartScrollLeft = 0;
let homeOverviewRenderedSignature: string | null = null;
let homeOverviewRenderedTotals: HomeCostTotal[] | null | undefined;

export function activeChartModelFilter(): {
  model: string;
  provider: string;
  label: string;
} | null {
  if (modelChartSplit === 'provider') {
    if (!selectedChartModel || !selectedChartDrillModel) return null;
    return {
      model: selectedChartDrillModel,
      provider: selectedChartModel,
      label: `${displayModel(selectedChartDrillModel)} · ${displayProvider(providerDisplayName(selectedChartModel))}`,
    };
  }
  if (modelChartSplit === 'modelAt') {
    if (!selectedChartModel) return null;
    const sep = selectedChartModel.indexOf('\0');
    if (sep < 0) {
      const model = canonicalModelName(selectedChartModel);
      return { model, provider: '', label: displayModel(model) };
    }
    const provider = selectedChartModel.slice(0, sep);
    const model = canonicalModelName(selectedChartModel.slice(sep + 1));
    return {
      model,
      provider,
      label: `${displayModel(model)} · ${displayProvider(providerDisplayName(provider))}`,
    };
  }
  if (!selectedChartModel) return null;
  const model = canonicalModelName(selectedChartModel);
  return { model, provider: '', label: displayModel(model) };
}

export function clearChartModelFilter(): void {
  if (modelChartSplit === 'provider' && selectedChartDrillModel) {
    selectedChartDrillModel = undefined;
  } else {
    selectedChartModel = undefined;
    selectedChartDrillModel = undefined;
  }
  if (activeModelChartPanel) modelUsageChart(activeModelChartPanel);
}

export function captureModelChartScroll(): void {
  if (activeModelChartLegend) modelChartLegendScrollTop = activeModelChartLegend.scrollTop;
  if (activeModelChartScroller) modelChartScrollLeft = activeModelChartScroller.scrollLeft;
}

export function restoreModelChartScroll(): void {
  if (activeModelChartLegend) activeModelChartLegend.scrollTop = modelChartLegendScrollTop;
  if (activeModelChartScroller) activeModelChartScroller.scrollLeft = modelChartScrollLeft;
}

function focusChartButton(panel: HTMLElement, match: (button: HTMLButtonElement) => boolean) {
  Array.from(panel.querySelectorAll<HTMLButtonElement>('button')).find(match)?.focus();
}

export function modelUsageChart(panel = node('section', undefined, 'model-chart')): HTMLElement {
  const { totals: homeCostTotals, error: homeCostError } = chartEnv.getHomeCostState();
  captureModelChartScroll();
  activeModelChartPanel = panel;
  activeModelChartLegend = null;
  activeModelChartScroller = null;
  panel.replaceChildren();
  const header = node('div', undefined, 'model-chart-header');
  const leftControls = node('div', undefined, 'model-chart-left');
  leftControls.append(node('h3', t('用量分布', 'Usage Breakdown')));
  const switcher = node('div', undefined, 'model-chart-switch');
  switcher.setAttribute('role', 'group');
  switcher.setAttribute('aria-label', t('统计指标', 'Metric'));
  for (const [metric, label] of [
    ['tokens', t('Token', 'Tokens')],
    ['amount', t('费用', 'Cost')],
    ['count', t('请求数', 'Requests')],
  ] as const) {
    const button = node('button', label);
    button.type = 'button';
    button.setAttribute('aria-pressed', String(modelChartMetric === metric));
    button.addEventListener('click', () => {
      modelChartMetric = metric;
      modelUsageChart(panel);
      focusChartButton(panel, (candidate) => candidate.textContent === label);
    });
    switcher.append(button);
  }
  leftControls.append(switcher);

  const controls = node('div', undefined, 'model-chart-controls');
  const splitGroup = node('div', undefined, 'model-chart-split');
  splitGroup.append(node('span', t('拆分维度', 'Group By'), 'model-chart-split-label'));
  const splitSwitch = node('div', undefined, 'model-chart-switch');
  splitSwitch.setAttribute('role', 'group');
  splitSwitch.setAttribute('aria-label', t('拆分维度', 'Group By'));
  for (const [split, label] of [
    ['provider', t('供应商', 'Provider')],
    ['modelAt', t('模型 · 供应商', 'Model · Provider')],
    ['model', t('模型', 'Model')],
  ] as const) {
    const button = node('button', label);
    button.type = 'button';
    button.setAttribute('aria-pressed', String(modelChartSplit === split));
    button.addEventListener('click', () => {
      if (modelChartSplit !== split) {
        modelChartSplit = split;
        selectedChartModel = undefined;
        selectedChartDrillModel = undefined;
        modelChartOtherExpanded = false;
        modelChartLegendScrollTop = 0;
      }
      modelUsageChart(panel);
      focusChartButton(panel, (candidate) => candidate.textContent === label);
      chartEnv.onSyncHomeModelFilter();
    });
    splitSwitch.append(button);
  }
  splitGroup.append(splitSwitch);

  const ranges = node('div', undefined, 'model-chart-switch');
  ranges.setAttribute('role', 'group');
  ranges.setAttribute('aria-label', t('时间范围（UTC）', 'Time Range (UTC)'));
  for (const [days, label] of [
    [1, t('1天', '1d')],
    [7, t('7天', '7d')],
    [30, t('30天', '30d')],
    [undefined, t('所有', 'All')],
  ] as const) {
    const button = node('button', label);
    button.type = 'button';
    button.setAttribute('aria-pressed', String(modelChartDays === days));
    button.addEventListener('click', () => {
      modelChartDays = days;
      modelUsageChart(panel);
      focusChartButton(panel, (candidate) => candidate.textContent === label);
    });
    ranges.append(button);
  }
  controls.append(splitGroup, ranges);
  header.append(leftControls, controls);
  panel.append(header);

  type NormalizedRow = ModelUsage & { provider: string };
  const rawGroups = new Map<string, NormalizedRow>();
  for (const item of homeCostTotals ?? []) {
    for (const row of item.modelUsage ?? []) {
      const hasExplicitProvider = typeof row.provider === 'string' && row.provider.trim() !== '';
      const provider = inferRowProvider(row);
      const rawModel = row.model.trim();
      const slash = !hasExplicitProvider ? rawModel.indexOf('/') : -1;
      const model =
        slash > 0 && rawModel.slice(0, slash).trim() === provider
          ? rawModel.slice(slash + 1).trim() || rawModel
          : canonicalModelName(row.model);
      const key = JSON.stringify([row.day, provider, model]);
      const value = rawGroups.get(key) ?? {
        ...row,
        provider,
        model,
        tokens: 0,
        tokenCount: 0,
        amount: 0,
        costCount: 0,
        count: 0,
      };
      value.tokens += row.tokens;
      value.tokenCount += row.tokenCount;
      value.amount += row.amount;
      value.costCount += row.costCount;
      value.count += row.count;
      rawGroups.set(key, value);
    }
  }

  const today = new Date().toISOString().slice(0, 10);
  const start =
    modelChartDays === undefined
      ? undefined
      : new Date(Date.parse(`${today}T00:00:00Z`) - (modelChartDays - 1) * 86_400_000)
          .toISOString()
          .slice(0, 10);
  const periodRaw = [...rawGroups.values()].filter(
    (row) => start === undefined || (row.day >= start && row.day <= today),
  );
  // Hide zero-token groups in token/cost views while retaining unknown usage and count view.
  const visibleRaw = periodRaw.filter(
    (row) =>
      row.tokens > 0 ||
      row.tokenCount < row.count ||
      (modelChartMetric === 'amount' && row.amount > 0) ||
      (modelChartMetric === 'count' && row.count > 0),
  );

  if (!visibleRaw.length) {
    panel.append(
      node(
        'p',
        homeCostError
          ? t('用量读取失败。', 'Failed to load usage data.')
          : homeCostTotals === null
            ? t('正在加载用量分布…', 'Loading usage breakdown…')
            : t('暂无可按日期统计的用量记录。', 'No daily usage records available.'),
        'muted',
      ),
    );
    if (selectedChartModel) {
      const reset = node('button', t('显示全部', 'Show All'), 'model-chart-reset');
      reset.type = 'button';
      reset.addEventListener('click', () => {
        selectedChartModel = undefined;
        selectedChartDrillModel = undefined;
        modelChartOtherExpanded = false;
        modelChartLegendScrollTop = 0;
        modelUsageChart(panel);
        chartEnv.onSyncHomeModelFilter();
      });
      panel.append(reset);
    }
    return panel;
  }

  // Provider drilldown: clicking a provider in "provider" split inspects that provider's models.
  const drillingProvider = modelChartSplit === 'provider' ? selectedChartModel : undefined;
  const scopedPeriodRaw = drillingProvider
    ? periodRaw.filter((row) => row.provider === drillingProvider)
    : periodRaw;
  const scopedVisibleRaw = drillingProvider
    ? visibleRaw.filter((row) => row.provider === drillingProvider)
    : visibleRaw;
  const effectiveSplit: 'provider' | 'modelAt' | 'model' = drillingProvider
    ? 'model'
    : modelChartSplit;
  const activeFilter = drillingProvider ? selectedChartDrillModel : selectedChartModel;

  type SeriesBucket = {
    id: string;
    label: string;
    at?: string;
    tokens: number;
    tokenCount: number;
    amount: number;
    costCount: number;
    count: number;
    models: Set<string>;
  };
  const seriesKey = (row: NormalizedRow) =>
    effectiveSplit === 'provider'
      ? row.provider
      : effectiveSplit === 'modelAt'
        ? `${row.provider}\0${row.model}`
        : row.model;
  const seriesDisplay = (row: NormalizedRow): { label: string; at?: string } =>
    effectiveSplit === 'provider'
      ? { label: displayProvider(providerDisplayName(row.provider)) }
      : effectiveSplit === 'modelAt'
        ? {
            label: displayModel(row.model),
            at: ` · ${displayProvider(providerDisplayName(row.provider))}`,
          }
        : { label: displayModel(row.model) };

  const metricOf = (bucket: { tokens: number; amount: number; count: number }) =>
    bucket[modelChartMetric];
  const coveredOf = (bucket: { tokenCount: number; costCount: number; count: number }) =>
    modelChartMetric === 'tokens'
      ? bucket.tokenCount
      : modelChartMetric === 'amount'
        ? bucket.costCount
        : bucket.count;

  const byDaySeries = new Map<string, SeriesBucket>();
  const seriesTotals = new Map<string, SeriesBucket>();
  const coverageBySeries = new Map<string, { covered: number; count: number }>();

  for (const row of scopedPeriodRaw) {
    const id = seriesKey(row);
    const cov = coverageBySeries.get(id) ?? { covered: 0, count: 0 };
    cov.covered += coveredOf(row);
    cov.count += row.count;
    coverageBySeries.set(id, cov);
  }

  for (const row of scopedVisibleRaw) {
    const id = seriesKey(row);
    const { label, at } = seriesDisplay(row);
    const dayKey = JSON.stringify([row.day, id]);
    const dayBucket = byDaySeries.get(dayKey) ?? {
      id,
      label,
      ...(at ? { at } : {}),
      tokens: 0,
      tokenCount: 0,
      amount: 0,
      costCount: 0,
      count: 0,
      models: new Set<string>(),
    };
    dayBucket.tokens += row.tokens;
    dayBucket.tokenCount += row.tokenCount;
    dayBucket.amount += row.amount;
    dayBucket.costCount += row.costCount;
    dayBucket.count += row.count;
    dayBucket.models.add(row.model);
    byDaySeries.set(dayKey, dayBucket);

    const totalBucket = seriesTotals.get(id) ?? {
      id,
      label,
      ...(at ? { at } : {}),
      tokens: 0,
      tokenCount: 0,
      amount: 0,
      costCount: 0,
      count: 0,
      models: new Set<string>(),
    };
    totalBucket.tokens += row.tokens;
    totalBucket.tokenCount += row.tokenCount;
    totalBucket.amount += row.amount;
    totalBucket.costCount += row.costCount;
    totalBucket.count += row.count;
    totalBucket.models.add(row.model);
    seriesTotals.set(id, totalBucket);
  }

  const rankedAll = [...seriesTotals.values()].sort(
    (a, b) =>
      metricOf(b) - metricOf(a) ||
      b.tokens - a.tokens ||
      b.count - a.count ||
      a.label.localeCompare(b.label),
  );
  const topSeries = rankedAll.slice(0, CHART_TOP_LIMIT);
  const restSeries = rankedAll.slice(CHART_TOP_LIMIT);
  const topIds = new Set(topSeries.map((entry) => entry.id));
  const colorMap = assignSeriesColors(topSeries.map((entry) => entry.id));
  const seriesColor = (id: string) =>
    id === '__other__' ? CHART_OTHER_COLOR : (colorMap.get(id) ?? CHART_OTHER_COLOR);

  const days = [...new Set(visibleRaw.map((row) => row.day))].sort();
  const plottedRows = activeFilter
    ? scopedVisibleRaw.filter((row) => seriesKey(row) === activeFilter)
    : scopedVisibleRaw;

  const dayTotals = days.map((day) =>
    plottedRows.filter((row) => row.day === day).reduce((sum, row) => sum + metricOf(row), 0),
  );
  const max = Math.max(...dayTotals, 0);
  const axisTop = max > 0 ? chartAxisTop(max) : 0;

  const formatMetric = (value: number) =>
    modelChartMetric === 'tokens'
      ? formatTokens(value)
      : modelChartMetric === 'amount'
        ? value > 0 && value < 0.0001
          ? '<$0.0001'
          : `$${value.toFixed(4)}`
        : t(
            `${value.toLocaleString('en-US')} 次`,
            value === 1 ? '1 req' : `${value.toLocaleString('en-US')} reqs`,
          );
  // 小费用刻度按步长选择小数位，避免所有刻度都四舍五入成 $0.00。
  const amountStep = axisTop / 4;
  let amountAxisDigits = 2;
  while (amountAxisDigits < 8 && amountStep > 0 && amountStep < 10 ** -amountAxisDigits) {
    amountAxisDigits += 1;
  }
  const formatAxis = (value: number) =>
    modelChartMetric === 'tokens'
      ? formatAxisTokens(value, axisTop)
      : modelChartMetric === 'amount'
        ? value === 0
          ? '$0'
          : value >= 10
            ? `$${value.toFixed(0)}`
            : `$${value.toFixed(amountAxisDigits)}`
        : formatAxisTokens(value, axisTop);
  const formatCompactCost = (amount: number) =>
    amount > 0 && amount < 0.0001 ? '<$0.0001' : `$${amount.toFixed(4)}`;

  const panelWidth = el('home-overview').clientWidth - 32;
  const plotWidth =
    typeof window !== 'undefined' && window.innerWidth > 900 ? panelWidth - 332 : panelWidth;
  // 每天至少 24px：30 天在 1280px 及以上的桌面宽度下可以完整放下，天数更多时才横向滚动。
  const width = Math.max(600, days.length * 24 + 64, plotWidth);
  const slot = (width - 64) / days.length;
  const barWidth = Math.max(4, Math.min(30, slot * 0.68));
  const chart = svg('svg');
  chart.setAttribute('viewBox', `0 0 ${width} 240`);
  chart.setAttribute('role', 'group');
  const splitAria =
    effectiveSplit === 'provider'
      ? t('供应商', 'provider')
      : effectiveSplit === 'modelAt'
        ? t('模型 · 供应商', 'model · provider')
        : t('模型', 'model');
  const metricAria =
    modelChartMetric === 'tokens'
      ? t(' token', 'tokens')
      : modelChartMetric === 'amount'
        ? t('估算费用', 'estimated cost')
        : t('请求数', 'requests');
  chart.setAttribute(
    'aria-label',
    t(`按 UTC 日期与${splitAria}统计${metricAria}`, `${metricAria} by UTC date and ${splitAria}`),
  );
  chart.style.width = `${width}px`;

  for (let i = 0; i <= 4; i++) {
    const y = 190 - i * 40;
    const line = svg('line');
    line.setAttribute('x1', '56');
    line.setAttribute('x2', String(width - 8));
    line.setAttribute('y1', String(y));
    line.setAttribute('y2', String(y));
    line.setAttribute('class', 'chart-grid');
    chart.append(line);
    const label = svg('text');
    label.setAttribute('x', '50');
    label.setAttribute('y', String(y + 4));
    label.setAttribute('text-anchor', 'end');
    label.setAttribute('class', 'chart-axis-label');
    label.textContent = formatAxis((axisTop * i) / 4);
    chart.append(label);
  }

  const hotColumn = svg('rect');
  hotColumn.setAttribute('class', 'model-chart-hot');
  hotColumn.setAttribute('y', '26');
  hotColumn.setAttribute('height', '164');
  hotColumn.setAttribute('width', String(slot));
  hotColumn.setAttribute('rx', '4');
  hotColumn.style.display = 'none';
  chart.append(hotColumn);

  const tooltip = node('div', undefined, 'model-chart-tooltip');
  tooltip.hidden = true;
  tooltip.setAttribute('role', 'tooltip');
  let tooltipTimer: ReturnType<typeof setTimeout> | undefined;
  tooltip.addEventListener('mouseenter', () => clearTimeout(tooltipTimer));
  tooltip.addEventListener('mouseleave', () => {
    tooltip.hidden = true;
    hotColumn.style.display = 'none';
  });
  panel.append(tooltip);

  const barSegments: Array<{ element: SVGElement; seriesId: string }> = [];
  const emphasize = (seriesId: string | null) => {
    for (const seg of barSegments) {
      seg.element.style.opacity = seriesId !== null && seg.seriesId !== seriesId ? '0.22' : '';
    }
  };

  const stackOrder = activeFilter
    ? topIds.has(activeFilter)
      ? [activeFilter]
      : [activeFilter]
    : [...topSeries.map((entry) => entry.id), ...(restSeries.length ? ['__other__'] : [])];

  const tickEvery = Math.max(
    1,
    Math.ceil(days.length / Math.max(2, Math.floor((width - 64) / 56))),
  );

  days.forEach((day, index) => {
    let y = 190;
    const drawSegment = (
      id: string,
      titleName: string,
      value: number,
      covered: number,
      count: number,
    ) => {
      if (!(value > 0) || !(axisTop > 0)) return;
      const height = Math.max(1, (value / axisTop) * 160);
      y -= height;
      const bar = svg('rect');
      bar.setAttribute('class', 'model-chart-bar');
      bar.setAttribute('x', String(56 + slot * (index + 0.5) - barWidth / 2));
      bar.setAttribute('y', String(y));
      bar.setAttribute('width', String(barWidth));
      bar.setAttribute('height', String(height));
      bar.setAttribute('rx', '2');
      bar.setAttribute('fill', seriesColor(id));
      const title = svg('title');
      title.textContent = t(
        `${day} UTC · ${titleName} · ${formatMetric(value)} · ${covered}/${count} 条有数据`,
        `${day} UTC · ${titleName} · ${formatMetric(value)} · ${covered}/${count} with data`,
      );
      bar.append(title);
      chart.append(bar);
      barSegments.push({ element: bar, seriesId: id });
    };

    for (const id of stackOrder) {
      if (id === '__other__') {
        let otherValue = 0,
          otherCovered = 0,
          otherCount = 0;
        for (const entry of restSeries) {
          const cell = byDaySeries.get(JSON.stringify([day, entry.id]));
          if (!cell) continue;
          otherValue += metricOf(cell);
          otherCovered += coveredOf(cell);
          otherCount += cell.count;
        }
        drawSegment(
          '__other__',
          t(`其他 (${restSeries.length})`, `Other (${restSeries.length})`),
          otherValue,
          otherCovered,
          otherCount,
        );
      } else {
        const cell = byDaySeries.get(JSON.stringify([day, id]));
        if (!cell) continue;
        drawSegment(
          id,
          `${cell.label}${cell.at ?? ''}`,
          metricOf(cell),
          coveredOf(cell),
          cell.count,
        );
      }
    }

    const hit = svg('rect');
    hit.setAttribute('class', 'model-chart-hit');
    hit.setAttribute('x', String(56 + slot * index));
    hit.setAttribute('y', '26');
    hit.setAttribute('width', String(slot));
    hit.setAttribute('height', '164');
    hit.setAttribute('tabindex', '0');
    hit.setAttribute('role', 'button');
    hit.setAttribute('aria-label', t(`${day} UTC 用量明细`, `${day} UTC usage details`));
    const show = () => {
      clearTimeout(tooltipTimer);
      hotColumn.setAttribute('x', String(56 + slot * index));
      hotColumn.style.display = '';
      const dailyEntries: Array<{
        id: string;
        label: string;
        at?: string;
        value: number;
        valid: number;
      }> = [];
      let otherVal = 0,
        otherValid = 0;
      for (const entry of rankedAll) {
        if (activeFilter && entry.id !== activeFilter) continue;
        const cell = byDaySeries.get(JSON.stringify([day, entry.id]));
        if (!cell) continue;
        if (!activeFilter && !topIds.has(entry.id)) {
          otherVal += metricOf(cell);
          otherValid += coveredOf(cell);
        } else {
          dailyEntries.push({
            id: entry.id,
            label: cell.label,
            ...(cell.at ? { at: cell.at } : {}),
            value: metricOf(cell),
            valid: coveredOf(cell),
          });
        }
      }
      if (!activeFilter && restSeries.length && (otherVal > 0 || otherValid > 0)) {
        dailyEntries.push({
          id: '__other__',
          label: t(`其他 (${restSeries.length})`, `Other (${restSeries.length})`),
          value: otherVal,
          valid: otherValid,
        });
      }
      dailyEntries.sort((a, b) => b.value - a.value || a.label.localeCompare(b.label));

      const coverageRows = scopedPeriodRaw.filter(
        (row) => row.day === day && (!activeFilter || seriesKey(row) === activeFilter),
      );
      const count = coverageRows.reduce((sum, row) => sum + row.count, 0);
      const covered = coverageRows.reduce((sum, row) => sum + coveredOf(row), 0);
      const total = dailyEntries.reduce((sum, entry) => sum + entry.value, 0);

      const heading = node('div', undefined, 'model-tooltip-heading');
      heading.append(
        node('strong', `${day} UTC`),
        node('strong', covered ? formatMetric(total) : t('未知', 'Unknown')),
      );
      tooltip.replaceChildren(
        heading,
        node(
          'p',
          t(
            `${count.toLocaleString('en-US')} 条记录 · ${covered.toLocaleString('en-US')}/${count.toLocaleString('en-US')} 条有数据`,
            `${count.toLocaleString('en-US')} ${count === 1 ? 'record' : 'records'} · ${covered.toLocaleString('en-US')}/${count.toLocaleString('en-US')} with data`,
          ),
          'model-tooltip-count',
        ),
      );
      if (!dailyEntries.length) {
        tooltip.append(
          node(
            'p',
            t('当日没有匹配记录。', 'No matching records for this day.'),
            'model-tooltip-count',
          ),
        );
      }
      for (const entry of dailyEntries) {
        const item = node('div', undefined, 'model-tooltip-row');
        const swatch = node('span', undefined, 'model-chart-swatch');
        swatch.style.backgroundColor = seriesColor(entry.id);
        const name = node('span', `${entry.label}${entry.at ?? ''}`, 'model-tooltip-name');
        item.append(
          swatch,
          name,
          node('strong', entry.valid ? formatMetric(entry.value) : t('未知', 'Unknown')),
        );
        tooltip.append(item);
      }
      tooltip.hidden = false;
      const anchor = hit.getBoundingClientRect();
      const box = tooltip.getBoundingClientRect();
      tooltip.style.left = `${Math.max(8, Math.min(anchor.right + 10, window.innerWidth - box.width - 8))}px`;
      tooltip.style.top = `${Math.max(8, Math.min(anchor.top, window.innerHeight - box.height - 8))}px`;
    };
    hit.addEventListener('mouseenter', show);
    hit.addEventListener('focus', show);
    hit.addEventListener('mouseleave', () => {
      tooltipTimer = setTimeout(() => {
        tooltip.hidden = true;
        hotColumn.style.display = 'none';
      }, 200);
    });
    hit.addEventListener('blur', () => {
      tooltip.hidden = true;
      hotColumn.style.display = 'none';
    });
    chart.append(hit);

    const lastIndex = days.length - 1;
    // 末尾日期总是显示；离它不足一个刻度间隔的常规刻度让位，避免两个标签挤在一起。
    if (index === lastIndex || (index % tickEvery === 0 && lastIndex - index >= tickEvery)) {
      const label = svg('text');
      label.setAttribute('x', String(56 + slot * (index + 0.5)));
      label.setAttribute('y', '210');
      label.setAttribute('text-anchor', 'middle');
      label.setAttribute('class', 'chart-axis-label');
      label.textContent = day.slice(5);
      chart.append(label);
    }
  });

  const scroller = node('div', undefined, 'model-chart-scroll');
  scroller.append(chart);

  const legend = node('div', undefined, 'model-chart-legend');
  const legendHeading = node('div', undefined, 'model-chart-legend-heading');
  const headingTitle = drillingProvider
    ? t(
        `${displayProvider(providerDisplayName(drillingProvider))} · 模型分布`,
        `${displayProvider(providerDisplayName(drillingProvider))} · Models`,
      )
    : effectiveSplit === 'provider'
      ? t('供应商排行', 'Top Providers')
      : effectiveSplit === 'modelAt'
        ? t('模型 · 供应商排行', 'Top Models · Providers')
        : t('模型排行', 'Top Models');
  legendHeading.append(node('h4', headingTitle));
  if (selectedChartModel || selectedChartDrillModel) {
    const resetLabel =
      drillingProvider && selectedChartDrillModel
        ? t('显示全部模型', 'Show All Models')
        : drillingProvider
          ? t('← 全部供应商', '← All Providers')
          : effectiveSplit === 'model'
            ? t('显示全部模型', 'Show All Models')
            : t('显示全部', 'Show All');
    const reset = node('button', resetLabel, 'model-chart-reset');
    reset.type = 'button';
    reset.addEventListener('click', () => {
      if (drillingProvider && selectedChartDrillModel) {
        selectedChartDrillModel = undefined;
      } else {
        if (drillingProvider) modelChartOtherExpanded = false;
        selectedChartModel = undefined;
        selectedChartDrillModel = undefined;
      }
      modelChartLegendScrollTop = 0;
      modelUsageChart(panel);
      focusChartButton(panel, (candidate) => candidate.dataset.chartModel !== undefined);
      chartEnv.onSyncHomeModelFilter();
    });
    legendHeading.append(reset);
  }
  legend.append(legendHeading);

  const grandTotal = rankedAll.reduce((sum, entry) => sum + metricOf(entry), 0);
  const leaderValue = Math.max(1, rankedAll[0] ? metricOf(rankedAll[0]) : 0);

  const renderLegendRow = (
    entry: SeriesBucket,
    color: string,
    covered: number,
    totalCount: number,
    interactive: boolean,
    options?: {
      container?: HTMLElement;
      emphasizeId?: string;
      toggleOther?: boolean;
    },
  ) => {
    const value = metricOf(entry);
    const toggleOther = options?.toggleOther === true;
    const item = node(
      'button',
      undefined,
      `model-chart-legend-item${toggleOther ? ' is-other-toggle' : interactive ? '' : ' is-plain'}`,
    );
    item.type = 'button';
    item.dataset.chartModel = entry.id;
    if (toggleOther) {
      item.setAttribute('aria-expanded', String(modelChartOtherExpanded));
      item.addEventListener('click', () => {
        modelChartOtherExpanded = !modelChartOtherExpanded;
        modelUsageChart(panel);
        focusChartButton(panel, (candidate) => candidate.dataset.chartModel === '__other__');
      });
    } else if (interactive) {
      const pressed = activeFilter === entry.id;
      item.setAttribute('aria-pressed', String(pressed));
      item.addEventListener('click', () => {
        if (drillingProvider) {
          selectedChartDrillModel = selectedChartDrillModel === entry.id ? undefined : entry.id;
        } else {
          selectedChartModel = selectedChartModel === entry.id ? undefined : entry.id;
          selectedChartDrillModel = undefined;
          if (modelChartSplit === 'provider') {
            modelChartOtherExpanded = false;
            modelChartLegendScrollTop = 0;
          }
        }
        modelUsageChart(panel);
        focusChartButton(
          panel,
          (candidate) =>
            candidate.dataset.chartModel === entry.id ||
            // 供应商图例点击后进入模型下钻，原供应商行被模型行替换，退回聚焦首个图例项。
            (effectiveSplit === 'provider' && candidate.dataset.chartModel !== undefined),
        );
        chartEnv.onSyncHomeModelFilter();
      });
    } else {
      item.setAttribute('aria-pressed', 'false');
      item.disabled = true;
    }
    const hoverId = options?.emphasizeId ?? entry.id;
    item.addEventListener('mouseenter', () => emphasize(hoverId));
    item.addEventListener('focus', () => emphasize(hoverId));
    item.addEventListener('mouseleave', () => emphasize(null));
    item.addEventListener('blur', () => emphasize(null));

    const labelRow = node('div', undefined, 'model-chart-legend-label');
    const swatch = node('span', undefined, 'model-chart-swatch');
    swatch.style.backgroundColor = color;
    const nameWrap = node('span', undefined, 'model-chart-model');
    nameWrap.title = `${entry.label}${entry.at ?? ''}`;
    nameWrap.append(node('span', entry.label, 'model-chart-name-main'));
    if (entry.at) nameWrap.append(node('span', entry.at, 'model-chart-at'));
    if (toggleOther) {
      nameWrap.append(node('span', modelChartOtherExpanded ? '▾' : '▸', 'model-chart-other-caret'));
    }
    const valueLabel = node(
      'strong',
      covered ? formatMetric(value) : t('未知', 'Unknown'),
      'model-chart-model-value',
    );
    labelRow.append(swatch, nameWrap, valueLabel);

    const track = node('div', undefined, 'model-chart-track');
    const fill = node('span', undefined, 'model-chart-track-fill');
    fill.style.backgroundColor = color;
    fill.style.width = `${value > 0 ? Math.max(1.5, (value / leaderValue) * 100) : 0}%`;
    track.append(fill);

    const sharePct =
      covered && grandTotal > 0
        ? `${((value / grandTotal) * 100).toFixed(1)}%`
        : t('占比未知', 'Share unknown');
    const metaParts: string[] = [];
    if (effectiveSplit === 'provider' && entry.models.size > 0) {
      metaParts.push(
        t(
          `${entry.models.size} 个模型`,
          `${entry.models.size} ${entry.models.size === 1 ? 'model' : 'models'}`,
        ),
      );
    }
    if (modelChartMetric !== 'count') {
      metaParts.push(
        t(
          `${totalCount.toLocaleString('en-US')} 次请求`,
          `${totalCount.toLocaleString('en-US')} ${totalCount === 1 ? 'req' : 'reqs'}`,
        ),
      );
    }
    if (modelChartMetric !== 'tokens' && entry.tokenCount > 0) {
      metaParts.push(
        t(`${formatTokens(entry.tokens)} token`, `${formatTokens(entry.tokens)} tokens`),
      );
    }
    if (modelChartMetric !== 'amount' && entry.costCount > 0) {
      metaParts.push(formatCompactCost(entry.amount));
    }
    metaParts.push(sharePct);
    if (covered < totalCount) {
      metaParts.push(t(`${covered}/${totalCount} 条有数据`, `${covered}/${totalCount} with data`));
    }
    const details = node('small', metaParts.join(' · '), 'model-chart-model-detail');
    item.append(labelRow, track, details);
    (options?.container ?? legend).append(item);
  };

  for (const entry of topSeries) {
    if (activeFilter && entry.id !== activeFilter) continue;
    const cov = coverageBySeries.get(entry.id) ?? {
      covered: coveredOf(entry),
      count: entry.count,
    };
    renderLegendRow(entry, seriesColor(entry.id), cov.covered, cov.count, true);
  }
  if (!activeFilter && restSeries.length) {
    const restCombined: SeriesBucket = {
      id: '__other__',
      label: t(`其他 (${restSeries.length})`, `Other (${restSeries.length})`),
      tokens: 0,
      tokenCount: 0,
      amount: 0,
      costCount: 0,
      count: 0,
      models: new Set<string>(),
    };
    let restCovered = 0,
      restTotalCount = 0;
    for (const entry of restSeries) {
      restCombined.tokens += entry.tokens;
      restCombined.tokenCount += entry.tokenCount;
      restCombined.amount += entry.amount;
      restCombined.costCount += entry.costCount;
      restCombined.count += entry.count;
      for (const m of entry.models) restCombined.models.add(m);
      const cov = coverageBySeries.get(entry.id);
      restCovered += cov?.covered ?? coveredOf(entry);
      restTotalCount += cov?.count ?? entry.count;
    }
    renderLegendRow(restCombined, CHART_OTHER_COLOR, restCovered, restTotalCount, true, {
      toggleOther: true,
    });
    if (modelChartOtherExpanded) {
      const otherList = node('div', undefined, 'model-chart-other-list');
      for (const entry of restSeries) {
        const cov = coverageBySeries.get(entry.id) ?? {
          covered: coveredOf(entry),
          count: entry.count,
        };
        renderLegendRow(entry, CHART_OTHER_COLOR, cov.covered, cov.count, true, {
          container: otherList,
          emphasizeId: '__other__',
        });
      }
      legend.append(otherList);
    }
  } else if (activeFilter && !topIds.has(activeFilter)) {
    const chosen = restSeries.find((entry) => entry.id === activeFilter);
    if (chosen) {
      const cov = coverageBySeries.get(chosen.id) ?? {
        covered: coveredOf(chosen),
        count: chosen.count,
      };
      renderLegendRow(chosen, seriesColor(chosen.id), cov.covered, cov.count, true);
    }
  }

  const layout = node('div', undefined, 'model-chart-layout');
  layout.append(scroller, legend);
  scroller.addEventListener('scroll', () => {
    modelChartScrollLeft = scroller.scrollLeft;
  });
  legend.addEventListener('scroll', () => {
    modelChartLegendScrollTop = legend.scrollTop;
  });
  activeModelChartScroller = scroller;
  activeModelChartLegend = legend;
  const chartHint =
    effectiveSplit === 'provider'
      ? t(
          '点击供应商可下钻模型，点击模型可筛选下方会话（按 UTC 日期统计）。',
          'Click a provider to inspect its models, or click a model to filter sessions below (UTC dates).',
        )
      : t(
          '点击模型可单独查看并筛选下方会话（按 UTC 日期统计）。',
          'Click a model to isolate it and filter sessions below (UTC dates).',
        );
  panel.append(layout, node('p', chartHint, 'muted overview-hint'));
  restoreModelChartScroll();
  return panel;
}

export function renderOverview(
  items: Summary[],
  stats: CacheStats[],
  home = false,
  costItems: Summary[] = items,
  capturedCount = items.length,
  legacyErrorNote = false,
): void {
  const section = el(home ? 'home-overview' : 'session-overview');
  const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
  if (home) {
    if (section.clientWidth <= 0) return;
    const {
      totals: homeCostTotals,
      error: homeCostError,
      stale: homeCostStale,
      generatedAt: homeOverviewGeneratedAt,
      visibleHistoryCount,
      workspace: homeWorkspace = '',
      workspaceLabel: homeWorkspaceLabel = '',
      agent: homeAgent = '',
      agentLabel: homeAgentLabel = '',
    } = chartEnv.getHomeCostState();
    const signature = JSON.stringify([
      locale(),
      homeOverviewGeneratedAt,
      homeCostStale,
      homeCostError,
      capturedCount,
      visibleHistoryCount > 0,
      legacyErrorNote,
      homeWorkspace,
      homeWorkspaceLabel,
      homeAgent,
      homeAgentLabel,
      homeCostTotals ? homeCostTotals.length : -1,
      section.clientWidth,
      typeof window !== 'undefined' && window.innerWidth > 900,
    ]);
    if (
      section.children.length > 0 &&
      homeOverviewRenderedSignature === signature &&
      homeOverviewRenderedTotals === homeCostTotals
    ) {
      return;
    }
    homeOverviewRenderedTotals = homeCostTotals;
    captureModelChartScroll();
    const head = node('div', undefined, 'overview-head');
    const resolvedWorkspaceLabel = homeWorkspaceLabel || homeWorkspace;
    const resolvedAgentLabel = homeAgentLabel || homeAgent;
    const headingText =
      homeWorkspace && homeAgent
        ? t(
            `筛选总览 · ${resolvedAgentLabel} · ${resolvedWorkspaceLabel}`,
            `Filtered Overview · ${resolvedAgentLabel} · ${resolvedWorkspaceLabel}`,
          )
        : homeWorkspace
          ? t(
              `工作目录总览 · ${resolvedWorkspaceLabel}`,
              `Workspace Overview · ${resolvedWorkspaceLabel}`,
            )
          : homeAgent
            ? t(`Agent 总览 · ${resolvedAgentLabel}`, `Agent Overview · ${resolvedAgentLabel}`)
            : t('所有会话总览', 'All Sessions Overview');
    const heading = node('h2', headingText);
    if (homeWorkspace) {
      heading.title =
        homeWorkspace === '__none__'
          ? homeWorkspaceLabel || t('无路径', 'No Workspace')
          : homeWorkspace;
    }
    head.append(heading);
    const statusParts: string[] = [];
    if (homeOverviewGeneratedAt) {
      statusParts.push(
        t(
          `快照时间：${new Date(homeOverviewGeneratedAt).toLocaleString(locale())}${homeCostStale ? ' · 待更新' : ''}`,
          `Snapshot: ${new Date(homeOverviewGeneratedAt).toLocaleString(locale())}${homeCostStale ? ' · Updating' : ''}`,
        ),
      );
    }
    if (homeCostStale && homeCostTotals !== null) {
      statusParts.push(
        homeCostError
          ? t(
              '显示上次汇总；更新失败，将继续重试。',
              'Showing cached summary; refresh failed and will retry.',
            )
          : t(
              '显示上次汇总，待更新，将在后台重算。',
              'Showing cached summary; recalculating in the background.',
            ),
      );
    }
    if (statusParts.length) {
      head.append(node('p', statusParts.join(' · '), 'muted overview-head-meta'));
    }
    section.replaceChildren(head);

    const totalsList = homeCostTotals ?? [];
    const totalsUnavailable = homeCostTotals === null;
    const unavailableLabel = homeCostError
      ? t('汇总读取失败', 'Failed to load summary')
      : t('正在加载汇总…', 'Loading summary…');
    const recordCount = sum(totalsList.map((item) => item.count));
    const cloneMetric = (
      valueKey: 'inputTokens' | 'outputTokens' | 'totalTokens' | 'cachedTokens',
      countKey: 'inputCount' | 'outputCount' | 'totalCount' | 'cachedCount',
    ) => {
      const count = sum(totalsList.map((item) => item[countKey] ?? 0));
      return {
        count,
        value: count
          ? formatTokens(sum(totalsList.map((item) => item[valueKey] ?? 0)))
          : t('未知', 'Unknown'),
      };
    };
    const cloneInput = cloneMetric('inputTokens', 'inputCount');
    const cloneOutput = cloneMetric('outputTokens', 'outputCount');
    const cloneTotal = cloneMetric('totalTokens', 'totalCount');
    const cloneCached = cloneMetric('cachedTokens', 'cachedCount');
    const pairedInput = sum(totalsList.map((item) => item.pairedInputTokens ?? 0));
    const cachedTokens = sum(totalsList.map((item) => item.cachedTokens ?? 0));
    const hitRate = pairedInput > 0 ? cachedTokens / pairedInput : null;
    const totalCost = sum(totalsList.map((item) => item.amount));
    const coveredCost = sum(totalsList.map((item) => item.covered));
    const providers = new Set<string>();
    for (const item of totalsList) {
      for (const row of item.modelUsage ?? []) {
        if (row.count > 0) providers.add(inferRowProvider(row));
      }
    }

    const strip = node('div', undefined, 'overview-strip');

    // Cell 1: Total tokens + input/output breakdown
    const tokenCell = node('div', undefined, 'overview-cell');
    const tokenSub = node('div', undefined, 'overview-sub');
    // 标签与数值分开成节点，由样式留出间距，文本内容保持「输入 token1,000」以兼容读屏与测试。
    const subItem = (label: string, value: string) => {
      const item = node('span');
      item.append(node('span', label), node('span', value, 'overview-sub-value'));
      return item;
    };
    tokenSub.append(
      subItem(
        t('输入 token', 'Input'),
        totalsUnavailable ? t('未知', 'Unknown') : cloneInput.value,
      ),
      node('span', ' · ', 'overview-sep'),
      subItem(
        t('输出 token', 'Output'),
        totalsUnavailable ? t('未知', 'Unknown') : cloneOutput.value,
      ),
    );
    tokenCell.append(
      node('span', t('总 token', 'Total Tokens'), 'overview-label'),
      node('strong', totalsUnavailable ? t('未知', 'Unknown') : cloneTotal.value, 'overview-value'),
      tokenSub,
      node(
        'small',
        totalsUnavailable
          ? unavailableLabel
          : t(
              `${cloneTotal.count}/${recordCount} 条记录有数据`,
              `${cloneTotal.count}/${recordCount} with data`,
            ),
        'overview-coverage',
      ),
    );
    strip.append(tokenCell);

    // Cell 2: Cache hit rate + meter bar + cached tokens
    const cacheCell = node('div', undefined, 'overview-cell');
    const hitText =
      totalsUnavailable || hitRate === null
        ? t('未知', 'Unknown')
        : `${(hitRate * 100).toFixed(1)}%`;
    const meter = node('div', undefined, 'overview-meter');
    const meterFill = node('span', undefined, 'overview-meter-fill');
    if (meterFill.style) {
      meterFill.style.width =
        totalsUnavailable || hitRate === null
          ? '0%'
          : `${Math.min(100, hitRate * 100).toFixed(1)}%`;
    }
    meter.append(meterFill);
    cacheCell.append(
      node('span', t('总缓存命中率', 'Cache Hit Rate'), 'overview-label'),
      node('strong', hitText, 'overview-value'),
      meter,
      node(
        'small',
        totalsUnavailable
          ? unavailableLabel
          : t(
              `缓存命中 ${cloneCached.value} · ${cloneCached.count}/${recordCount} 条有数据`,
              `Cached ${cloneCached.value} · ${cloneCached.count}/${recordCount} with data`,
            ),
        'overview-coverage',
      ),
    );
    strip.append(cacheCell);

    // Cell 3: Estimated cost
    const costCell = node('div', undefined, 'overview-cell');
    const costText = totalsUnavailable
      ? t('未知', 'Unknown')
      : coveredCost
        ? totalCost > 0 && totalCost < 0.0001
          ? '<$0.0001'
          : `$${totalCost.toFixed(4)}`
        : t('未知', 'Unknown');
    costCell.append(
      node('span', t('估算费用（美元）', 'Est. Cost (USD)'), 'overview-label'),
      node('strong', costText, 'overview-value is-cost'),
      node(
        'small',
        totalsUnavailable
          ? unavailableLabel
          : t(`${coveredCost}/${recordCount} 条记录有费用`, `${coveredCost}/${recordCount} priced`),
        'overview-coverage',
      ),
    );
    strip.append(costCell);

    // Cell 4: Providers & request count
    const providerCell = node('div', undefined, 'overview-cell');
    const providerHeadline = totalsUnavailable
      ? t('未知', 'Unknown')
      : providers.size > 0
        ? t(
            `${providers.size} 个供应商`,
            `${providers.size} ${providers.size === 1 ? 'Provider' : 'Providers'}`,
          )
        : t(
            `${recordCount.toLocaleString('en-US')} 条记录`,
            `${recordCount.toLocaleString('en-US')} ${recordCount === 1 ? 'Record' : 'Records'}`,
          );
    providerCell.append(
      node('span', t('供应商与记录', 'Providers & Records'), 'overview-label'),
      node('strong', providerHeadline, 'overview-value'),
      node(
        'small',
        totalsUnavailable
          ? unavailableLabel
          : t(
              `${recordCount.toLocaleString('en-US')} 条累计记录 · 当前页 ${capturedCount} 次请求`,
              `${recordCount.toLocaleString('en-US')} total · ${capturedCount} on page`,
            ),
        'overview-coverage',
      ),
    );
    strip.append(providerCell);

    strip.title = t(
      '总量为各次请求累计（历史上下文会重复计入）；缓存命中率按有完整缓存数据的输入 token 加权；费用按官方价格快照估算，非实际账单。',
      'Totals accumulate across requests (historical context counted each time); cache hit rate is weighted by input tokens with complete cache data; costs are estimated from saved official pricing (not actual billing).',
    );
    const homeNotes: string[] = [];
    if (visibleHistoryCount) {
      homeNotes.push(
        t(
          '已合并历史用量，无法确认的重复记录可能重复计入。',
          'Includes synced history usage; unconfirmed duplicates may be double-counted.',
        ),
      );
    }
    if (!homeCostTotals) {
      homeNotes.push(t('汇总数据尚未加载。', 'Summary not yet loaded.'));
    }

    section.append(strip, modelUsageChart());
    if (homeNotes.length) {
      section.append(node('p', homeNotes.join(t(' ', ' ')), 'muted overview-hint'));
    }
    if (legacyErrorNote)
      section.append(
        node('p', t('费用汇总读取失败。', 'Failed to load cost summary.'), 'muted overview-hint'),
      );
    homeOverviewRenderedSignature = signature;
    restoreModelChartScroll();
    return;
  }

  const {
    piSource: selectedSource,
    piChart,
    agentUsage,
    cwd: sessionCwd,
  } = chartEnv.getSessionContext();
  const actualCwd =
    (typeof selectedSource?.cwd === 'string' && selectedSource.cwd.trim()) ||
    (typeof sessionCwd === 'string' && sessionCwd.trim()) ||
    items.map((item) => (typeof item.cwd === 'string' ? item.cwd.trim() : '')).find(Boolean) ||
    '';
  const sessionHead = node('div', undefined, 'overview-head session-overview-head');
  sessionHead.append(node('h2', t('会话总览', 'Session Overview')));
  if (actualCwd) {
    const cwdBadge = node('span', actualCwd, 'session-overview-cwd mono');
    cwdBadge.id = 'session-overview-cwd';
    cwdBadge.title = actualCwd;
    sessionHead.append(cwdBadge);
  }
  section.replaceChildren(sessionHead);
  const grid = node('div', undefined, 'overview-grid');
  const metric = (label: string, value: string, count: number, coverageText?: string) => {
    const card = node('div', undefined, 'overview-metric');
    card.append(
      node('span', label, 'overview-label'),
      node('strong', value, 'overview-value'),
      node(
        'small',
        coverageText ??
          t(`${count}/${items.length} 条记录有数据`, `${count}/${items.length} with data`),
        'overview-coverage',
      ),
    );
    grid.append(card);
  };
  const format = (values: number[]) =>
    values.length ? formatTokens(sum(values)) : t('未知', 'Unknown');
  const input = stats.flatMap((stat) => (stat.input === undefined ? [] : [stat.input]));
  const output = stats.flatMap((stat) => (stat.output === undefined ? [] : [stat.output]));
  const totals = stats.flatMap((stat) =>
    stat.input === undefined || stat.output === undefined ? [] : [stat.input + stat.output],
  );
  const paired = stats.filter(
    (stat) => stat.input !== undefined && stat.cached !== undefined && stat.cached <= stat.input,
  );
  const cached = paired.map((stat) => stat.cached ?? 0);
  const pairedInput = sum(paired.map((stat) => stat.input ?? 0));
  const useAgentFallback =
    agentUsage !== null && input.length === 0 && output.length === 0 && cached.length === 0;
  if (selectedSource?.parentPath) {
    const inherited = tokenCount(selectedSource.inheritedTokens);
    const total = tokenCount(selectedSource.totalTokens);
    const complete =
      selectedSource.inheritedReplies != null &&
      selectedSource.inheritedTokenReplies === selectedSource.inheritedReplies &&
      selectedSource.tokenReplies === selectedSource.replies;
    const details = !selectedSource.parentAvailable
      ? t(
          '原会话不可用，无法确认继承用量。',
          'Parent session unavailable; inherited usage cannot be verified.',
        )
      : inherited === undefined || !complete
        ? t(
            '部分 pi 历史缺少 token 用量，无法完整区分继承与新增。',
            'Some Pi history entries lack token usage; inherited vs. new cannot be fully separated.',
          )
        : t(
            `原会话继承 ${formatTokens(inherited)} token；本次新增 ${total !== undefined && total >= inherited ? formatTokens(total - inherited) : '未知'} token。`,
            `Inherited ${formatTokens(inherited)} tokens from parent; added ${total !== undefined && total >= inherited ? formatTokens(total - inherited) : 'Unknown'} tokens.`,
          );
    section.append(
      node('p', t(`克隆会话 · ${details}`, `Cloned Session · ${details}`), 'muted overview-hint'),
    );
    if (selectedSource.cloneCosts) {
      const price = (item: { amount: number; covered: number; count: number }) => {
        const amountStr =
          item.count === 0
            ? '$0.0000'
            : item.covered
              ? item.amount > 0 && item.amount < 0.0001
                ? '<$0.0001'
                : `$${item.amount.toFixed(4)}`
              : t('未知', 'Unknown');
        return t(
          `${amountStr}（${item.covered}/${item.count} 条有费用）`,
          `${amountStr} (${item.covered}/${item.count} priced)`,
        );
      };
      section.append(
        node(
          'p',
          t(
            `估算费用 · 继承 ${price(selectedSource.cloneCosts.inherited)}；新增 ${price(selectedSource.cloneCosts.current)}。按当前历史分支与捕获记录统计。`,
            `Est. Cost · Inherited ${price(selectedSource.cloneCosts.inherited)}; Added ${price(selectedSource.cloneCosts.current)}. Based on current history branch and captured requests.`,
          ),
          'muted overview-hint',
        ),
      );
    }
  }
  const histories = selectedSource && !selectedSource.hidden ? [selectedSource] : [];
  if (useAgentFallback) {
    const shortAgent = agentShortLabel(agentUsage.agent);
    const fullAgent = agentDisplayLabel(agentUsage.agent);
    const summaryCoverage =
      agentUsage.models.length > 0
        ? t(
            `${shortAgent} 会话汇总 · ${agentUsage.models.length} 个模型`,
            `${shortAgent} session total · ${agentUsage.models.length} ${agentUsage.models.length === 1 ? 'model' : 'models'}`,
          )
        : t(
            `${shortAgent} 会话汇总（无单轮明细）`,
            `${shortAgent} session total (no per-turn usage)`,
          );
    const unknownLabel = t('未知', 'Unknown');
    metric(
      t('输入 token', 'Input Tokens'),
      agentUsage.inputTokens !== null ? formatTokens(agentUsage.inputTokens) : unknownLabel,
      0,
      agentUsage.inputTokens !== null ? summaryCoverage : undefined,
    );
    metric(
      t('输出 token', 'Output Tokens'),
      agentUsage.outputTokens !== null ? formatTokens(agentUsage.outputTokens) : unknownLabel,
      0,
      agentUsage.outputTokens !== null ? summaryCoverage : undefined,
    );
    metric(
      t('总 token', 'Total Tokens'),
      agentUsage.totalTokens !== null ? formatTokens(agentUsage.totalTokens) : unknownLabel,
      0,
      agentUsage.totalTokens !== null ? summaryCoverage : undefined,
    );
    metric(
      t('缓存命中 token', 'Cached Tokens'),
      agentUsage.cachedTokens !== null ? formatTokens(agentUsage.cachedTokens) : unknownLabel,
      0,
      agentUsage.cachedTokens !== null ? summaryCoverage : undefined,
    );
    metric(
      t('总缓存命中率', 'Cache Hit Rate'),
      agentUsage.cacheHitRate !== null ? `${agentUsage.cacheHitRate.toFixed(1)}%` : unknownLabel,
      0,
      agentUsage.cacheHitRate !== null ? summaryCoverage : undefined,
    );
    {
      const { amount, covered, count } = agentUsage.cost;
      const card = node('div', undefined, 'overview-metric');
      card.append(
        node('span', t('估算费用（美元）', 'Est. Cost (USD)'), 'overview-label'),
        node(
          'strong',
          covered > 0
            ? amount > 0 && amount < 0.0001
              ? '<$0.0001'
              : `$${amount.toFixed(4)}`
            : unknownLabel,
          'overview-value',
        ),
        node(
          'small',
          agentUsage.models.length > 0
            ? t(`${covered}/${count} 个模型有费用`, `${covered}/${count} models priced`)
            : t(`${covered}/${count} 项汇总有费用`, `${covered}/${count} summary priced`),
          'overview-coverage',
        ),
      );
      grid.append(card);
    }
    const fallbackNote = node(
      'p',
      t(
        `共 ${capturedCount} 条历史记录 · 用量来自 ${fullAgent} 会话累计统计（无单轮明细）。`,
        `${capturedCount} historical records · totals from ${fullAgent} cumulative session stats (no per-turn usage).`,
      ),
      'muted overview-hint',
    );
    fallbackNote.title = t(
      '输入包含缓存读取与写入，缓存命中率按累计输入 token 加权；费用按官方价格快照估算（非实际账单），缺少价格映射的模型未计入。',
      'Input includes cache reads/writes; cache hit rate is weighted by cumulative input tokens; costs are estimated from saved official pricing (not actual billing) and exclude unpriced models.',
    );
    section.append(grid, fallbackNote);
    return;
  }
  metric(t('输入 token', 'Input Tokens'), format(input), input.length);
  metric(t('输出 token', 'Output Tokens'), format(output), output.length);
  metric(t('总 token', 'Total Tokens'), format(totals), totals.length);
  const displayedCached = sum(cached);
  metric(t('缓存命中 token', 'Cached Tokens'), format(cached), cached.length);
  metric(
    t('总缓存命中率', 'Cache Hit Rate'),
    pairedInput > 0
      ? `${((displayedCached / pairedInput) * 100).toFixed(1)}%`
      : t('未知', 'Unknown'),
    paired.length,
  );
  {
    const values = costItems.flatMap((item) => {
      const amount = item.cost?.amount;
      return typeof amount === 'number' && Number.isFinite(amount) && amount >= 0 ? [amount] : [];
    });
    const total = sum(values);
    const covered = values.length;
    const count = costItems.length;
    const card = node('div', undefined, 'overview-metric');
    card.append(
      node('span', t('估算费用（美元）', 'Est. Cost (USD)'), 'overview-label'),
      node(
        'strong',
        covered
          ? total > 0 && total < 0.0001
            ? '<$0.0001'
            : `$${total.toFixed(4)}`
          : t('未知', 'Unknown'),
        'overview-value',
      ),
      node(
        'small',
        t(`${covered}/${count} 条记录有费用`, `${covered}/${count} priced`),
        'overview-coverage',
      ),
    );
    grid.append(card);
  }
  const overviewNote = node(
    'p',
    t(
      `共 ${capturedCount} 次请求${histories.length ? ' · 已合并历史用量（无法确认的重复记录可能重复计入）' : ''}${selectedSource && !selectedSource.hidden && piChart?.sourceId !== selectedSource.id ? ' · 历史用量尚未加载' : ''}`,
      `${capturedCount} requests${histories.length ? ' · merged with history usage (unconfirmed duplicates may be double-counted)' : ''}${selectedSource && !selectedSource.hidden && piChart?.sourceId !== selectedSource.id ? ' · history usage not yet loaded' : ''}`,
    ),
    'muted overview-hint',
  );
  overviewNote.title = t(
    `总量为各次请求累计（历史上下文会重复计入）；缓存命中率按有完整缓存数据的输入 token 加权；费用按官方价格快照估算（非实际账单），${histories.length ? '输入包含缓存读取与写入，' : ''}缺少价格、时段或用量的记录未计入。`,
    `Totals accumulate across requests (historical context counted each time); cache hit rate is weighted by input tokens with complete cache data; costs are estimated from saved official pricing (not actual billing), ${histories.length ? 'input includes cache reads/writes, ' : ''}and records missing pricing, timestamps, or usage are excluded.`,
  );
  section.append(grid, overviewNote);
}

function replyText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}
function replyModels(record: Summary): string[] {
  return [
    ...new Set(
      [replyText(record.model), replyText(record.responseModel)].filter(
        (value): value is string => value !== undefined,
      ),
    ),
  ];
}
function replyProvider(record: Summary): string | undefined {
  return replyText(object(record)?.provider);
}
function unknownResponseIdPairCompatible(offline: Summary, history: Summary): boolean {
  const actualTime = Date.parse(offline.createdAt ?? ''),
    historyTime = Date.parse(history.createdAt ?? '');
  if (!Number.isFinite(actualTime) || !Number.isFinite(historyTime) || historyTime < actualTime)
    return false;
  const offlineModels = replyModels(offline),
    historyModels = replyModels(history);
  if (
    offlineModels.length &&
    historyModels.length &&
    !offlineModels.some((model) => historyModels.includes(model))
  )
    return false;
  const offlineProvider = replyProvider(offline),
    historyProvider = replyProvider(history);
  return !(offlineProvider && historyProvider && offlineProvider !== historyProvider);
}
/**
 * Keep the captured offline archive when one reply has exactly one complete
 * pi-offline copy and one complete pi-history copy on the same branch.
 * Missing response IDs pair only on identical complete token usage, and stay
 * ambiguous unless time and model/provider evidence is compatible too.
 */
function piOfflineHistoryPairCompatible(offline: Summary, history: Summary): boolean {
  if (offline.complete !== true || history.complete !== true) return false;
  const validIdForm = (record: Summary) =>
    record.responseId === undefined ||
    record.responseId === null ||
    record.responseId === '' ||
    (typeof record.responseId === 'string' && record.responseId !== '');
  if (!validIdForm(offline) || !validIdForm(history)) return false;
  const offlineId =
      typeof offline.responseId === 'string' && offline.responseId ? offline.responseId : undefined,
    historyId =
      typeof history.responseId === 'string' && history.responseId ? history.responseId : undefined;
  if (offlineId && historyId)
    return offlineId === historyId && (offline.branchId ?? null) === (history.branchId ?? null);
  const branch = replyText(offline.branchId);
  if (!branch || replyText(history.branchId) !== branch) return false;
  const left = summaryCacheStats(offline),
    right = summaryCacheStats(history);
  if (
    left.input === undefined ||
    left.cached === undefined ||
    left.output === undefined ||
    left.input !== right.input ||
    left.cached !== right.cached ||
    left.output !== right.output
  )
    return false;
  return unknownResponseIdPairCompatible(offline, history);
}
function matchingCostHistory(item: Summary, record: Summary): boolean {
  if (item.responseId && record.responseId) return item.responseId === record.responseId;
  if (!item.historyParentId || item.historyParentId !== record.branchId || !record.complete)
    return false;
  const h = cacheStats(item.usage);
  const a = summaryCacheStats(record);
  const start = Date.parse(record.createdAt),
    end = Date.parse(item.createdAt);
  return (
    Number.isFinite(start) &&
    Number.isFinite(end) &&
    end >= start &&
    h.input !== undefined &&
    h.cached !== undefined &&
    h.output !== undefined &&
    h.input === a.input &&
    h.cached === a.cached &&
    h.output === a.output
  );
}

function dedupePiOfflineHistoryPairs(actual: Summary[], historyItems: Summary[]): Summary[] {
  const offline: number[] = [],
    history: number[] = [];
  actual.forEach((record, index) => {
    if (record.complete !== true) return;
    if (record.source === 'pi-offline') offline.push(index);
    else if (record.source === 'pi-history') history.push(index);
  });
  if (!offline.length || !history.length) return actual;
  const compatible = (off: Summary, hist: Summary): boolean => {
    if (!piOfflineHistoryPairCompatible(off, hist)) return false;
    const offId = typeof off.responseId === 'string' && off.responseId;
    const histId = typeof hist.responseId === 'string' && hist.responseId;
    if (Boolean(offId) === Boolean(histId)) return true;
    return historyItems.some(
      (entry) => matchingCostHistory(entry, off) && matchingCostHistory(entry, hist),
    );
  };
  const skipped = new Set<number>();
  for (const historyIndex of history) {
    const hist = actual[historyIndex];
    if (!hist) continue;
    const matches = offline.filter((index) => {
      const off = actual[index];
      return off !== undefined && compatible(off, hist);
    });
    const only = matches.length === 1 ? matches[0] : undefined;
    if (only === undefined) continue;
    const off = actual[only];
    if (!off) continue;
    const reciprocal = history.filter((index) => {
      const candidate = actual[index];
      return candidate !== undefined && compatible(off, candidate);
    });
    if (reciprocal.length === 1) skipped.add(historyIndex);
  }
  return skipped.size ? actual.filter((_, i) => !skipped.has(i)) : actual;
}

export function mergeCostRecords(actual: Summary[], historyItems: Summary[]): Summary[] {
  return mergeUniqueCostRecords(dedupePiOfflineHistoryPairs(actual, historyItems), historyItems);
}

function mergeUniqueCostRecords(actual: Summary[], historyItems: Summary[]): Summary[] {
  const matching = matchingCostHistory;
  const fallbackKey = (item: Summary, historical: boolean): string | undefined => {
    const branch = historical ? item.historyParentId : item.branchId;
    const stats = summaryCacheStats(item);
    if (
      !branch ||
      (!historical && !item.complete) ||
      stats.input === undefined ||
      stats.cached === undefined ||
      stats.output === undefined
    )
      return undefined;
    return JSON.stringify([branch, stats.input, stats.cached, stats.output]);
  };
  const index = (items: Summary[], historical: boolean) => {
    const ids = new Map<string, Summary[]>(),
      keys = new Map<string, Summary[]>();
    const add = (map: Map<string, Summary[]>, key: string, item: Summary) => {
      const bucket = map.get(key);
      if (bucket) bucket.push(item);
      else map.set(key, [item]);
    };
    for (const item of items) {
      if (item.responseId) add(ids, item.responseId, item);
      const key = fallbackKey(item, historical);
      if (key) add(keys, key, item);
    }
    return { ids, keys };
  };
  const actualIndex = index(actual, false),
    historyIndex = index(historyItems, true);
  const candidatesFor = (item: Summary, historical: boolean) => {
    const other = historical ? actualIndex : historyIndex;
    const key = fallbackKey(item, historical);
    const candidates = new Set<Summary>([
      ...(item.responseId ? (other.ids.get(item.responseId) ?? []) : []),
      ...(key ? (other.keys.get(key) ?? []) : []),
    ]);
    return [...candidates].filter((candidate) =>
      historical ? matching(item, candidate) : matching(candidate, item),
    );
  };
  const history = historyItems.filter((item) => {
    const candidates = candidatesFor(item, true);
    const candidate = candidates[0];
    return candidates.length !== 1 || !candidate || candidatesFor(candidate, false).length !== 1;
  });
  const actualForChart = actual.map((record) => {
    const candidates = candidatesFor(record, false);
    const candidate = candidates[0];
    if (!candidate || candidates.length !== 1 || candidatesFor(candidate, true).length !== 1)
      return record;
    const historyUsage = cacheStats(candidate.usage);
    const capturedUsage = summaryCacheStats(record);
    const hasUsage =
      capturedUsage.input !== undefined ||
      capturedUsage.output !== undefined ||
      capturedUsage.cached !== undefined ||
      historyUsage.input !== undefined ||
      historyUsage.output !== undefined ||
      historyUsage.cached !== undefined;
    const combined = {
      ...record,
      historyEntryId: candidate.id,
      ...(hasUsage
        ? {
            usage: {
              ...object(candidate.usage),
              ...object(record.usage),
              ...(capturedUsage.input === undefined && historyUsage.input !== undefined
                ? { prompt_tokens: historyUsage.input }
                : {}),
              ...(capturedUsage.output === undefined && historyUsage.output !== undefined
                ? { completion_tokens: historyUsage.output }
                : {}),
              ...(capturedUsage.cached === undefined && historyUsage.cached !== undefined
                ? { cached_tokens: historyUsage.cached }
                : {}),
            },
          }
        : {}),
      ...(candidate.model && !record.responseModel && !record.model
        ? { model: candidate.model }
        : {}),
      cost: record.cost ?? candidate.cost ?? null,
    };
    if (!Object.hasOwn(combined, 'usage')) legacyUsage.set(combined, capturedUsage);
    return combined;
  });
  return [...history, ...actualForChart].sort((a, b) => {
    const left = Date.parse(a.createdAt),
      right = Date.parse(b.createdAt);
    return Number.isFinite(left) && Number.isFinite(right) ? left - right : 0;
  });
}

// Undefined means the whole session; a zoomed view keeps its size when new requests arrive.
let chartWindowCount: number | undefined;
let chartWindowStart = 0;
let cancelChartDrag: (() => void) | undefined;
let chartDots: { element: SVGCircleElement; item: Summary; dip: boolean; unknown: boolean }[] = [];

export function refreshChartDots(): void {
  const { selected } = chartEnv.getSessionContext();
  for (const { element, item, dip, unknown } of chartDots) {
    element.setAttribute(
      'class',
      `chart-dot${unknown ? ' unknown' : ''}${dip ? ' dip' : ''}${item.id === selected ? ' selected' : ''}${item.complete ? '' : ' incomplete'}`,
    );
    element.setAttribute('r', item.id === selected ? '5' : dip ? '3.5' : '2.5');
    if (!item.history) element.setAttribute('aria-pressed', String(item.id === selected));
  }
}

export function renderChart(retry = true): void {
  cancelChartDrag?.();
  const { records, piSource: source, piChart } = chartEnv.getSessionContext();
  const actual = records.slice().reverse();
  const historyItems =
    source && !source.hidden && piChart?.sourceId === source.id ? piChart.items : [];
  const captured = dedupePiOfflineHistoryPairs(actual, historyItems);
  const items = mergeUniqueCostRecords(captured, historyItems);
  const capturedCount = captured.length;
  const stats = items.map((item) => {
    const stats = summaryCacheStats(item);
    // Pi keeps its initial zero counters when a failed reply never reports usage.
    if (
      (item.source === 'pi-offline' ||
        (typeof item.source === 'string' && item.source.endsWith('-history'))) &&
      !item.complete &&
      stats.input === 0 &&
      stats.output === 0 &&
      stats.cached === 0
    ) {
      return cacheStats(undefined);
    }
    return stats;
  });
  renderOverview(items, stats, false, items, capturedCount);
  chartDots = [];
  const cacheWidth = renderMetricChart(
    'cache',
    items,
    stats,
    capturedCount,
    historyItems.length > 0,
  );
  const contextWidth = renderMetricChart(
    'context',
    items,
    stats,
    capturedCount,
    historyItems.length > 0,
  );
  if (actual.length) void fillUsage(actual);
  // Adding either chart can introduce a scrollbar and change the other chart's width.
  const widthChanged = () =>
    (cacheWidth > 0 && Math.round(el('cache-chart').clientWidth) !== cacheWidth) ||
    (contextWidth > 0 && Math.round(el('context-chart').clientWidth) !== contextWidth);
  if (retry && typeof requestAnimationFrame === 'function' && widthChanged())
    requestAnimationFrame(() => {
      if (widthChanged()) renderChart(false);
    });
}

const chartHoverDismissers = new Map<'cache' | 'context', () => void>();

function formatUsdCompact(amount: number): string {
  return amount > 0 && amount < 0.0001 ? '<$0.0001' : `$${amount.toFixed(4)}`;
}

function fallbackModelRows(agentUsage: AgentSessionUsageSummary): AgentSessionModelSummary[] {
  if (agentUsage.models.length > 0) return agentUsage.models;
  const inputTokens = agentUsage.inputTokens ?? 0;
  const outputTokens = agentUsage.outputTokens ?? 0;
  const cachedTokens = agentUsage.cachedTokens ?? 0;
  const cacheWriteTokens = agentUsage.cacheWriteTokens ?? 0;
  const totalTokens = agentUsage.totalTokens ?? inputTokens + outputTokens;
  if (totalTokens <= 0 && inputTokens <= 0 && outputTokens <= 0) return [];
  return [
    {
      model: t('会话汇总', 'Session Total'),
      provider: null,
      inputTokens,
      outputTokens,
      cachedTokens,
      cacheWriteTokens,
      totalTokens,
      cacheHitRate: agentUsage.cacheHitRate,
      calls: agentUsage.replies > 0 ? agentUsage.replies : null,
      cost: agentUsage.cost.covered > 0 ? agentUsage.cost.amount : null,
      updatedAt: null,
    },
  ];
}

function renderAgentFallbackChart(
  section: HTMLElement,
  metric: 'cache' | 'context',
  agentUsage: AgentSessionUsageSummary,
): boolean {
  const rows = fallbackModelRows(agentUsage);
  if (!rows.length) return false;
  if (
    metric === 'cache' &&
    agentUsage.cacheHitRate === null &&
    !rows.some((row) => row.cacheHitRate !== null)
  ) {
    return false;
  }
  const agentName = agentDisplayLabel(agentUsage.agent);
  const notice = node(
    'p',
    metric === 'cache'
      ? t(
          `${agentName} 本地历史数据库仅记录会话与模型级累计用量，不含单轮缓存命中率明细，无法绘制按请求变化的折线图；下方按模型展示累计缓存命中率。实时捕获的新请求将按轮次绘制趋势图。`,
          `${agentName} local history stores session- and model-level cumulative usage without per-turn cache hit breakdown, so a per-request trend line cannot be plotted. Cumulative cache hit rates by model are shown below; live-captured requests will plot per-turn trends.`,
        )
      : t(
          `${agentName} 本地历史数据库不含单轮输入 token 明细，无法绘制按请求变化的上下文大小折线图；下方按模型展示累计输入（缓存命中 + 未命中）与输出 token 及估算费用分布。`,
          `${agentName} local history does not store per-turn input tokens, so a per-request context size trend cannot be plotted. Cumulative input (cached + uncached), output tokens, and estimated cost by model are shown below.`,
        ),
    'muted chart-notice session-fallback-notice',
  );
  const list = node('div', undefined, 'session-model-breakdown');
  if (metric === 'context') {
    const legend = node('div', undefined, 'session-model-legend');
    for (const [cls, label] of [
      ['is-cached', t('缓存命中', 'Cached Input')],
      ['is-uncached', t('未命中输入', 'Uncached Input')],
      ['is-output', t('输出', 'Output')],
    ] as const) {
      const item = node('span', undefined, 'session-model-legend-item');
      item.append(node('span', undefined, `session-model-swatch ${cls}`), node('span', label));
      legend.append(item);
    }
    list.append(legend);
  }
  const maxTotal = rows.reduce((max, row) => Math.max(max, row.totalTokens), 0) || 1;
  for (const row of rows) {
    const entry = node('div', undefined, 'session-model-row');
    const head = node('div', undefined, 'session-model-row-head');
    const titleWrap = node('div', undefined, 'session-model-title');
    titleWrap.append(node('strong', displayModel(row.model), 'session-model-name'));
    if (row.provider && row.provider !== 'custom' && row.provider !== 'unknown') {
      const providerText = displayProvider(providerDisplayName(row.provider));
      if (providerText) {
        titleWrap.append(node('span', providerText, 'session-model-provider'));
      }
    }
    if (row.calls !== null && row.calls > 0) {
      titleWrap.append(
        node(
          'span',
          t(
            `${row.calls.toLocaleString('en-US')} 次调用`,
            `${row.calls.toLocaleString('en-US')} calls`,
          ),
          'session-model-calls',
        ),
      );
    }
    const right = node('div', undefined, 'session-model-value');
    if (metric === 'cache') {
      right.append(
        node(
          'strong',
          row.cacheHitRate !== null ? `${row.cacheHitRate.toFixed(1)}%` : t('未知', 'Unknown'),
        ),
        node(
          'span',
          t(
            `缓存 ${formatTokens(row.cachedTokens)} / 输入 ${formatTokens(row.inputTokens)}`,
            `Cached ${formatTokens(row.cachedTokens)} / Input ${formatTokens(row.inputTokens)}`,
          ),
          'muted session-model-meta',
        ),
      );
    } else {
      right.append(
        node('strong', `${formatTokens(row.totalTokens)} token`),
        node(
          'span',
          row.cost !== null ? formatUsdCompact(row.cost) : t('未计费', 'Unpriced'),
          row.cost !== null ? 'session-model-cost' : 'muted session-model-meta',
        ),
      );
    }
    head.append(titleWrap, right);

    const track = node('div', undefined, 'session-model-bar');
    if (metric === 'cache') {
      const pct = row.cacheHitRate !== null ? Math.max(0, Math.min(100, row.cacheHitRate)) : 0;
      const fill = node('span', undefined, 'session-model-seg is-cached');
      fill.style.width = `${pct.toFixed(2)}%`;
      track.append(fill);
    } else {
      const cached = Math.min(row.cachedTokens, row.inputTokens);
      const uncached = Math.max(0, row.inputTokens - cached);
      const output = Math.max(0, row.outputTokens);
      for (const [cls, value] of [
        ['is-cached', cached],
        ['is-uncached', uncached],
        ['is-output', output],
      ] as const) {
        if (value <= 0) continue;
        const seg = node('span', undefined, `session-model-seg ${cls}`);
        seg.style.width = `${((value / maxTotal) * 100).toFixed(2)}%`;
        track.append(seg);
      }
    }
    entry.append(head, track);
    if (metric === 'context') {
      entry.append(
        node(
          'div',
          t(
            `输入 ${formatTokens(row.inputTokens)}（缓存 ${formatTokens(row.cachedTokens)}） · 输出 ${formatTokens(row.outputTokens)}`,
            `Input ${formatTokens(row.inputTokens)} (cached ${formatTokens(row.cachedTokens)}) · Output ${formatTokens(row.outputTokens)}`,
          ),
          'muted session-model-submeta',
        ),
      );
    }
    list.append(entry);
  }
  section.append(notice, list);
  return true;
}

export function renderMetricChart(
  metric: 'cache' | 'context',
  rawItems: Summary[],
  rawStats: CacheStats[],
  actualCount: number,
  hasHistory: boolean,
): number {
  const { selected, editing, agentUsage } = chartEnv.getSessionContext();
  const section = el(`${metric}-chart`);
  const title =
    metric === 'cache'
      ? t('缓存命中率走势', 'Cache Hit Rate Trend')
      : t('上下文大小走势', 'Context Size Trend');

  // Hermes local SQLite history lacks per-turn token/cache usage. Plotting those usage-less
  // historical turns stretches the X-axis with a flat row of purple unknown dots and squishes
  // resumed live-captured turns onto the far right edge, so omit them from the line plot.
  // Similarly, when a session has normal main-conversation turns, exclude side/auxiliary requests
  // (such as `session-title`, `title_generation`, `compaction`) from the trend lines so tiny
  // 0%-cache calls do not punch fake cliffs into the main curves.
  const hasPrimaryRecords = rawItems.some((item) => !item.purpose);
  const items: Summary[] = [];
  const stats: CacheStats[] = [];
  const itemNumbers: number[] = [];
  const auxiliaryItems: Array<{ item: Summary; number: number }> = [];
  let omittedHermesHistoryCount = 0;
  rawItems.forEach((item, index) => {
    const stat = rawStats[index];
    if (hasPrimaryRecords && item.purpose) {
      auxiliaryItems.push({ item, number: index + 1 });
      return;
    }
    if (
      item.source === 'hermes-history' &&
      stat?.input === undefined &&
      stat?.output === undefined &&
      stat?.cached === undefined
    ) {
      omittedHermesHistoryCount++;
      return;
    }
    items.push(item);
    stats.push(stat ?? cacheStats(undefined));
    itemNumbers.push(index + 1);
  });
  const itemNumber = (index: number) => itemNumbers[index] ?? index + 1;

  const heading =
    auxiliaryItems.length > 0 && omittedHermesHistoryCount === 0 && items.length > 0
      ? t(
          `${title} · ${items.length} 条主对话（共 ${rawItems.length} 条，含 ${auxiliaryItems.length} 条辅助请求）`,
          `${title} · ${items.length} main (${rawItems.length} total, ${auxiliaryItems.length} auxiliary)`,
        )
      : (omittedHermesHistoryCount > 0 || auxiliaryItems.length > 0) && items.length > 0
        ? t(
            `${title} · ${items.length} 条可绘制记录（共 ${rawItems.length} 条）`,
            `${title} · ${items.length} plotted (${rawItems.length} total)`,
          )
        : t(
            `${title} · ${rawItems.length} 条记录（捕获 ${actualCount} 次）`,
            `${title} · ${rawItems.length} ${rawItems.length === 1 ? 'record' : 'records'} (${actualCount} captured)`,
          );
  section.replaceChildren(node('h2', heading));
  if (!rawItems.length) {
    if (agentUsage && renderAgentFallbackChart(section, metric, agentUsage)) {
      return 0;
    }
    section.append(
      node('p', t('此会话暂无请求记录。', 'No request records in this session.'), 'muted'),
    );
    return 0;
  }
  if (metric === 'cache') {
    const requests = rawItems.filter((item) => !item.history);
    if (requests.length) {
      const index = requests.findIndex((item) => item.id === selected);
      const controls = node('div', undefined, 'chart-navigation');
      for (const [label, target] of [
        [t('上一条请求', 'Previous Request'), index > 0 ? requests[index - 1] : undefined],
        [t('下一条请求', 'Next Request'), index >= 0 ? requests[index + 1] : undefined],
      ] as const) {
        const button = node('button', label);
        button.type = 'button';
        button.disabled = !target || editing;
        if (target && !editing)
          button.addEventListener('click', () => chartEnv.onSelectRequest(target.id));
        controls.append(button);
      }
      section.append(controls);
    }
  }
  if (!items.length) {
    if (agentUsage && renderAgentFallbackChart(section, metric, agentUsage)) {
      return 0;
    }
    section.append(
      node(
        'p',
        t(
          `该会话的 ${omittedHermesHistoryCount} 条 Hermes 历史记录不含单轮用量数据，暂不显示折线图；后续实时捕获的新请求将自动绘制。`,
          `${omittedHermesHistoryCount} Hermes history ${omittedHermesHistoryCount === 1 ? 'record lacks' : 'records lack'} per-turn usage data; trend chart hidden until live requests are captured.`,
        ),
        'muted chart-notice session-fallback-notice',
      ),
    );
    return 0;
  }
  const plotted: { item: Summary; index: number; value: number }[] = [];
  items.forEach((item, index) => {
    const value = metric === 'cache' ? stats[index]?.rate : stats[index]?.input;
    if (value !== undefined) plotted.push({ item, index, value });
  });
  if (!plotted.length && agentUsage && renderAgentFallbackChart(section, metric, agentUsage)) {
    return 0;
  }
  // The plot fills the column; measuring the real width keeps axis text at its own size.
  const measured = Math.round(section.clientWidth);
  const width = measured > 0 ? measured : chartBox.width;
  const innerWidth = Math.max(1, width - chartBox.left - chartBox.right);
  const innerHeight = chartBox.height - chartBox.top - chartBox.bottom;
  const count = Math.min(items.length, Math.max(2, chartWindowCount ?? items.length));
  // A transiently shorter list must not erase the user's chosen window.
  const start = Math.max(0, Math.min(chartWindowStart, items.length - count));
  const end = start + count - 1;
  const x = (index: number) =>
    chartBox.left + (count === 1 ? innerWidth / 2 : ((index - start) / (count - 1)) * innerWidth);
  const firstVisible = plotted.findIndex((point) => point.index >= start);
  const afterVisible = plotted.findIndex((point) => point.index > end);
  const first = firstVisible < 0 ? plotted.length : firstVisible;
  const after = afterVisible < 0 ? plotted.length : afterVisible;
  const visiblePoints = plotted.slice(first, after);
  // Keep the neighbouring measurements so a line spanning the viewport stays visible.
  const linePoints = plotted.slice(Math.max(0, first - 1), Math.min(plotted.length, after + 1));
  const maxValue =
    metric === 'cache'
      ? 100
      : (visiblePoints.length ? visiblePoints : linePoints).reduce(
          (maximum, point) => Math.max(maximum, point.value),
          0,
        ) || 1;
  const y = (value: number) => chartBox.top + (1 - value / maxValue) * innerHeight;
  const chart = svg('svg');
  chart.setAttribute('class', 'chart');
  chart.setAttribute('viewBox', `0 0 ${width} ${chartBox.height}`);
  chart.setAttribute('role', 'group');
  chart.setAttribute(
    'aria-label',
    t(`${title}，共 ${items.length} 次请求`, `${title}, ${items.length} requests total`),
  );
  // An invisible background makes empty plot areas draggable as well as the lines and dots.
  const hit = svg('rect');
  hit.setAttribute('class', 'chart-hit');
  hit.setAttribute('x', String(chartBox.left));
  hit.setAttribute('y', String(chartBox.top));
  hit.setAttribute('width', String(innerWidth));
  hit.setAttribute('height', String(innerHeight));
  chart.append(hit);
  for (const fraction of [1, 0.75, 0.5, 0.25, 0]) {
    const value = maxValue * fraction;
    const grid = svg('line');
    grid.setAttribute('class', 'chart-grid');
    grid.setAttribute('x1', String(chartBox.left));
    grid.setAttribute('x2', String(width - chartBox.right));
    grid.setAttribute('y1', String(y(value)));
    grid.setAttribute('y2', String(y(value)));
    const label = svg('text');
    label.setAttribute('class', 'chart-axis-label');
    label.setAttribute('x', String(chartBox.left - 8));
    label.setAttribute('y', String(y(value) + 4));
    label.setAttribute('text-anchor', 'end');
    label.textContent = metric === 'cache' ? `${value}%` : formatAxisTokens(value, maxValue);
    chart.append(grid, label);
  }
  // The x axis carries request numbers plus the wall clock at both ends.
  const yTitle = svg('text');
  yTitle.setAttribute('class', 'chart-axis-label');
  yTitle.setAttribute('x', String(chartBox.left - 8));
  yTitle.setAttribute('y', String(chartBox.top - 10));
  yTitle.setAttribute('text-anchor', 'end');
  yTitle.textContent = metric === 'cache' ? t('命中率', 'Hit Rate') : t('token', 'Tokens');
  chart.append(yTitle);
  // Thin the tick labels so they stay readable when a session grows long.
  const step = Math.max(1, Math.ceil(count / 12));
  for (let index = start; index <= end; index++) {
    if ((index - start) % step !== 0 && index !== end) continue;
    const tick = svg('text');
    tick.setAttribute('class', 'chart-axis-label');
    tick.setAttribute('x', String(x(index)));
    tick.setAttribute('y', String(chartBox.height - 28));
    tick.setAttribute('text-anchor', 'middle');
    tick.textContent = String(itemNumber(index));
    chart.append(tick);
  }
  // The range in wall-clock time, so a session's span is readable at a glance.
  const clock = (value: string) => {
    const at = new Date(value);
    if (Number.isNaN(at.getTime())) return t('时间未知', 'Unknown time');
    const pad = (part: number) => String(part).padStart(2, '0');
    return `${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
  };
  for (const [edge, anchor] of [
    ['first', 'start'],
    ['last', 'end'],
  ] as const) {
    const source = edge === 'first' ? items[start] : items[end];
    if (!source) continue;
    const label = svg('text');
    label.setAttribute('class', 'chart-axis-label');
    label.setAttribute('x', String(edge === 'first' ? chartBox.left : width - chartBox.right));
    label.setAttribute('y', String(chartBox.height - 6));
    label.setAttribute('text-anchor', anchor);
    label.textContent = clock(source.createdAt);
    chart.append(label);
  }
  // The 10px minimum leaves enough room to distinguish and double-click neighbouring markers.
  const showDots = visiblePoints.every((point, index) => {
    const previous = visiblePoints[index - 1];
    return !previous || x(point.index) - x(previous.index) >= 10;
  });
  const showUnknownDots = count <= 1 || innerWidth / (count - 1) >= 10;
  if (count < items.length || metric === 'context') {
    const defs = svg('defs');
    if (count < items.length) {
      const clip = svg('clipPath');
      clip.setAttribute('id', `${metric}-chart-plot-clip`);
      const rect = svg('rect');
      rect.setAttribute('x', String(chartBox.left));
      rect.setAttribute('y', String(chartBox.top));
      rect.setAttribute('width', String(innerWidth));
      rect.setAttribute('height', String(innerHeight));
      clip.append(rect);
      defs.append(clip);
    }
    if (metric === 'context') {
      const grad = svg('linearGradient');
      grad.setAttribute('id', 'context-chart-cache-grad');
      grad.setAttribute('x1', '0');
      grad.setAttribute('y1', '0');
      grad.setAttribute('x2', '0');
      grad.setAttribute('y2', '1');
      const topStop = svg('stop');
      topStop.setAttribute('offset', '0%');
      topStop.setAttribute('stop-color', 'var(--accent)');
      topStop.setAttribute('stop-opacity', '0.26');
      const bottomStop = svg('stop');
      bottomStop.setAttribute('offset', '100%');
      bottomStop.setAttribute('stop-color', 'var(--accent)');
      bottomStop.setAttribute('stop-opacity', '0.03');
      grad.append(topStop, bottomStop);
      defs.append(grad);
    }
    chart.append(defs);
  }
  const clipLine = (line: SVGElement) => {
    if (count < items.length) line.setAttribute('clip-path', `url(#${metric}-chart-plot-clip)`);
  };
  // Cached tokens are a measured part of the input; shade each unbroken run at the same scale,
  // and tint intervals whose cache count is unknown with the special unknown color.
  if (metric === 'context') {
    const appendBand = (
      className: 'chart-cache-area' | 'chart-cache-unknown',
      points: { index: number; value: number }[],
    ) => {
      const first = points[0];
      const last = points[points.length - 1];
      if (points.length > 1 && first !== undefined && last !== undefined) {
        const area = svg('path');
        area.setAttribute('class', className);
        area.setAttribute(
          'd',
          `M${x(first.index)},${y(first.value)} ${points
            .slice(1)
            .map((point) => `L${x(point.index)},${y(point.value)}`)
            .join(' ')} L${x(last.index)},${y(0)} L${x(first.index)},${y(0)} Z`,
        );
        clipLine(area);
        chart.append(area);
      }
    };
    let cachedRun: { index: number; value: number }[] = [];
    let unknownRun: { index: number; value: number }[] = [];
    const flushCached = () => {
      appendBand('chart-cache-area', cachedRun);
      cachedRun = [];
    };
    const flushUnknown = () => {
      appendBand('chart-cache-unknown', unknownRun);
      unknownRun = [];
    };
    const validCached = (point: { index: number; value: number }) => {
      const cached = stats[point.index]?.cached;
      // A count above the input is inconsistent, not a full cache hit.
      return cached !== undefined && cached <= point.value ? cached : undefined;
    };
    linePoints.forEach((point, order) => {
      const previous = linePoints[order - 1];
      const share = validCached(point);
      const consecutive = previous !== undefined && point.index === previous.index + 1;
      if (share === undefined) {
        flushCached();
      } else {
        if (!consecutive) flushCached();
        cachedRun.push({ index: point.index, value: share });
      }
      if (!consecutive) {
        flushUnknown();
      } else if (
        previous !== undefined &&
        (share === undefined || validCached(previous) === undefined)
      ) {
        if (!unknownRun.length) unknownRun.push({ index: previous.index, value: previous.value });
        unknownRun.push({ index: point.index, value: point.value });
      } else {
        flushUnknown();
      }
    });
    flushCached();
    flushUnknown();
  }
  // Missing measurements are bridged with a distinct-color solid line, without inventing zero.
  let run: string[] = [];
  const flush = () => {
    if (run.length > 1) {
      const line = svg('polyline');
      line.setAttribute('class', 'chart-line');
      line.setAttribute('points', run.join(' '));
      clipLine(line);
      chart.append(line);
    }
    run = [];
  };
  linePoints.forEach((point, order) => {
    const previous = linePoints[order - 1];
    if (previous !== undefined && point.index !== previous.index + 1) {
      flush();
      const bridge = svg('polyline');
      bridge.setAttribute('class', 'chart-line chart-gap');
      bridge.setAttribute(
        'points',
        `${x(previous.index)},${y(previous.value)} ${x(point.index)},${y(point.value)}`,
      );
      clipLine(bridge);
      chart.append(bridge);
    }
    run.push(`${x(point.index)},${y(point.value)}`);
  });
  flush();
  // A cache drop of 5 points or more is marked against the previous measured request.
  // Requests with unknown measurements get a distinct-color marker so both charts stay aligned.
  const plottedByIndex = new Map<number, { order: number; value: number }>();
  plotted.forEach((point, order) => {
    plottedByIndex.set(point.index, { order, value: point.value });
  });
  let nextMeasured = first;
  let visibleUnknownCount = 0;
  for (let index = start; index <= end; index++) {
    const item = items[index];
    if (!item) continue;
    const measuredPoint = plottedByIndex.get(index);
    const unknown = measuredPoint === undefined;
    if (unknown) {
      visibleUnknownCount++;
      if (!showUnknownDots) continue;
    } else {
      while (nextMeasured < plotted.length && (plotted[nextMeasured]?.index ?? -1) <= index) {
        nextMeasured++;
      }
      if (!showDots) continue;
    }
    const previousMeasured = unknown ? plotted[nextMeasured - 1] : plotted[measuredPoint.order - 1];
    const followingMeasured = unknown ? plotted[nextMeasured] : undefined;
    const dip =
      !unknown &&
      metric === 'cache' &&
      previousMeasured !== undefined &&
      measuredPoint.value <= previousMeasured.value - 5;
    let cy: number;
    if (!unknown) {
      cy = y(measuredPoint.value);
    } else if (previousMeasured !== undefined && followingMeasured !== undefined) {
      const ratio =
        (index - previousMeasured.index) / (followingMeasured.index - previousMeasured.index);
      cy = y(previousMeasured.value + (followingMeasured.value - previousMeasured.value) * ratio);
    } else {
      cy = chartBox.top + innerHeight / 2;
    }
    if (dip) {
      const drop = svg('line');
      drop.setAttribute('class', 'chart-drop');
      drop.setAttribute('x1', String(x(index)));
      drop.setAttribute('x2', String(x(index)));
      drop.setAttribute('y1', String(cy));
      drop.setAttribute('y2', String(y(0)));
      chart.append(drop);
    }
    const dot = svg('circle');
    dot.setAttribute(
      'class',
      `chart-dot${unknown ? ' unknown' : ''}${dip ? ' dip' : ''}${item.id === selected ? ' selected' : ''}${item.complete ? '' : ' incomplete'}`,
    );
    dot.setAttribute('cx', String(x(index)));
    dot.setAttribute('cy', String(cy));
    dot.setAttribute('r', item.id === selected ? '5' : dip ? '3.5' : '2.5');
    dot.dataset.id = item.id;
    dot.setAttribute('tabindex', editing ? '-1' : '0');
    dot.setAttribute('role', 'button');
    if (editing) dot.setAttribute('aria-disabled', 'true');
    const title = svg('title');
    const pointStats = stats[index];
    const cachedShare =
      metric === 'context' && pointStats?.rate !== undefined
        ? t(
            ` · 缓存占比 ${pointStats.rate.toFixed(1)}%`,
            ` · Cached ${pointStats.rate.toFixed(1)}%`,
          )
        : '';
    const model = item.responseModel || item.model || t('未知模型', 'Unknown model');
    const rateLabel =
      metric === 'cache'
        ? t(
            ` · 命中率 ${unknown ? '未知' : `${measuredPoint.value.toFixed(1)}%`}`,
            ` · Hit Rate ${unknown ? 'Unknown' : `${measuredPoint.value.toFixed(1)}%`}`,
          )
        : '';
    const timeStr = item.createdAt
      ? new Date(item.createdAt).toLocaleString(locale())
      : t('时间未知', 'Unknown time');
    title.textContent = t(
      `${itemNumber(index)}. ${timeStr} · ${model}${item.complete ? '' : ' · 记录残缺'}${dip ? ' · 掉点' : ''}${rateLabel} · 输入 ${tokenOrUnknown(pointStats?.input)} · 缓存 ${tokenOrUnknown(pointStats?.cached)}${cachedShare}`,
      `${itemNumber(index)}. ${timeStr} · ${model}${item.complete ? '' : ' · Incomplete'}${dip ? ' · Drop' : ''}${rateLabel} · Input ${tokenOrUnknown(pointStats?.input)} · Cached ${tokenOrUnknown(pointStats?.cached)}${cachedShare}`,
    );
    dot.append(title);
    dot.setAttribute('aria-label', title.textContent);
    if (!item.history) dot.setAttribute('aria-pressed', String(item.id === selected));
    else
      dot.setAttribute(
        'aria-label',
        t(
          `${title.textContent} · 按 Enter 定位上下文`,
          `${title.textContent} · Press Enter to jump to context`,
        ),
      );
    chartDots.push({ element: dot, item, dip, unknown });
    if (!editing) {
      if (!item.history) {
        dot.addEventListener('click', () => {
          chartEnv.onSelectRequest(item.id, false);
          refreshChartDots();
        });
        dot.addEventListener('keydown', (event) => {
          if (event.key !== 'Enter' && event.key !== ' ') return;
          event.preventDefault();
          if (event.ctrlKey || event.metaKey) chartEnv.onJumpToChartPoint(item);
          else {
            chartEnv.onSelectRequest(item.id, false);
            refreshChartDots();
          }
        });
      } else {
        dot.addEventListener('keydown', (event) => {
          if (event.key !== 'Enter' && event.key !== ' ') return;
          event.preventDefault();
          chartEnv.onJumpToChartPoint(item);
        });
      }
      dot.addEventListener('dblclick', () => chartEnv.onJumpToChartPoint(item));
    }
    chart.append(dot);
  }
  const dotsHidden = !showDots || (visibleUnknownCount > 0 && !showUnknownDots);
  // Match the chart's SVG coordinates even when CSS scales it to a different width.
  const localX = (event: MouseEvent) => {
    const bounds = chart.getBoundingClientRect();
    if (bounds.width <= 0) return undefined;
    const position = ((event.clientX - bounds.left) / bounds.width) * width;
    return Math.max(chartBox.left, Math.min(width - chartBox.right, position));
  };
  const crosshair = svg('path');
  crosshair.setAttribute('class', 'chart-crosshair');
  crosshair.setAttribute('visibility', 'hidden');
  chart.append(crosshair);
  const brush = svg('rect');
  brush.setAttribute('class', 'chart-brush');
  brush.setAttribute('visibility', 'hidden');
  brush.setAttribute('y', String(chartBox.top));
  brush.setAttribute('height', String(innerHeight));
  chart.append(brush);
  const tooltip = node('div', undefined, 'chart-tooltip');
  tooltip.hidden = true;
  tooltip.setAttribute('role', 'tooltip');
  let hoveredIndex = -1;
  let dragging = false;
  const hideHover = () => {
    hoveredIndex = -1;
    crosshair.setAttribute('visibility', 'hidden');
    tooltip.hidden = true;
  };
  chartHoverDismissers.set(metric, hideHover);
  chart.addEventListener('mousemove', (event) => {
    if (dragging) return;
    const pos = localX(event);
    if (pos === undefined) {
      hideHover();
      return;
    }
    const rel = count <= 1 ? 0 : Math.round(((pos - chartBox.left) / innerWidth) * (count - 1));
    const idx = Math.max(start, Math.min(end, start + rel));
    const item = items[idx];
    if (!item) {
      hideHover();
      return;
    }
    if (idx !== hoveredIndex) {
      hoveredIndex = idx;
      const cx = x(idx);
      crosshair.setAttribute('d', `M${cx},${chartBox.top} V${chartBox.top + innerHeight}`);
      crosshair.setAttribute('visibility', 'visible');
      const s = stats[idx];
      const model = item.responseModel || item.model || t('未知模型', 'Unknown model');
      const head = node('div', undefined, 'model-tooltip-heading');
      const primary =
        metric === 'cache'
          ? s?.rate !== undefined
            ? `${s.rate.toFixed(1)}%`
            : t('未知', 'Unknown')
          : tokenOrUnknown(s?.input);
      head.append(
        node('strong', `#${itemNumber(idx)} · ${clock(item.createdAt)}`),
        node('strong', primary),
      );
      const sub = [model];
      if (item.history) sub.push(t('Pi 历史', 'Pi History'));
      if (!item.complete) sub.push(t('记录残缺', 'Incomplete'));
      const row = (label: string, val: string) => {
        const line = node('div', undefined, 'model-tooltip-row');
        line.append(node('span', label, 'muted'), node('strong', val));
        return line;
      };
      tooltip.replaceChildren(
        head,
        node('p', sub.join(' · '), 'model-tooltip-count'),
        row(t('输入 token', 'Input Tokens'), tokenOrUnknown(s?.input)),
        row(t('缓存命中', 'Cached'), tokenOrUnknown(s?.cached)),
        row(
          t('命中率', 'Hit Rate'),
          s?.rate !== undefined ? `${s.rate.toFixed(1)}%` : t('未知', 'Unknown'),
        ),
      );
      tooltip.hidden = false;
    }
    const box = tooltip.getBoundingClientRect();
    const winW = typeof window !== 'undefined' ? window.innerWidth : 1200;
    const winH = typeof window !== 'undefined' ? window.innerHeight : 800;
    const left =
      event.clientX + 16 + box.width > winW - 8
        ? Math.max(8, event.clientX - box.width - 14)
        : event.clientX + 16;
    const top = Math.max(8, Math.min(event.clientY - 12, winH - box.height - 8));
    tooltip.style.left = `${left}px`;
    tooltip.style.top = `${top}px`;
  });
  chart.addEventListener('mouseleave', hideHover);
  chart.addEventListener('mousedown', (event) => {
    if (event.button !== 0 || count < 5) return;
    const origin = localX(event);
    if (origin === undefined) return;
    event.preventDefault();
    cancelChartDrag?.();
    dragging = true;
    hideHover();
    const move = (next: MouseEvent) => {
      const position = localX(next);
      if (position === undefined) return;
      brush.setAttribute('x', String(Math.min(origin, position)));
      brush.setAttribute('width', String(Math.abs(position - origin)));
      brush.setAttribute('visibility', 'visible');
    };
    const cancel = () => {
      dragging = false;
      document.removeEventListener('mousemove', move);
      document.removeEventListener('mouseup', finish);
      brush.setAttribute('visibility', 'hidden');
      if (cancelChartDrag === cancel) cancelChartDrag = undefined;
    };
    const finish = (next: MouseEvent) => {
      const position = localX(next);
      const bounds = chart.getBoundingClientRect();
      cancel();
      if (position === undefined || (Math.abs(position - origin) * bounds.width) / width < 4)
        return;
      const index = (value: number) =>
        Math.round(((value - chartBox.left) / innerWidth) * (count - 1));
      const first = index(Math.min(origin, position));
      const last = index(Math.max(origin, position));
      const nextCount = last - first + 1;
      if (nextCount < 5 || nextCount >= count) return;
      chartWindowStart = start + first;
      chartWindowCount = nextCount;
      renderChart();
    };
    cancelChartDrag = cancel;
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', finish);
  });
  if (chartWindowCount !== undefined) {
    const status = node('div', undefined, 'chart-status');
    status.append(
      node(
        'span',
        t(
          `当前视图：第 ${itemNumber(start)}–${itemNumber(end)} 条`,
          `Current view: #${itemNumber(start)}–${itemNumber(end)}`,
        ),
      ),
    );
    const reset = node('button', t('回到原始', 'Reset Zoom'));
    reset.type = 'button';
    reset.addEventListener('click', () => {
      chartWindowCount = undefined;
      chartWindowStart = 0;
      renderChart();
    });
    status.append(reset);
    section.append(status);
  }
  section.append(chart, tooltip);
  // 缺少数据或圆点密集隐藏属于状态提示，保持直显；常规读图说明收入折叠区。
  const statusNotices: string[] = [];
  if (metric === 'context' && auxiliaryItems.length > 0)
    statusNotices.push(
      t(
        `已从折线中排除 ${auxiliaryItems.length} 条辅助请求（不计入上下文走势）。`,
        `Excluded ${auxiliaryItems.length} auxiliary ${auxiliaryItems.length === 1 ? 'request' : 'requests'} from context trend.`,
      ),
    );
  if (omittedHermesHistoryCount > 0)
    statusNotices.push(
      t(
        `已隐藏 ${omittedHermesHistoryCount} 条不含单轮用量的 Hermes 历史记录，折线图仅展示实时捕获的请求。`,
        `Hidden ${omittedHermesHistoryCount} Hermes history ${omittedHermesHistoryCount === 1 ? 'record' : 'records'} without per-turn usage; chart shows live-captured requests only.`,
      ),
    );
  if (metric === 'context' && !visiblePoints.length)
    statusNotices.push(t('当前范围没有输入 token 数据。', 'No input token data in this range.'));
  if (dotsHidden)
    statusNotices.push(
      metric === 'cache'
        ? t(
            '数据密集，部分圆点和掉点标记已隐藏；继续放大可查看。',
            'Dense data: some dots and drop markers are hidden; zoom in to view.',
          )
        : t(
            '数据密集，部分圆点已隐藏；继续放大可查看。',
            'Dense data: some dots are hidden; zoom in to view.',
          ),
    );
  const footer = node('div', undefined, 'chart-footer');
  if (metric === 'cache' && auxiliaryItems.length > 0) {
    const auxBar = node('div', undefined, 'chart-aux-bar');
    auxBar.append(
      node(
        'span',
        t(
          `辅助请求（不计入折线，共 ${auxiliaryItems.length} 条）：`,
          `Auxiliary requests (excluded from trend, ${auxiliaryItems.length}):`,
        ),
        'chart-aux-label',
      ),
    );
    const maxChips = 12;
    const shown = auxiliaryItems.slice(-maxChips);
    if (auxiliaryItems.length > maxChips) {
      auxBar.append(
        node('span', t(`显示最近 ${maxChips} 条`, `showing latest ${maxChips}`), 'chart-aux-more'),
      );
    }
    for (const { item, number } of shown) {
      const chip = node('button', `#${number} ${item.purpose ?? ''}`, 'chart-aux-chip');
      chip.type = 'button';
      chip.dataset.id = item.id;
      chip.setAttribute('aria-pressed', String(item.id === selected));
      chip.disabled = editing;
      chip.title = `${item.model ?? t('未知模型', 'Unknown model')} · ${item.purpose ?? ''}`;
      if (!editing) chip.addEventListener('click', () => chartEnv.onSelectRequest(item.id));
      auxBar.append(chip);
    }
    footer.append(auxBar);
  }
  if (statusNotices.length)
    footer.append(node('p', statusNotices.join(t('', ' ')), 'muted chart-notice'));
  const help = node('details', undefined, 'inline-help');
  help.append(
    node('summary', t('图表与操作说明', 'Chart & Controls Guide')),
    node(
      'p',
      metric === 'cache'
        ? hasHistory
          ? t(
              '按住鼠标拖动图表可放大选中范围。显示 pi 历史和代理请求的缓存命中率；无法确定是否重复的记录可能重复显示。紫色实线与紫色圆点表示缓存数据未知，不代表实际数值；双击或 Ctrl+Enter 查看代理请求圆点对应快照，聚焦历史圆点按 Enter 定位 pi 历史。',
              'Drag across the chart to zoom in. Shows cache hit rate across Pi history and proxy requests; unconfirmed duplicates may appear twice. Purple lines and dots indicate unknown cache data, not actual values. Double-click or press Ctrl+Enter on a proxy dot to inspect its snapshot; focus a history dot and press Enter to jump to Pi history.',
            )
          : t(
              '按住鼠标拖动图表可放大选中范围。折线连接缓存命中率；紫色实线与紫色圆点表示缓存数据未知，不代表实际数值。命中率比上一次低 5 个百分点以上记为掉点（暖色实心点 + 同色虚线指向 0%）。点击或按 Enter 查看请求，双击或 Ctrl+Enter 定位该请求的上下文；残缺记录的圆点用虚线边框。',
              'Drag across the chart to zoom in. The line plots cache hit rate; purple lines and dots indicate unknown cache data, not actual values. Drops of 5+ percentage points from the previous request are highlighted (warm dot + dashed line to 0%). Click or press Enter to view a request, double-click or press Ctrl+Enter to jump to its context; incomplete records have dashed dot outlines.',
            )
        : t(
            '每点为该次请求的输入 token（含缓存，不含输出）；浅绿色填充为其中缓存命中的部分，按同一纵轴比例绘制；浅紫色填充表示该段缓存数据未知；紫色实线与紫色圆点表示缺少输入数据，不代表缺失处的实际数值。两张图的拖选范围同步；代理圆点可点击或按 Enter 查看请求、双击或 Ctrl+Enter 定位上下文，历史圆点可双击或聚焦后按 Enter 定位。',
            'Each point shows input tokens for that request (including cache, excluding output). Light green shading shows cached tokens on the same Y-axis; light purple shading indicates unknown cache data; purple lines and dots mark missing input data, not actual values. Zoom range stays synced across both charts. Click or press Enter on a proxy dot to view the request, double-click or press Ctrl+Enter to jump to context; double-click or focus and press Enter on a history dot to jump.',
          ),
      'muted chart-hint',
    ),
  );
  footer.append(help);
  section.append(footer);
  return measured;
}

export function initChartListeners(): void {
  if (typeof window === 'undefined') return;
  window.addEventListener(
    'scroll',
    () => {
      for (const hide of chartHoverDismissers.values()) hide();
    },
    { passive: true },
  );
  // Keep the plot as wide as its column when the window is resized; one frame of drag = one redraw.
  let resizeFrame: number | undefined;
  const redrawOnResize = () => {
    if (chartEnv.getSessionContext().sessionId === null) chartEnv.onRenderHomeOverview();
    else renderChart();
  };
  window.addEventListener('resize', () => {
    if (typeof requestAnimationFrame !== 'function') {
      redrawOnResize();
      return;
    }
    if (resizeFrame !== undefined) cancelAnimationFrame(resizeFrame);
    resizeFrame = requestAnimationFrame(() => {
      resizeFrame = undefined;
      redrawOnResize();
    });
  });
}
