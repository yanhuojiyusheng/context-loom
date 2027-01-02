import { api, confirmDialog, showToast } from './dom.js';
import {
  allFilterKey,
  formatSessionModelLabel,
  trashRetentionDays,
  workspaceFilterLabel,
} from './format.js';
import {
  agentFilterLabel,
  applyPendingDuplicateGroups,
  applyPendingHomeDeletes,
  duplicateCollapseStats,
  duplicateGroupStats,
  duplicatePendingCounts,
  pendingKindsFor,
} from './home-filters.js';
import {
  CLI_PURGE_AGENT_SPEC_MAP,
  CLI_PURGE_AGENT_SPECS,
  getAgentTotal,
  homeEnv,
  homeState,
  homeUi,
  LOCAL_ARCHIVE_AGENT_IDS,
  type LocalArchiveAgentId,
  quickFilterSpec,
} from './home-state.js';
import { displayModel, displayProvider, t } from './i18n.js';
import { refreshPi } from './pi-views.js';
import type {
  ConfirmDialogOption,
  ConfirmDialogStep,
  ConfirmDialogStepInput,
  HomeSessionDeleteKind,
} from './types.js';

export interface HomeActionCallbacks {
  renderHomeList: () => void;
  syncHomeViewControls: () => void;
  syncHomeSelectionControls: () => void;
}

export async function deleteSelectedHomeSessions(callbacks: HomeActionCallbacks): Promise<void> {
  if (homeUi.homeSessionActionPending) return;
  // 冻结打开确认框时的筛选范围，避免确认期间搜索防抖或筛选变化扩大提交范围。
  const scope = {
    view: homeUi.homeView,
    query: homeUi.sessionQuery,
    workspace: homeUi.sessionWorkspace,
    model: homeUi.sessionModelFilter,
    provider: homeUi.sessionProviderFilter,
    quickFilter: homeUi.sessionQuickFilter,
    agent: homeUi.sessionAgentFilter,
  };
  const isTrashPurge = scope.view === 'trash';
  const isOlderDuplicatesAll =
    !isTrashPurge &&
    scope.quickFilter === 'duplicates' &&
    homeUi.selectOlderDuplicatesMatching &&
    homeUi.homeOlderDuplicateTotal > 0;
  const allTotal = isOlderDuplicatesAll
    ? homeUi.homeOlderDuplicateTotal
    : Math.max(homeUi.homeSelectableTotal, homeUi.homeSelectableEntries.length);
  const isAllMatching = isOlderDuplicatesAll || (homeUi.selectAllMatching && allTotal > 0);
  const chosen = [...homeUi.selectedHomeSessions.values()];
  const count = isAllMatching ? allTotal : chosen.length;
  if (!count) return;
  const activeAgentTotals = isOlderDuplicatesAll
    ? homeUi.homeOlderDuplicateAgentTotals
    : homeUi.homeSelectableAgentTotals;
  const activePiTotal = getAgentTotal(activeAgentTotals, 'pi');
  const allBreakdown = isOlderDuplicatesAll
    ? activePiTotal !== null && homeUi.homeOlderDuplicateLoomTotal !== null
      ? { piCount: activePiTotal, loomOnlyCount: homeUi.homeOlderDuplicateLoomTotal }
      : null
    : isAllMatching && activePiTotal !== null && homeUi.homeSelectableLoomTotal !== null
      ? { piCount: activePiTotal, loomOnlyCount: homeUi.homeSelectableLoomTotal }
      : null;
  const availablePiCount = isAllMatching
    ? (allBreakdown?.piCount ?? null)
    : chosen.filter((item) => item.hasPiHistory).length;
  const selectedLocalAgentCounts: Record<LocalArchiveAgentId, number> = {
    dsh: 0,
    hermes: 0,
    opencode: 0,
    codex: 0,
    openclaw: 0,
    antigravity: 0,
  };
  for (const agent of LOCAL_ARCHIVE_AGENT_IDS) {
    if (isAllMatching) {
      selectedLocalAgentCounts[agent] = getAgentTotal(activeAgentTotals, agent) ?? 0;
    } else if (agent === 'dsh') {
      selectedLocalAgentCounts.dsh = chosen.filter(
        (item) =>
          item.hasDshHistory === true &&
          CLI_PURGE_AGENT_SPECS.every((spec) => !item.localAgentHistory?.[spec.id]),
      ).length;
    } else {
      selectedLocalAgentCounts[agent] = chosen.filter(
        (item) => item.localAgentHistory?.[agent] === true,
      ).length;
    }
  }
  const hasAllLocalCounts = LOCAL_ARCHIVE_AGENT_IDS.some(
    (agent) => getAgentTotal(activeAgentTotals, agent) !== null,
  );
  const availableDshCount = isAllMatching
    ? hasAllLocalCounts
      ? LOCAL_ARCHIVE_AGENT_IDS.reduce((sum, agent) => sum + selectedLocalAgentCounts[agent], 0)
      : null
    : chosen.filter((item) => item.hasDshHistory === true).length;
  const availableLoomCount = isAllMatching
    ? (allBreakdown?.loomOnlyCount ?? null)
    : chosen.length - (availablePiCount ?? 0);
  const showCategoryOptions =
    (availablePiCount !== null &&
      availableLoomCount !== null &&
      availablePiCount > 0 &&
      availableLoomCount > 0) ||
    (isAllMatching && allBreakdown === null);
  const categoryChoice = { loom: true, pi: true };
  let archivePiFiles = false;
  let archiveDshFiles = false;
  const displayedModelLabel = scope.model
    ? formatSessionModelLabel(displayModel(scope.model), displayProvider(scope.provider))
    : '';
  const activeSpec = scope.view === 'active' ? quickFilterSpec(scope.quickFilter) : undefined;
  const displayedAgentLabel = scope.agent ? agentFilterLabel(scope.agent) : '';
  const filterScopeText = [
    scope.workspace ? `路径「${workspaceFilterLabel(scope.workspace)}」中` : '',
    displayedAgentLabel ? `来自「${displayedAgentLabel}」的` : '',
    displayedModelLabel ? `使用过模型「${displayedModelLabel}」的` : '',
    scope.query ? `匹配「${scope.query}」的` : '',
    isOlderDuplicatesAll
      ? '重复标题中保留最新后的旧'
      : activeSpec && activeSpec.key !== 'duplicates'
        ? activeSpec.scopeZh
        : '',
  ].join('');
  const filterScopePartsEn = [
    scope.workspace ? `in workspace "${workspaceFilterLabel(scope.workspace)}"` : '',
    displayedAgentLabel ? `from ${displayedAgentLabel}` : '',
    displayedModelLabel ? `using model "${displayedModelLabel}"` : '',
    scope.query ? `matching "${scope.query}"` : '',
    isOlderDuplicatesAll
      ? '(older duplicates, keeping latest per title)'
      : activeSpec && activeSpec.key !== 'duplicates'
        ? activeSpec.scopeEn
        : '',
  ].filter(Boolean);
  const filterScopeSuffixEn = filterScopePartsEn.length ? ` ${filterScopePartsEn.join(' ')}` : '';
  const resolveCategoryState = () => {
    const includeLoom = showCategoryOptions
      ? categoryChoice.loom
      : availableLoomCount === null
        ? true
        : availableLoomCount > 0;
    const includePi = showCategoryOptions
      ? categoryChoice.pi
      : availablePiCount === null
        ? true
        : availablePiCount > 0;
    const kind: HomeSessionDeleteKind | null = !showCategoryOptions
      ? 'all'
      : includeLoom && includePi
        ? 'all'
        : includeLoom
          ? 'loom'
          : includePi
            ? 'pi'
            : null;
    const selectedLoomCount = includeLoom ? availableLoomCount : 0;
    const selectedPiCount = includePi ? availablePiCount : 0;
    const selectedCount =
      kind === null
        ? 0
        : kind === 'all'
          ? count
          : kind === 'loom'
            ? availableLoomCount
            : availablePiCount;
    return {
      includeLoom,
      includePi,
      kind,
      selectedLoomCount,
      selectedPiCount,
      selectedCount,
    };
  };
  const buildBreakdownSuffix = (kind: HomeSessionDeleteKind | null) =>
    kind === 'all' && allBreakdown
      ? t(
          `（含 Pi 历史 ${allBreakdown.piCount} 条，Loom 独占 ${allBreakdown.loomOnlyCount} 条）`,
          ` (${allBreakdown.piCount} with Pi history, ${allBreakdown.loomOnlyCount} Loom-only)`,
        )
      : '';
  const buildTargetPhrase = (kind: HomeSessionDeleteKind, selectedCount: number | null) => {
    if (isAllMatching) {
      if (kind === 'all') {
        return t(
          `${filterScopeText}全部 ${count} 个会话`,
          `all ${count} ${count === 1 ? 'session' : 'sessions'}${filterScopeSuffixEn}`,
        );
      }
      const kindLabelZh = kind === 'loom' ? 'Loom 独占会话' : '含 Pi 历史会话';
      const kindLabelEn =
        kind === 'loom'
          ? selectedCount === 1
            ? 'Loom-only session'
            : 'Loom-only sessions'
          : selectedCount === 1
            ? 'session with Pi history'
            : 'sessions with Pi history';
      return t(
        `${filterScopeText}${selectedCount !== null ? ` ${selectedCount} 个` : '所有'}${kindLabelZh}`,
        `${selectedCount !== null ? `${selectedCount} ` : 'all '}${kindLabelEn}${filterScopeSuffixEn}`,
      );
    }
    if (kind === 'all') {
      return isTrashPurge
        ? t(
            `选中的 ${count} 个回收站会话`,
            `${count} selected trashed ${count === 1 ? 'session' : 'sessions'}`,
          )
        : t(`选中的 ${count} 个会话`, `${count} selected ${count === 1 ? 'session' : 'sessions'}`);
    }
    const kindLabelZh = kind === 'loom' ? 'Loom 独占会话' : '含 Pi 历史会话';
    const n = selectedCount ?? 0;
    const kindLabelEn =
      kind === 'loom'
        ? n === 1
          ? 'Loom-only session'
          : 'Loom-only sessions'
        : n === 1
          ? 'session with Pi history'
          : 'sessions with Pi history';
    return t(`选中的 ${n} 个${kindLabelZh}`, `${n} selected ${kindLabelEn}`);
  };
  const buildFirstStep = (): ConfirmDialogStep => {
    const state = resolveCategoryState();
    const optionFields = showCategoryOptions
      ? {
          optionsTitle: isTrashPurge
            ? t('按类型选择要永久清空的会话', 'Select session types to permanently purge')
            : t('按类型选择要移入回收站的会话', 'Select session types to move to Trash'),
          options: [
            {
              id: 'loom',
              label: t('Loom 独占会话', 'Loom-only sessions'),
              count: availableLoomCount,
              checked: categoryChoice.loom,
            },
            {
              id: 'pi',
              label: t('含 Pi 历史会话', 'Sessions with Pi history'),
              count: availablePiCount,
              checked: categoryChoice.pi,
            },
          ] as ConfirmDialogOption[],
          onOptionToggle: (id: string, checked: boolean) => {
            if (id === 'loom') categoryChoice.loom = checked;
            else if (id === 'pi') categoryChoice.pi = checked;
          },
        }
      : {};
    if (state.kind === null) {
      return {
        title: isTrashPurge
          ? t('永久清空回收站', 'Permanently Purge Trash')
          : t('移入回收站', 'Move to Trash'),
        message: isTrashPurge
          ? t(
              '请至少勾选一种要永久清空的会话类型。',
              'Please select at least one session type to permanently purge.',
            )
          : t(
              '请至少勾选一种要移入回收站的会话类型。',
              'Please select at least one session type to move to Trash.',
            ),
        ...optionFields,
        confirmLabel: isAllMatching
          ? t('下一步', 'Next')
          : isTrashPurge
            ? t('永久清空', 'Purge Permanently')
            : t('移入回收站', 'Move to Trash'),
        confirmDisabled: true,
        tone: 'danger',
      };
    }
    const details: string[] = [];
    if (isTrashPurge) {
      if (state.includeLoom) {
        details.push(
          state.selectedLoomCount !== null
            ? t(
                `${state.selectedLoomCount} 个 Loom 独占会话的数据将被永久删除，无法恢复。`,
                `Data for ${state.selectedLoomCount} Loom-only ${state.selectedLoomCount === 1 ? 'session' : 'sessions'} will be permanently deleted and cannot be recovered.`,
              )
            : t(
                'Loom 独占会话的数据将被永久删除，无法恢复。',
                'Data for Loom-only sessions will be permanently deleted and cannot be recovered.',
              ),
        );
      }
      if (state.includePi) {
        details.push(
          state.selectedPiCount !== null
            ? t(
                `${state.selectedPiCount} 个含 Pi 历史的会话将从回收站永久移除（若已托管 Pi 会话文件，将一并永久删除；未托管的磁盘原文件不受影响）。`,
                `${state.selectedPiCount} ${state.selectedPiCount === 1 ? 'session' : 'sessions'} with Pi history will be permanently removed from Trash (any archived Pi files in Loom Trash will also be deleted; untouched original Pi files on disk remain intact).`,
              )
            : t(
                '含 Pi 历史的会话将从回收站永久移除（若已托管 Pi 会话文件，将一并永久删除；未托管的磁盘原文件不受影响）。',
                'Sessions with Pi history will be permanently removed from Trash (any archived Pi files in Loom Trash will also be deleted; untouched original Pi files on disk remain intact).',
              ),
        );
      }
      details.push(
        t(
          '汇总页中的历史费用统计将继续永久保留。',
          'Historical cost totals in the overview will continue to be preserved permanently.',
        ),
      );
      const prefix = isAllMatching ? '回收站中' : '';
      return {
        title: t('永久清空回收站', 'Permanently Purge Trash'),
        message: t(
          `确定永久清空${prefix}${buildTargetPhrase(state.kind, state.selectedCount)}？${buildBreakdownSuffix(state.kind)}`,
          `Permanently purge ${buildTargetPhrase(state.kind, state.selectedCount)}${isAllMatching ? ' from Trash' : ''}?${buildBreakdownSuffix(state.kind)}`,
        ),
        ...optionFields,
        details,
        confirmLabel: isAllMatching ? t('下一步', 'Next') : t('永久清空', 'Purge Permanently'),
        tone: 'danger',
      };
    }
    if (state.includeLoom) {
      details.push(
        state.selectedLoomCount !== null
          ? isAllMatching
            ? t(
                `${state.selectedLoomCount} 个 Loom 独占会话将在回收站保留 ${trashRetentionDays} 天，期间可双击恢复，到期后自动彻底清理。`,
                `${state.selectedLoomCount} Loom-only ${state.selectedLoomCount === 1 ? 'session' : 'sessions'} will stay in Trash for ${trashRetentionDays} days (double-click to restore) before automatic permanent cleanup.`,
              )
            : t(
                `${state.selectedLoomCount} 个 Loom 独占会话将移入回收站保留 ${trashRetentionDays} 天，期间可双击恢复，到期自动清理。`,
                `${state.selectedLoomCount} Loom-only ${state.selectedLoomCount === 1 ? 'session' : 'sessions'} will be moved to Trash for ${trashRetentionDays} days (double-click to restore) before automatic cleanup.`,
              )
          : t(
              `Loom 独占会话将在回收站保留 ${trashRetentionDays} 天，期间可双击恢复，到期后自动彻底清理。`,
              `Loom-only sessions will stay in Trash for ${trashRetentionDays} days (double-click to restore) before automatic permanent cleanup.`,
            ),
      );
    }
    if (state.includePi) {
      if (archivePiFiles) {
        details.push(
          state.selectedPiCount !== null
            ? t(
                `${state.selectedPiCount} 个含 Pi 历史的会话将把原始 .jsonl 文件压缩转存到 Loom 回收站并从 Pi 目录移走，${trashRetentionDays} 天内可在回收站双击原位恢复，到期自动彻底清理。`,
                `Original .jsonl files for ${state.selectedPiCount} ${state.selectedPiCount === 1 ? 'session' : 'sessions'} with Pi history will be archived into Loom Trash and removed from Pi's directory; double-click in Trash within ${trashRetentionDays} days to restore in place.`,
              )
            : t(
                `含 Pi 历史的会话将把原始 .jsonl 文件压缩转存到 Loom 回收站并从 Pi 目录移走，${trashRetentionDays} 天内可在回收站双击原位恢复，到期自动彻底清理。`,
                `Original .jsonl files for sessions with Pi history will be archived into Loom Trash and removed from Pi's directory; double-click in Trash within ${trashRetentionDays} days to restore in place.`,
              ),
        );
        details.push(
          t(
            '正在 Pi 进程中运行的会话会被自动拦截并提示无法删除，请先关闭或切换该会话。',
            'Sessions currently open in a running Pi process are automatically blocked from deletion; close or switch away from them in Pi first.',
          ),
        );
      } else {
        details.push(
          state.selectedPiCount !== null
            ? t(
                `${state.selectedPiCount} 个含 Pi 历史的会话将清除 Loom 本地存储（不删除磁盘 Pi 历史文件），${trashRetentionDays} 天内可双击从 Pi 历史恢复。`,
                `${state.selectedPiCount} ${state.selectedPiCount === 1 ? 'session' : 'sessions'} with Pi history will clear local Loom storage (Pi history files on disk remain intact); double-click within ${trashRetentionDays} days to restore from Pi history.`,
              )
            : t(
                `含 Pi 历史的会话将清除 Loom 本地存储（不删除磁盘 Pi 历史文件），${trashRetentionDays} 天内可双击从 Pi 历史恢复。`,
                `Sessions with Pi history will clear local Loom storage (Pi history files on disk remain intact); double-click within ${trashRetentionDays} days to restore from Pi history.`,
              ),
        );
      }
    }
    const hasArchivableDsh =
      !isTrashPurge && state.includeLoom && availableDshCount !== null && availableDshCount > 0;
    const hasArchivablePi = !isTrashPurge && state.includePi;
    const activeLocalAgents = LOCAL_ARCHIVE_AGENT_IDS.filter(
      (agent) => selectedLocalAgentCounts[agent] > 0,
    );
    const isDshOnlyLocal = CLI_PURGE_AGENT_SPECS.every(
      (spec) => selectedLocalAgentCounts[spec.id] === 0,
    );
    const soleLocalAgent = activeLocalAgents.length === 1 ? activeLocalAgents[0] : undefined;
    const soleCliAgentSpec =
      !isDshOnlyLocal && soleLocalAgent ? CLI_PURGE_AGENT_SPEC_MAP.get(soleLocalAgent) : undefined;
    const soleCliAgentCount = soleCliAgentSpec ? selectedLocalAgentCounts[soleCliAgentSpec.id] : 0;
    if (hasArchivableDsh && archiveDshFiles) {
      if (isDshOnlyLocal) {
        details.push(
          t(
            `${availableDshCount} 个 DSH 本地会话目录将压缩转存到 Loom 回收站并从 DSH 目录移走，${trashRetentionDays} 天内可在回收站双击原位恢复，到期自动彻底清理。`,
            `Local DSH session directories for ${availableDshCount} ${availableDshCount === 1 ? 'session' : 'sessions'} will be archived into Loom Trash and removed from DSH's directory; double-click in Trash within ${trashRetentionDays} days to restore in place.`,
          ),
        );
        details.push(
          t(
            '正在 DSH 进程中运行的会话会被自动拦截并提示无法删除，请先关闭该会话。',
            'Sessions currently active in a running DSH process are automatically blocked from deletion; close them in DSH first.',
          ),
        );
      } else if (soleCliAgentSpec) {
        details.push(
          t(
            `${soleCliAgentCount} 个 ${soleCliAgentSpec.displayName} 会话将在彻底清空回收站或 ${trashRetentionDays} 天到期时通过官方 ${soleCliAgentSpec.cliCommand} 命令同步删除，期间可在回收站无损恢复。`,
            `${soleCliAgentCount} ${soleCliAgentSpec.displayName} ${soleCliAgentCount === 1 ? 'session' : 'sessions'} will be deleted via the official ${soleCliAgentSpec.cliCommand} CLI when permanently purged or after ${trashRetentionDays} days; restore losslessly from Trash until then.`,
          ),
        );
        details.push(t(soleCliAgentSpec.detailSecondZh, soleCliAgentSpec.detailSecondEn));
      } else {
        details.push(
          t(
            `${availableDshCount} 个本地 Agent 会话将联动清理：DSH 目录将压缩转存到回收站（${trashRetentionDays} 天内可原位恢复）；Hermes / OpenCode / Codex / OpenClaw / Antigravity 会话将在彻底清空回收站或 ${trashRetentionDays} 天到期时通过各自官方 CLI 同步删除。`,
            `${availableDshCount} local agent ${availableDshCount === 1 ? 'session' : 'sessions'} will also be cleaned: DSH directories are archived into Trash (restorable in place for ${trashRetentionDays} days); Hermes / OpenCode / Codex / OpenClaw / Antigravity sessions are deleted via their official CLIs when permanently purged or after ${trashRetentionDays} days.`,
          ),
        );
        details.push(
          t(
            '正在运行中的会话会被自动拦截并提示无法删除，请先关闭该会话。',
            'Sessions currently active in a running agent process are automatically blocked from deletion; close them first.',
          ),
        );
      }
    }
    const extraOption =
      hasArchivablePi && hasArchivableDsh
        ? {
            id: 'archive-pi-files',
            label: isDshOnlyLocal
              ? t(
                  '同时移走 Pi / DSH 本地会话文件（转存至 Loom 回收站，7 天内可原位恢复）',
                  'Also move local Pi / DSH session files into Loom Trash (restorable in place for 7 days)',
                )
              : t(
                  '同时清理 Pi 及本地 Agent 会话（7 天内可在回收站恢复）',
                  'Also delete local Pi and agent sessions (restorable from Trash for 7 days)',
                ),
            hint: isDshOnlyLocal
              ? t(
                  '正在 Pi 或 DSH 进程中运行的会话会被直接拦截并提示无法删除。',
                  'Sessions currently active in a running Pi or DSH process will be blocked automatically.',
                )
              : t(
                  '正在运行中的会话会被拦截；Hermes / OpenCode / Codex / OpenClaw / Antigravity 会话在彻底清空回收站或到期时调用官方 CLI 删除。',
                  'Active sessions are blocked; Hermes / OpenCode / Codex / OpenClaw / Antigravity sessions are deleted via their official CLI on permanent purge or expiry.',
                ),
            checked: archivePiFiles || archiveDshFiles,
            onToggle: (checked: boolean) => {
              archivePiFiles = checked;
              archiveDshFiles = checked;
            },
          }
        : hasArchivablePi
          ? {
              id: 'archive-pi-files',
              label: t(
                '同时移走 Pi 本地会话文件（转存至 Loom 回收站，7 天内可原位恢复）',
                'Also move local Pi session files into Loom Trash (restorable in place for 7 days)',
              ),
              hint: t(
                '正在 Pi 进程中运行的会话会被直接拦截并提示无法删除。',
                'Sessions currently active in a running Pi process will be blocked automatically.',
              ),
              checked: archivePiFiles,
              onToggle: (checked: boolean) => {
                archivePiFiles = checked;
              },
            }
          : hasArchivableDsh
            ? {
                id: 'archive-dsh-files',
                label: isDshOnlyLocal
                  ? t(
                      '同时移走 DSH 本地会话目录（转存至 Loom 回收站，7 天内可原位恢复）',
                      'Also move local DSH session directories into Loom Trash (restorable in place for 7 days)',
                    )
                  : soleCliAgentSpec
                    ? t(
                        `同时在彻底清空回收站时同步删除 ${soleCliAgentSpec.optionLabelTargetZh}（7 天内可恢复）`,
                        `Also delete ${soleCliAgentSpec.optionLabelTargetEn} via ${soleCliAgentSpec.cliLabel} on permanent Trash purge (restorable for 7 days)`,
                      )
                    : t(
                        '同时清理 DSH / Hermes / OpenCode / Codex / OpenClaw / Antigravity 本地会话（7 天内可在回收站恢复）',
                        'Also delete local DSH / Hermes / OpenCode / Codex / OpenClaw / Antigravity sessions (restorable from Trash for 7 days)',
                      ),
                hint: isDshOnlyLocal
                  ? t(
                      '正在 DSH 进程中运行的会话会被直接拦截并提示无法删除。',
                      'Sessions currently active in a running DSH process will be blocked automatically.',
                    )
                  : soleCliAgentSpec
                    ? t(soleCliAgentSpec.optionHintZh, soleCliAgentSpec.optionHintEn)
                    : t(
                        'DSH 目录将托管至回收站；Hermes / OpenCode / Codex / OpenClaw / Antigravity 会话在彻底清空回收站或 7 天到期时调用官方 CLI 删除。',
                        'DSH directories are archived in Trash; Hermes / OpenCode / Codex / OpenClaw / Antigravity sessions are deleted via their official CLI on permanent purge or 7-day expiry.',
                      ),
                checked: archiveDshFiles,
                onToggle: (checked: boolean) => {
                  archiveDshFiles = checked;
                },
              }
            : undefined;
    return {
      title: t('移入回收站', 'Move to Trash'),
      message: t(
        `确定将${buildTargetPhrase(state.kind, state.selectedCount)}移入回收站？${buildBreakdownSuffix(state.kind)}`,
        `Move ${buildTargetPhrase(state.kind, state.selectedCount)} to Trash?${buildBreakdownSuffix(state.kind)}`,
      ),
      ...optionFields,
      ...(extraOption ? { extraOption } : {}),
      details,
      confirmLabel: isAllMatching ? t('下一步', 'Next') : t('移入回收站', 'Move to Trash'),
      tone: 'danger',
    };
  };
  const steps: ConfirmDialogStepInput[] = [buildFirstStep];
  if (isAllMatching) {
    steps.push(() => {
      const state = resolveCategoryState();
      const kind = state.kind ?? 'all';
      return isTrashPurge
        ? {
            title: t('再次确认永久清空', 'Confirm Permanent Purge'),
            message: t(
              `此操作不可恢复，确定永久清空回收站中${buildTargetPhrase(kind, state.selectedCount)}吗？${buildBreakdownSuffix(kind)}`,
              `This cannot be undone. Permanently purge ${buildTargetPhrase(kind, state.selectedCount)} from Trash?${buildBreakdownSuffix(kind)}`,
            ),
            confirmLabel: t('确认永久清空', 'Confirm Purge'),
            tone: 'danger',
          }
        : {
            title: t('再次确认移入回收站', 'Confirm Move to Trash'),
            message: t(
              `确定要将${buildTargetPhrase(kind, state.selectedCount)}移入回收站吗？${buildBreakdownSuffix(kind)}`,
              `Move ${buildTargetPhrase(kind, state.selectedCount)} to Trash?${buildBreakdownSuffix(kind)}`,
            ),
            confirmLabel: t('确认移入回收站', 'Confirm Move to Trash'),
            tone: 'danger',
          };
    });
  }
  if (!(await confirmDialog(steps))) return;
  const finalState = resolveCategoryState();
  if (finalState.kind === null) return;
  const selectedKind = finalState.kind;
  const targetChosen = isAllMatching
    ? []
    : chosen.filter((item) => (item.hasPiHistory ? finalState.includePi : finalState.includeLoom));
  if (!isAllMatching && !targetChosen.length) return;
  const expiresAt = new Date(Date.now() + trashRetentionDays * 86_400_000).toISOString();
  const activeQuery = scope.query;
  const activeWorkspace = scope.workspace;
  const activeModel = scope.model;
  const activeProvider = scope.provider;
  const activeAgent = scope.agent;
  const activeDeleteFilter = isOlderDuplicatesAll
    ? 'duplicates_older'
    : scope.view === 'active' && scope.quickFilter !== '' && scope.quickFilter !== 'duplicates'
      ? scope.quickFilter
      : '';
  const filterKey = allFilterKey(
    activeQuery,
    activeWorkspace,
    activeModel,
    activeProvider,
    activeDeleteFilter,
    activeAgent,
  );
  homeUi.selectAllMatching = false;
  homeUi.selectOlderDuplicatesMatching = false;
  homeUi.selectedHomeSessions.clear();
  const pendingPurgeOp =
    isTrashPurge && isAllMatching
      ? { filterKey, kind: selectedKind, count: finalState.selectedCount }
      : null;
  const pendingDeleteOp =
    !isTrashPurge && isAllMatching ? { filterKey, kind: selectedKind, expiresAt } : null;
  if (isTrashPurge) {
    if (pendingPurgeOp) {
      homeUi.pendingPurgeAllOps.push(pendingPurgeOp);
    } else {
      for (const item of targetChosen) {
        homeUi.pendingTrashPurges.set(item.key, { trashKind: item.hasPiHistory ? 'pi' : 'loom' });
      }
    }
  } else if (pendingDeleteOp) {
    homeUi.pendingDeleteAllOps.push(pendingDeleteOp);
  } else {
    for (const item of targetChosen) {
      homeUi.pendingHomeDeletes.set(item.key, {
        trashKind: item.hasPiHistory ? 'pi' : 'loom',
        expiresAt,
      });
    }
  }
  if (homeState.rows !== undefined) {
    const renderedView = homeUi.homeRenderedView;
    const renderedQuickFilter = homeUi.homeRenderedQuickFilter;
    const renderedQuery = homeUi.homeRenderedQuery;
    const renderedWorkspace = homeUi.homeRenderedWorkspace;
    const renderedModel = homeUi.homeRenderedModel;
    const renderedProvider = homeUi.homeRenderedProvider;
    const renderedAgent = homeUi.homeRenderedAgent;
    if (renderedView === 'active' && renderedQuickFilter === 'duplicates') {
      const before = homeUi.homeDuplicateGroups;
      const filtered = applyPendingDuplicateGroups(
        before,
        renderedQuery,
        renderedWorkspace,
        renderedModel,
        renderedProvider,
        renderedAgent,
      );
      const beforeStats = duplicateGroupStats(before);
      const afterStats = duplicateGroupStats(filtered.groups);
      const beforeCollapse = duplicateCollapseStats(before);
      const afterCollapse = duplicateCollapseStats(filtered.groups);
      homeUi.homeDuplicateGroups = filtered.groups;
      homeState.rows = filtered.groups.flatMap((group) => group.rows);
      const duplicateFilterKey = allFilterKey(
        renderedQuery,
        renderedWorkspace,
        renderedModel,
        renderedProvider,
        'duplicates_older',
        renderedAgent,
      );
      const pendingDeleting = pendingKindsFor(homeUi.pendingDeleteAllOps, duplicateFilterKey);
      const counts = duplicatePendingCounts({
        groupTotal: homeUi.homeSessionTotal,
        sessionTotal: homeUi.homeDuplicateSessionTotal,
        olderTotal: homeUi.homeOlderDuplicateTotal,
        olderPiTotal: getAgentTotal(homeUi.homeOlderDuplicateAgentTotals, 'pi'),
        olderLoomTotal: homeUi.homeOlderDuplicateLoomTotal,
        olderDuplicatePiOnlyGroupTotal: homeUi.homeOlderDuplicatePiOnlyGroupTotal,
        olderDuplicatePiOnlyNewestPiTotal: homeUi.homeOlderDuplicatePiOnlyNewestPiTotal,
        olderDuplicateLoomOnlyGroupTotal: homeUi.homeOlderDuplicateLoomOnlyGroupTotal,
        olderDuplicateLoomOnlyNewestPiTotal: homeUi.homeOlderDuplicateLoomOnlyNewestPiTotal,
        selectableTotal: homeUi.homeSelectableTotal,
        selectablePiTotal: getAgentTotal(homeUi.homeSelectableAgentTotals, 'pi'),
        selectableLoomTotal: homeUi.homeSelectableLoomTotal,
        trashTotal: homeUi.homeTrashTotal,
        trashFilterKey: allFilterKey(
          renderedQuery,
          renderedWorkspace,
          renderedModel,
          renderedProvider,
          '',
          renderedAgent,
        ),
        deleting: pendingDeleting,
        deletingAllOlder: filtered.deletingAllOlder,
        pageDelta: {
          groups: Math.max(0, beforeStats.groups - afterStats.groups),
          sessions: Math.max(0, beforeStats.sessions - afterStats.sessions),
          older: Math.max(0, beforeStats.older - afterStats.older),
          olderPi: Math.max(0, beforeStats.olderPi - afterStats.olderPi),
          olderLoom: Math.max(0, beforeStats.olderLoom - afterStats.olderLoom),
          pi: Math.max(0, beforeStats.pi - afterStats.pi),
          loom: Math.max(0, beforeStats.loom - afterStats.loom),
        },
        pageRemovedTotal: filtered.removed.total,
        extraSingleDelta: filtered.extraSingleDelta,
      });
      homeUi.homeSessionTotal = counts.groupTotal;
      homeUi.homeDuplicateSessionTotal = counts.sessionTotal;
      homeUi.homeOlderDuplicateTotal = counts.olderTotal;
      homeUi.homeOlderDuplicateAgentTotals = {
        ...homeUi.homeOlderDuplicateAgentTotals,
        pi: counts.olderPiTotal,
      };
      homeUi.homeOlderDuplicateLoomTotal = counts.olderLoomTotal;
      homeUi.homeOlderDuplicatePiOnlyGroupTotal = pendingDeleting.pi
        ? 0
        : Math.max(
            0,
            homeUi.homeOlderDuplicatePiOnlyGroupTotal -
              (beforeCollapse.piOnlyGroups - afterCollapse.piOnlyGroups),
          );
      homeUi.homeOlderDuplicatePiOnlyNewestPiTotal = pendingDeleting.pi
        ? 0
        : Math.max(
            0,
            homeUi.homeOlderDuplicatePiOnlyNewestPiTotal -
              (beforeCollapse.piOnlyNewestPi - afterCollapse.piOnlyNewestPi),
          );
      homeUi.homeOlderDuplicateLoomOnlyGroupTotal = pendingDeleting.loom
        ? 0
        : Math.max(
            0,
            homeUi.homeOlderDuplicateLoomOnlyGroupTotal -
              (beforeCollapse.loomOnlyGroups - afterCollapse.loomOnlyGroups),
          );
      homeUi.homeOlderDuplicateLoomOnlyNewestPiTotal = pendingDeleting.loom
        ? 0
        : Math.max(
            0,
            homeUi.homeOlderDuplicateLoomOnlyNewestPiTotal -
              (beforeCollapse.loomOnlyNewestPi - afterCollapse.loomOnlyNewestPi),
          );
      homeUi.homeSelectableTotal = counts.selectableTotal;
      homeUi.homeSelectableAgentTotals = {
        ...homeUi.homeSelectableAgentTotals,
        pi: counts.selectablePiTotal,
      };
      homeUi.homeSelectableLoomTotal = counts.selectableLoomTotal;
      homeUi.homeTrashTotal = counts.trashTotal;
      callbacks.renderHomeList();
    } else {
      const effective = applyPendingHomeDeletes(
        homeState.rows,
        homeUi.homeSessionTotal,
        homeUi.homeTrashTotal,
        homeUi.homeSelectableTotal,
        getAgentTotal(homeUi.homeSelectableAgentTotals, 'pi'),
        homeUi.homeSelectableLoomTotal,
        renderedQuery,
        renderedWorkspace,
        renderedView,
        renderedModel,
        renderedProvider,
        renderedView === 'active' ? renderedQuickFilter : '',
        renderedAgent,
      );
      homeState.rows = effective.rows;
      homeUi.homeSessionTotal = effective.total;
      homeUi.homeTrashTotal = effective.trashTotal;
      homeUi.homeSelectableTotal = effective.selectableTotal;
      homeUi.homeSelectableAgentTotals = {
        ...homeUi.homeSelectableAgentTotals,
        pi: effective.selectablePiTotal,
      };
      homeUi.homeSelectableLoomTotal = effective.selectableLoomTotal;
      callbacks.renderHomeList();
    }
  } else {
    callbacks.syncHomeViewControls();
    callbacks.syncHomeSelectionControls();
  }
  const shouldArchivePiFiles = !isTrashPurge && archivePiFiles && finalState.includePi;
  const shouldArchiveDshFiles =
    !isTrashPurge &&
    archiveDshFiles &&
    finalState.includeLoom &&
    availableDshCount !== null &&
    availableDshCount > 0;
  const maxBatchSize = isTrashPurge ? 200 : 100;
  const payloads: Array<Record<string, unknown>> = isAllMatching
    ? [
        {
          allMatching: true,
          query: activeQuery,
          ...(activeWorkspace ? { cwd: activeWorkspace } : {}),
          ...(selectedKind !== 'all' ? { kind: selectedKind } : {}),
          ...(activeModel ? { model: activeModel } : {}),
          ...(activeProvider ? { provider: activeProvider } : {}),
          ...(activeDeleteFilter ? { filter: activeDeleteFilter } : {}),
          ...(activeAgent ? { agent: activeAgent } : {}),
          ...(homeUi.sessionEnvFilter ? { env: homeUi.sessionEnvFilter } : {}),
          ...(shouldArchivePiFiles ? { archivePiFiles: true } : {}),
          ...(shouldArchiveDshFiles ? { archiveDshFiles: true, archiveLocalFiles: true } : {}),
        },
      ]
    : (() => {
        const chunks: Array<Record<string, unknown>> = [];
        for (let offset = 0; offset < targetChosen.length; offset += maxBatchSize) {
          chunks.push({
            sessions: targetChosen.slice(offset, offset + maxBatchSize).map((item) => ({
              key: item.key,
              sessionId: item.sessionId,
              sourceId: item.sourceId,
            })),
            ...(shouldArchivePiFiles ? { archivePiFiles: true } : {}),
            ...(shouldArchiveDshFiles ? { archiveDshFiles: true, archiveLocalFiles: true } : {}),
          });
        }
        return chunks;
      })();
  const batchKeys = isAllMatching ? [] : targetChosen.map((item) => item.key);
  const errorScope = isTrashPurge ? 'action:purge-sessions' : 'action:delete-sessions';
  const endpoint = isTrashPurge ? '/api/home/sessions/purge' : '/api/home/sessions/delete';
  homeUi.homeDeleteQueue = homeUi.homeDeleteQueue.then(async () => {
    try {
      const result: {
        ok: boolean;
        deleted: string[];
        purged: Array<string | { sessionId: string; sourceId: string }>;
        blocked: string[];
        activeBlocked: string[];
        archivedPiCount: number;
        archivedDshCount: number;
        piFileErrors: Array<{ sessionId: string; error: string }>;
        dshFileErrors: Array<{ sessionId: string; error: string }>;
        agentPurgeErrors: Array<{ agent: string; sessionId: string; error: string }>;
      } = {
        ok: true,
        deleted: [],
        purged: [],
        blocked: [],
        activeBlocked: [],
        archivedPiCount: 0,
        archivedDshCount: 0,
        piFileErrors: [],
        dshFileErrors: [],
        agentPurgeErrors: [],
      };
      for (const chunkPayload of payloads) {
        const part = await api<{
          ok: boolean;
          deleted?: string[];
          purged?: Array<string | { sessionId: string; sourceId: string }>;
          blocked?: string[];
          activeBlocked?: string[];
          archivedPiCount?: number;
          archivedDshCount?: number;
          piFileErrors?: Array<{ sessionId: string; error: string }>;
          dshFileErrors?: Array<{ sessionId: string; error: string }>;
          agentPurgeErrors?: Array<{ agent: string; sessionId: string; error: string }>;
        }>(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(chunkPayload),
        });
        if (part.deleted) result.deleted.push(...part.deleted);
        if (part.purged) result.purged.push(...part.purged);
        if (part.blocked) result.blocked.push(...part.blocked);
        if (part.activeBlocked) result.activeBlocked.push(...part.activeBlocked);
        if (typeof part.archivedPiCount === 'number')
          result.archivedPiCount += part.archivedPiCount;
        if (typeof part.archivedDshCount === 'number')
          result.archivedDshCount += part.archivedDshCount;
        if (part.piFileErrors) result.piFileErrors.push(...part.piFileErrors);
        if (part.dshFileErrors) result.dshFileErrors.push(...part.dshFileErrors);
        if (part.agentPurgeErrors) result.agentPurgeErrors.push(...part.agentPurgeErrors);
      }
      if (result.agentPurgeErrors?.length) {
        const firstReason = result.agentPurgeErrors[0]?.error ?? '';
        homeEnv.onShowError(
          new Error(
            t(
              `${result.agentPurgeErrors.length} 个本地 Agent 会话未能彻底删除，已保留在回收站中${firstReason ? `：${firstReason}` : '。'}`,
              `${result.agentPurgeErrors.length} local agent ${result.agentPurgeErrors.length === 1 ? 'session' : 'sessions'} could not be permanently deleted and remain in Trash${firstReason ? `: ${firstReason}` : '.'}`,
            ),
          ),
          errorScope,
        );
      } else if (result.piFileErrors?.length) {
        const firstReason = result.piFileErrors[0]?.error ?? '';
        homeEnv.onShowError(
          new Error(
            t(
              `${result.piFileErrors.length} 个 Pi 会话文件未能移入回收站${firstReason ? `：${firstReason}` : '。'}`,
              `${result.piFileErrors.length} Pi session ${result.piFileErrors.length === 1 ? 'file' : 'files'} could not be moved to Trash${firstReason ? `: ${firstReason}` : '.'}`,
            ),
          ),
          errorScope,
        );
      } else if (result.dshFileErrors?.length) {
        const firstReason = result.dshFileErrors[0]?.error ?? '';
        homeEnv.onShowError(
          new Error(
            t(
              `${result.dshFileErrors.length} 个 DSH 会话目录未能移入回收站${firstReason ? `：${firstReason}` : '。'}`,
              `${result.dshFileErrors.length} DSH session ${result.dshFileErrors.length === 1 ? 'directory' : 'directories'} could not be moved to Trash${firstReason ? `: ${firstReason}` : '.'}`,
            ),
          ),
          errorScope,
        );
      } else if (result.activeBlocked?.length) {
        const hasPiTarget = isAllMatching
          ? availablePiCount === null || availablePiCount > 0
          : targetChosen.some((item) => item.hasPiHistory);
        const hasDshTarget = isAllMatching
          ? availableDshCount !== null && availableDshCount > 0
          : targetChosen.some((item) => item.hasDshHistory);
        homeEnv.onShowError(
          new Error(
            isTrashPurge
              ? t(
                  `${result.activeBlocked.length} 个会话仍关联活跃的 Pi 历史来源，暂未永久清空，请先清理对应的活跃 Pi 会话。`,
                  `${result.activeBlocked.length} ${result.activeBlocked.length === 1 ? 'session still has' : 'sessions still have'} active Pi history sources and could not be purged. Remove or clean the active Pi sources first.`,
                )
              : hasDshTarget && !hasPiTarget
                ? t(
                    `${result.activeBlocked.length} 个会话正在 DSH 进程中运行，无法删除，请先关闭该会话。`,
                    `${result.activeBlocked.length} ${result.activeBlocked.length === 1 ? 'session is' : 'sessions are'} currently active in a running DSH process and cannot be deleted. Close the session in DSH first.`,
                  )
                : hasPiTarget && !hasDshTarget
                  ? t(
                      `${result.activeBlocked.length} 个会话正在 Pi 进程中运行，无法删除，请先在 Pi 中关闭或切换会话。`,
                      `${result.activeBlocked.length} ${result.activeBlocked.length === 1 ? 'session is' : 'sessions are'} currently active in a running Pi process and cannot be deleted. Close or switch away in Pi first.`,
                    )
                  : t(
                      `${result.activeBlocked.length} 个会话正在 Pi / DSH 进程中运行，无法删除，请先关闭或切换会话。`,
                      `${result.activeBlocked.length} ${result.activeBlocked.length === 1 ? 'session is' : 'sessions are'} currently active in a running Pi or DSH process and cannot be deleted. Close or switch away first.`,
                    ),
          ),
          errorScope,
        );
      } else if (result.blocked?.length) {
        homeEnv.onShowError(
          new Error(
            isTrashPurge
              ? t(
                  `${result.blocked.length} 个会话存在正在进行的请求，暂未永久清空。`,
                  `${result.blocked.length} ${result.blocked.length === 1 ? 'session has' : 'sessions have'} in-flight requests and could not be purged.`,
                )
              : t(
                  `${result.blocked.length} 个会话存在正在进行的请求，暂未移入回收站。`,
                  `${result.blocked.length} ${result.blocked.length === 1 ? 'session has' : 'sessions have'} in-flight requests and could not be moved to Trash.`,
                ),
          ),
          errorScope,
        );
      } else {
        homeEnv.onClearOperationError(errorScope);
        const archivedTotal = result.archivedPiCount + result.archivedDshCount;
        showToast(
          isTrashPurge
            ? t('已永久清空所选会话', 'Selected sessions permanently purged')
            : archivedTotal > 0
              ? result.archivedDshCount > 0 && result.archivedPiCount === 0
                ? t(
                    `已移入回收站（已托管 ${result.archivedDshCount} 个 DSH 会话目录，${trashRetentionDays} 天内可原位恢复）`,
                    `Moved to Trash (${result.archivedDshCount} DSH session ${result.archivedDshCount === 1 ? 'directory' : 'directories'} archived; restorable in place for ${trashRetentionDays} days)`,
                  )
                : result.archivedPiCount > 0 && result.archivedDshCount === 0
                  ? t(
                      `已移入回收站（已托管 ${result.archivedPiCount} 个 Pi 会话文件，${trashRetentionDays} 天内可原位恢复）`,
                      `Moved to Trash (${result.archivedPiCount} Pi session ${result.archivedPiCount === 1 ? 'file' : 'files'} archived; restorable in place for ${trashRetentionDays} days)`,
                    )
                  : t(
                      `已移入回收站（已托管 ${archivedTotal} 个本地会话文件，${trashRetentionDays} 天内可原位恢复）`,
                      `Moved to Trash (${archivedTotal} local session files archived; restorable in place for ${trashRetentionDays} days)`,
                    )
              : t('已移入回收站', 'Moved to Trash'),
        );
      }
    } catch (error) {
      homeEnv.onShowError(
        error,
        errorScope,
        isTrashPurge ? t('清空回收站', 'Purge Trash') : t('删除会话', 'Delete Sessions'),
      );
    } finally {
      if (isTrashPurge) {
        if (pendingPurgeOp) {
          const idx = homeUi.pendingPurgeAllOps.indexOf(pendingPurgeOp);
          if (idx >= 0) homeUi.pendingPurgeAllOps.splice(idx, 1);
        }
        for (const key of batchKeys) homeUi.pendingTrashPurges.delete(key);
      } else {
        if (pendingDeleteOp) {
          const idx = homeUi.pendingDeleteAllOps.indexOf(pendingDeleteOp);
          if (idx >= 0) homeUi.pendingDeleteAllOps.splice(idx, 1);
        }
        for (const key of batchKeys) homeUi.pendingHomeDeletes.delete(key);
      }
      await homeEnv.onRefresh();
      void refreshPi();
    }
  });
}

export async function restoreSelectedTrashedSessions(
  callbacks: Pick<HomeActionCallbacks, 'syncHomeSelectionControls'>,
): Promise<void> {
  if (homeUi.homeSessionActionPending || homeUi.homeView !== 'trash') return;
  const scope = {
    query: homeUi.sessionQuery,
    workspace: homeUi.sessionWorkspace,
    model: homeUi.sessionModelFilter,
    provider: homeUi.sessionProviderFilter,
    agent: homeUi.sessionAgentFilter,
  };
  const allTotal = Math.max(homeUi.homeSelectableTotal, homeUi.homeSelectableEntries.length);
  const isAllMatching = homeUi.selectAllMatching && allTotal > 0;
  const chosen = [...homeUi.selectedHomeSessions.values()];
  const count = isAllMatching ? allTotal : chosen.length;
  if (!count) return;
  const selectablePiTotal = getAgentTotal(homeUi.homeSelectableAgentTotals, 'pi');
  const allBreakdown =
    isAllMatching && selectablePiTotal !== null && homeUi.homeSelectableLoomTotal !== null
      ? { piCount: selectablePiTotal, loomOnlyCount: homeUi.homeSelectableLoomTotal }
      : null;
  const availablePiCount = isAllMatching
    ? (allBreakdown?.piCount ?? null)
    : chosen.filter((item) => item.hasPiHistory).length;
  const availableLoomCount = isAllMatching
    ? (allBreakdown?.loomOnlyCount ?? null)
    : chosen.length - (availablePiCount ?? 0);
  const showCategoryOptions =
    (availablePiCount !== null &&
      availableLoomCount !== null &&
      availablePiCount > 0 &&
      availableLoomCount > 0) ||
    (isAllMatching && allBreakdown === null);
  const categoryChoice = { loom: true, pi: true };
  const displayedModelLabel = scope.model
    ? formatSessionModelLabel(displayModel(scope.model), displayProvider(scope.provider))
    : '';
  const displayedAgentLabel = scope.agent ? agentFilterLabel(scope.agent) : '';
  const filterScopeText = [
    scope.workspace ? `路径「${workspaceFilterLabel(scope.workspace)}」中` : '',
    displayedAgentLabel ? `来自「${displayedAgentLabel}」的` : '',
    displayedModelLabel ? `使用过模型「${displayedModelLabel}」的` : '',
    scope.query ? `匹配「${scope.query}」的` : '',
  ].join('');
  const filterScopePartsEn = [
    scope.workspace ? `in workspace "${workspaceFilterLabel(scope.workspace)}"` : '',
    displayedAgentLabel ? `from ${displayedAgentLabel}` : '',
    displayedModelLabel ? `using model "${displayedModelLabel}"` : '',
    scope.query ? `matching "${scope.query}"` : '',
  ].filter(Boolean);
  const filterScopeSuffixEn = filterScopePartsEn.length ? ` ${filterScopePartsEn.join(' ')}` : '';
  const resolveCategoryState = () => {
    const includeLoom = showCategoryOptions
      ? categoryChoice.loom
      : availableLoomCount === null
        ? true
        : availableLoomCount > 0;
    const includePi = showCategoryOptions
      ? categoryChoice.pi
      : availablePiCount === null
        ? true
        : availablePiCount > 0;
    const kind: HomeSessionDeleteKind | null = !showCategoryOptions
      ? 'all'
      : includeLoom && includePi
        ? 'all'
        : includeLoom
          ? 'loom'
          : includePi
            ? 'pi'
            : null;
    const selectedLoomCount = includeLoom ? availableLoomCount : 0;
    const selectedPiCount = includePi ? availablePiCount : 0;
    const selectedCount =
      kind === null
        ? 0
        : kind === 'all'
          ? count
          : kind === 'loom'
            ? availableLoomCount
            : availablePiCount;
    return {
      includeLoom,
      includePi,
      kind,
      selectedLoomCount,
      selectedPiCount,
      selectedCount,
    };
  };
  const buildBreakdownSuffix = (kind: HomeSessionDeleteKind | null) =>
    kind === 'all' && allBreakdown
      ? t(
          `（含 Pi 历史 ${allBreakdown.piCount} 条，Loom 独占 ${allBreakdown.loomOnlyCount} 条）`,
          ` (${allBreakdown.piCount} with Pi history, ${allBreakdown.loomOnlyCount} Loom-only)`,
        )
      : '';
  const buildTargetPhrase = (kind: HomeSessionDeleteKind, selectedCount: number | null) => {
    if (isAllMatching) {
      if (kind === 'all') {
        return t(
          `回收站中${filterScopeText}全部 ${count} 个会话`,
          `all ${count} trashed ${count === 1 ? 'session' : 'sessions'}${filterScopeSuffixEn}`,
        );
      }
      const kindLabelZh = kind === 'loom' ? 'Loom 独占会话' : '含 Pi 历史会话';
      const kindLabelEn =
        kind === 'loom'
          ? selectedCount === 1
            ? 'Loom-only session'
            : 'Loom-only sessions'
          : selectedCount === 1
            ? 'session with Pi history'
            : 'sessions with Pi history';
      return t(
        `回收站中${filterScopeText}${selectedCount !== null ? ` ${selectedCount} 个` : '所有'}${kindLabelZh}`,
        `${selectedCount !== null ? `${selectedCount} ` : 'all '}trashed ${kindLabelEn}${filterScopeSuffixEn}`,
      );
    }
    if (kind === 'all') {
      return t(
        `选中的 ${count} 个回收站会话`,
        `${count} selected trashed ${count === 1 ? 'session' : 'sessions'}`,
      );
    }
    const kindLabelZh = kind === 'loom' ? 'Loom 独占会话' : '含 Pi 历史会话';
    const n = selectedCount ?? 0;
    const kindLabelEn =
      kind === 'loom'
        ? n === 1
          ? 'Loom-only session'
          : 'Loom-only sessions'
        : n === 1
          ? 'session with Pi history'
          : 'sessions with Pi history';
    return t(`选中的 ${n} 个${kindLabelZh}`, `${n} selected ${kindLabelEn}`);
  };
  const buildStep = (): ConfirmDialogStep => {
    const state = resolveCategoryState();
    const optionFields = showCategoryOptions
      ? {
          optionsTitle: t('按类型选择要恢复的会话', 'Select session types to restore'),
          options: [
            {
              id: 'loom',
              label: t('Loom 独占会话', 'Loom-only sessions'),
              count: availableLoomCount,
              checked: categoryChoice.loom,
            },
            {
              id: 'pi',
              label: t('含 Pi 历史会话', 'Sessions with Pi history'),
              count: availablePiCount,
              checked: categoryChoice.pi,
            },
          ] as ConfirmDialogOption[],
          onOptionToggle: (id: string, checked: boolean) => {
            if (id === 'loom') categoryChoice.loom = checked;
            else if (id === 'pi') categoryChoice.pi = checked;
          },
        }
      : {};
    if (state.kind === null) {
      return {
        title: t('批量恢复会话', 'Restore Sessions'),
        message: t(
          '请至少勾选一种要恢复的会话类型。',
          'Please select at least one session type to restore.',
        ),
        ...optionFields,
        confirmLabel: t('立即恢复', 'Restore Now'),
        confirmDisabled: true,
        tone: 'primary',
      };
    }
    const details: string[] = [];
    if (state.includeLoom) {
      details.push(
        t(
          'Loom 独占会话将回到活跃列表，不会在 7 天到期时被自动清理。',
          'Loom-only sessions will return to the active list and will not be auto-purged after 7 days.',
        ),
      );
    }
    if (state.includePi) {
      details.push(
        t(
          '已托管到回收站的 Pi .jsonl 文件将无损原位恢复到原目录（若原路径已有同名文件会跳过并提示）；未托管的会话将从磁盘 Pi 历史重新同步。',
          'Archived Pi .jsonl files will be restored losslessly to their original paths (existing files will never be overwritten); unarchived Pi sessions will re-sync from disk.',
        ),
      );
    }
    return {
      title: t('批量恢复会话', 'Restore Sessions'),
      message: t(
        `确定恢复${buildTargetPhrase(state.kind, state.selectedCount)}？${buildBreakdownSuffix(state.kind)}`,
        `Restore ${buildTargetPhrase(state.kind, state.selectedCount)}?${buildBreakdownSuffix(state.kind)}`,
      ),
      ...optionFields,
      details,
      confirmLabel: t('立即恢复', 'Restore Now'),
      tone: 'primary',
    };
  };
  if (!(await confirmDialog([buildStep]))) return;
  const finalState = resolveCategoryState();
  if (finalState.kind === null) return;
  const selectedKind = finalState.kind;
  const targetChosen = isAllMatching
    ? []
    : chosen.filter((item) => (item.hasPiHistory ? finalState.includePi : finalState.includeLoom));
  if (!isAllMatching && !targetChosen.length) return;
  const payload = isAllMatching
    ? {
        allMatching: true,
        query: scope.query,
        ...(scope.workspace ? { cwd: scope.workspace } : {}),
        ...(selectedKind !== 'all' ? { kind: selectedKind } : {}),
        ...(scope.model ? { model: scope.model } : {}),
        ...(scope.provider ? { provider: scope.provider } : {}),
        ...(scope.agent ? { agent: scope.agent } : {}),
        ...(homeUi.sessionEnvFilter ? { env: homeUi.sessionEnvFilter } : {}),
      }
    : {
        sessions: targetChosen.map((item) => ({
          key: item.key,
          sessionId: item.sessionId,
          sourceId: item.sourceId,
        })),
      };
  const errorScope = 'action:restore-sessions';
  homeUi.homeSessionActionPending = true;
  homeUi.selectAllMatching = false;
  homeUi.selectedHomeSessions.clear();
  callbacks.syncHomeSelectionControls();
  try {
    const result = await api<{
      ok: boolean;
      restored?: Array<{
        key: string;
        sessionId: string;
        piFileRestored?: boolean;
        dshFileRestored?: boolean;
      }>;
      failed?: Array<{ key: string; sessionId: string; error: string }>;
      restoredFromArchiveCount?: number;
    }>('/api/home/sessions/restore', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const restoredCount = result.restored?.length ?? 0;
    const failedCount = result.failed?.length ?? 0;
    const archivedCount = result.restoredFromArchiveCount ?? 0;
    const dshArchivedRestored = result.restored?.filter((r) => r.dshFileRestored).length ?? 0;
    const piArchivedRestored = result.restored?.filter((r) => r.piFileRestored).length ?? 0;
    if (failedCount > 0) {
      const firstReason = result.failed?.[0]?.error ?? '';
      homeEnv.onShowError(
        new Error(
          restoredCount > 0
            ? t(
                `已恢复 ${restoredCount} 个会话，另有 ${failedCount} 个未能恢复${firstReason ? `：${firstReason}` : '。'}`,
                `Restored ${restoredCount} ${restoredCount === 1 ? 'session' : 'sessions'}, but ${failedCount} failed${firstReason ? `: ${firstReason}` : '.'}`,
              )
            : t(
                `${failedCount} 个会话未能恢复${firstReason ? `：${firstReason}` : '。'}`,
                `${failedCount} ${failedCount === 1 ? 'session' : 'sessions'} could not be restored${firstReason ? `: ${firstReason}` : '.'}`,
              ),
        ),
        errorScope,
      );
    } else {
      homeEnv.onClearOperationError(errorScope);
      showToast(
        archivedCount > 0
          ? dshArchivedRestored > 0 && piArchivedRestored === 0
            ? t(
                `已恢复 ${restoredCount} 个会话（其中 ${dshArchivedRestored} 个 DSH 会话目录已原位恢复）`,
                `Restored ${restoredCount} ${restoredCount === 1 ? 'session' : 'sessions'} (${dshArchivedRestored} DSH ${dshArchivedRestored === 1 ? 'directory' : 'directories'} restored in place)`,
              )
            : t(
                `已恢复 ${restoredCount} 个会话（其中 ${archivedCount} 个本地会话文件已原位恢复）`,
                `Restored ${restoredCount} ${restoredCount === 1 ? 'session' : 'sessions'} (${archivedCount} local ${archivedCount === 1 ? 'file' : 'files'} restored in place)`,
              )
          : t(
              `已恢复 ${restoredCount} 个会话`,
              `Restored ${restoredCount} ${restoredCount === 1 ? 'session' : 'sessions'}`,
            ),
      );
    }
    await homeEnv.onRefresh();
    void refreshPi();
  } catch (error) {
    homeEnv.onShowError(error, errorScope, t('批量恢复会话', 'Restore Sessions'));
  } finally {
    homeUi.homeSessionActionPending = false;
    callbacks.syncHomeSelectionControls();
  }
}

export async function restoreTrashedSession(
  target: {
    key: string;
    sessionId: string;
    sourceId: string | null;
  },
  callbacks: Pick<HomeActionCallbacks, 'syncHomeSelectionControls'>,
): Promise<void> {
  if (homeUi.homeSessionActionPending) return;
  const errorScope = `action:restore-session:${target.key}`;
  homeUi.homeSessionActionPending = true;
  callbacks.syncHomeSelectionControls();
  try {
    const result = await api<{ ok: boolean; piFileRestored?: boolean; dshFileRestored?: boolean }>(
      '/api/home/sessions/restore',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(target),
      },
    );
    homeEnv.onClearOperationError(errorScope);
    showToast(
      result.dshFileRestored
        ? t(
            '已将 DSH 会话目录原位恢复并重新同步',
            'DSH session directory restored in place and re-synced',
          )
        : result.piFileRestored
          ? t(
              '已将 Pi 会话文件原位恢复并重新同步',
              'Pi session file restored in place and re-synced',
            )
          : t('会话已恢复', 'Session restored'),
    );
    await homeEnv.onRefresh();
    void refreshPi();
  } catch (error) {
    homeEnv.onShowError(error, errorScope, t('恢复会话', 'Restore Session'));
  } finally {
    homeUi.homeSessionActionPending = false;
    callbacks.syncHomeSelectionControls();
  }
}
