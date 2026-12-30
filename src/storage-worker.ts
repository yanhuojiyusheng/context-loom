import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import type { DynamicPriceCatalog } from './cost.ts';
import { type Completion, type CreateRecord, Storage } from './storage.ts';
import { storageErrorInfo } from './storage-errors.ts';

if (!parentPort) throw new Error('Storage worker requires a parent');
const port = parentPort;
const options =
  typeof workerData === 'string'
    ? { path: workerData, readOnly: false, home: false, restarted: false }
    : (workerData as { path: string; readOnly: boolean; home?: boolean; restarted?: boolean });
let storage: Storage;
try {
  if (!options.readOnly) mkdirSync(dirname(options.path), { recursive: true, mode: 0o700 });
  storage = new Storage(options.path, { readOnly: options.readOnly, home: options.home === true });
  if (!options.readOnly && !options.home) {
    if (!options.restarted) storage.recover();
    storage.homeSummaryPage(0, 1);
  }
  port.postMessage({
    ready: true,
    ...(!options.readOnly
      ? {
          maintenance: options.home ? undefined : storage.maintenance(),
          piModelPrices: options.home ? undefined : storage.getPiModelPrices(),
        }
      : {}),
  });
} catch (error) {
  port.postMessage({ ready: false, error: storageErrorInfo(error) });
  port.close();
  throw error;
}
port.on(
  'message',
  async (message: {
    id?: number;
    method?: string;
    args?: unknown[];
    limit?: number;
    applyPiModelPrices?: DynamicPriceCatalog | null;
  }) => {
    const id = message.id;
    const method = message.method ?? '';
    const args = message.args ?? [];
    // 首页索引重建走独立连接：父进程超时后可直接终止本 worker，真实写入仍在主连接排队。
    if (options.home) {
      if ('applyPiModelPrices' in message) {
        storage.applyPiModelPrices(message.applyPiModelPrices ?? null);
        return;
      }
      try {
        port.postMessage({ refreshed: storage.refreshHomeCache(message.limit) });
      } catch (error) {
        port.postMessage({ error: storageErrorInfo(error) });
      }
      return;
    }
    try {
      let result: unknown;
      switch (method) {
        case 'create':
          result = storage.create(args[0] as CreateRecord, args[1] as number | undefined);
          break;
        case 'complete':
          result = storage.complete(
            args[0] as string,
            args[1] as Completion,
            args[2] as number | undefined,
          );
          break;
        case 'writeRecordBatch':
          result = storage.writeRecordBatch(...(args as Parameters<Storage['writeRecordBatch']>));
          break;
        case 'replayPiRequest':
          result = storage.replayPiRequest(...(args as Parameters<Storage['replayPiRequest']>));
          break;
        case 'replayPiRequestOutcome':
          result = storage.replayPiRequestOutcome(
            ...(args as Parameters<Storage['replayPiRequestOutcome']>),
          );
          break;
        case 'putPiPayload':
          result = storage.putPiPayload(...(args as Parameters<Storage['putPiPayload']>));
          break;
        case 'readPiPayload':
          result = storage.readPiPayload(args[0] as string);
          break;
        case 'listPiPayloads':
          result = storage.listPiPayloads();
          break;
        case 'deletePiPayloads':
          result = storage.deletePiPayloads(...(args as Parameters<Storage['deletePiPayloads']>));
          break;
        case 'idleMaintenance':
          storage.checkpoint('passive', 0);
          storage.checkpoint('truncate', 25);
          result = storage.maintenance();
          break;
        case 'maintenance':
          result = storage.maintenance();
          break;
        case 'compactStep':
          result = storage.compactStep(...(args as Parameters<Storage['compactStep']>));
          break;
        case 'checkpoint':
          result = storage.checkpoint(
            args[0] as 'passive' | 'truncate',
            args[1] as number | undefined,
          );
          break;
        case 'saveRequestCost':
          result = storage.saveRequestCost(...(args as Parameters<Storage['saveRequestCost']>));
          break;
        case 'savePiCost':
          result = storage.savePiCost(...(args as Parameters<Storage['savePiCost']>));
          break;
        case 'list':
          result = storage.list(...(args as Parameters<Storage['list']>));
          break;
        case 'backfillAudit':
          result = storage.backfillAudit();
          break;
        case 'auditBranchId':
          result = storage.auditBranchId(...(args as Parameters<Storage['auditBranchId']>));
          break;
        case 'homeSummaryPage':
          result = storage.homeSummaryPage(...(args as Parameters<Storage['homeSummaryPage']>));
          break;
        case 'requestHomeTitles':
          result = storage.requestHomeTitles(args[0] as string[]);
          break;
        case 'refreshHomeCache':
          result = storage.refreshHomeCache(args?.[0] as number);
          break;
        case 'homeOverviewSnapshot':
          result = storage.homeOverviewSnapshot(
            args?.[0] as string | undefined,
            args?.[1] as string | undefined,
          );
          break;
        case 'sessionRecordPage':
          result = storage.sessionRecordPage(...(args as Parameters<Storage['sessionRecordPage']>));
          break;
        case 'homeSessionPage':
          result = storage.homeSessionPage(...(args as Parameters<Storage['homeSessionPage']>));
          break;
        case 'previousRecordId':
          result = storage.previousRecordId(args[0] as string);
          break;
        case 'comparePreviousRequest':
          result = storage.comparePreviousRequest(args[0] as string);
          break;
        case 'compareRequests':
          result = storage.compareRequests(...(args as Parameters<Storage['compareRequests']>));
          break;
        case 'get':
          result = storage.get(args[0] as string);
          break;
        case 'getDetail':
          result = storage.getDetail(args[0] as string);
          break;
        case 'recordStatus':
          result = storage.recordStatus(args[0] as string);
          break;
        case 'delete':
          result = storage.delete(args[0] as string);
          break;
        case 'resolveHomeDeletePiSources':
          result = storage.resolveHomeDeletePiSources(
            ...(args as Parameters<Storage['resolveHomeDeletePiSources']>),
          );
          break;
        case 'resolveHomeDeleteAgentSources':
          result = storage.resolveHomeDeleteAgentSources(
            ...(args as Parameters<Storage['resolveHomeDeleteAgentSources']>),
          );
          break;
        case 'resolveHomeDeleteDshSources':
          result = storage.resolveHomeDeleteDshSources(
            ...(args as Parameters<Storage['resolveHomeDeleteDshSources']>),
          );
          break;
        case 'deleteHomeSessions':
          result = storage.deleteHomeSessions(
            ...(args as Parameters<Storage['deleteHomeSessions']>),
          );
          break;
        case 'getTrashedSession':
          result = storage.getTrashedSession(...(args as Parameters<Storage['getTrashedSession']>));
          break;
        case 'listTrashedSessions':
          result = storage.listTrashedSessions(
            ...(args as Parameters<Storage['listTrashedSessions']>),
          );
          break;
        case 'listExpiredTrashedSessions':
          result = storage.listExpiredTrashedSessions(
            ...(args as Parameters<Storage['listExpiredTrashedSessions']>),
          );
          break;
        case 'getDeferredPurgeGuard':
          result = storage.getDeferredPurgeGuard(
            ...(args as Parameters<Storage['getDeferredPurgeGuard']>),
          );
          break;
        case 'restoreTrashedSession':
          result = storage.restoreTrashedSession(
            ...(args as Parameters<Storage['restoreTrashedSession']>),
          );
          break;
        case 'purgeTrashedSessions':
          result = storage.purgeTrashedSessions(
            ...(args as Parameters<Storage['purgeTrashedSessions']>),
          );
          break;
        case 'purgeExpiredTrash':
          result = storage.purgeExpiredTrash(...(args as Parameters<Storage['purgeExpiredTrash']>));
          break;
        case 'refreshHomeSessions':
          result = storage.refreshHomeSessions(args[0] as string[]);
          break;
        case 'bindPiRoot':
          result = storage.bindPiRoot(...(args as Parameters<Storage['bindPiRoot']>));
          break;
        case 'putPiSource':
          result = storage.putPiSource(...(args as Parameters<Storage['putPiSource']>));
          break;
        case 'capturedPiSessions':
          result = storage.capturedPiSessions();
          break;
        case 'importPiRequest':
          result = storage.importPiRequest(...(args as Parameters<Storage['importPiRequest']>));
          break;
        case 'importPiRequests':
          result = storage.importPiRequests(...(args as Parameters<Storage['importPiRequests']>));
          break;
        case 'purgeCapturedPiHistory':
          result = storage.purgeCapturedPiHistory(
            ...(args as Parameters<Storage['purgeCapturedPiHistory']>),
          );
          break;
        case 'listPiSourceRefs':
          result = storage.listPiSourceRefs();
          break;
        case 'piSourcePage':
          result = storage.piSourcePage(...(args as Parameters<Storage['piSourcePage']>));
          break;
        case 'piHistoryRevision':
          result = storage.piHistoryRevision(...(args as Parameters<Storage['piHistoryRevision']>));
          break;
        case 'commitPiHistoryBackfill':
          result = storage.commitPiHistoryBackfill(
            ...(args as Parameters<Storage['commitPiHistoryBackfill']>),
          );
          break;
        case 'listPiSources': {
          const read = () =>
            storage.listPiSources(...(args as Parameters<Storage['listPiSources']>));
          result = options.readOnly ? storage.preparePiHistoryRead(read) : read();
          break;
        }
        case 'beginPiGeneration':
          result = storage.beginPiGeneration(...(args as Parameters<Storage['beginPiGeneration']>));
          break;
        case 'stagePiAppend':
          result = storage.stagePiAppend(...(args as Parameters<Storage['stagePiAppend']>));
          break;
        case 'mergePiGeneration':
          result = storage.mergePiGeneration(...(args as Parameters<Storage['mergePiGeneration']>));
          break;
        case 'getPiSourceRef':
          result = storage.getPiSourceRef(...(args as Parameters<Storage['getPiSourceRef']>));
          break;
        case 'getPiProgress':
          result = storage.getPiProgress(...(args as Parameters<Storage['getPiProgress']>));
          break;
        case 'getPiCheckpoint':
          result = storage.getPiCheckpoint(...(args as Parameters<Storage['getPiCheckpoint']>));
          break;
        case 'savePiVerifiedFile':
          result = storage.savePiVerifiedFile(
            ...(args as Parameters<Storage['savePiVerifiedFile']>),
          );
          break;
        case 'listPiGenerations':
          result = storage.listPiGenerations(...(args as Parameters<Storage['listPiGenerations']>));
          break;
        case 'commitPiBatch':
          result = storage.commitPiBatch(...(args as Parameters<Storage['commitPiBatch']>));
          break;
        case 'copyPiGenerationBatch':
          result = storage.copyPiGenerationBatch(
            ...(args as Parameters<Storage['copyPiGenerationBatch']>),
          );
          break;
        case 'activatePiGeneration':
          result = storage.activatePiGeneration(
            ...(args as Parameters<Storage['activatePiGeneration']>),
          );
          break;
        case 'prunePiGenerations':
          result = storage.prunePiGenerations(
            ...(args as Parameters<Storage['prunePiGenerations']>),
          );
          break;
        case 'discardPiGeneration':
          result = storage.discardPiGeneration(
            ...(args as Parameters<Storage['discardPiGeneration']>),
          );
          break;
        case 'lastSessionCostTotals':
          result = storage.lastSessionCostTotals();
          break;
        case 'sessionCostPreparation':
          result = storage.sessionCostPreparation();
          break;
        case 'prepareSessionCostBatch':
          result = storage.prepareSessionCostBatch(
            args[0] as string,
            args[1] as string,
            args[2] as boolean,
            args[3] as number | undefined,
          );
          break;
        case 'cancelCostBatch':
          storage.cancelCostBatch(args[0] as string);
          break;
        case 'nextTotalsBatch':
          result = storage.nextTotalsBatch(args[0] as string, args[1] as number | undefined);
          break;
        case 'cancelTotalsBatch':
          storage.cancelTotalsBatch(args[0] as string);
          break;
        case 'listPiEntryPreview':
          result = storage.listPiEntryPreview(
            ...(args as Parameters<Storage['listPiEntryPreview']>),
          );
          break;
        case 'listPiEntries': {
          const read = () =>
            storage.listPiEntries(...(args as Parameters<Storage['listPiEntries']>));
          result = options.readOnly ? storage.preparePiHistoryRead(read) : read();
          break;
        }
        case 'listPiEntriesBatch': {
          const read = () =>
            storage.listPiEntriesBatch(...(args as Parameters<Storage['listPiEntriesBatch']>));
          result = options.readOnly ? storage.preparePiHistoryRead(read) : read();
          break;
        }
        case 'hidePiSession':
          result = storage.hidePiSession(...(args as Parameters<Storage['hidePiSession']>));
          break;
        case 'listHiddenPiSessions':
          result = storage.listHiddenPiSessions(
            ...(args as Parameters<Storage['listHiddenPiSessions']>),
          );
          break;
        case 'restorePiSession':
          result = storage.restorePiSession(...(args as Parameters<Storage['restorePiSession']>));
          break;
        case 'restorePiSessionForActivity':
          result = storage.restorePiSessionForActivity(
            ...(args as Parameters<Storage['restorePiSessionForActivity']>),
          );
          break;
        case 'piCleanupRevision':
          result = storage.piCleanupRevision(...(args as Parameters<Storage['piCleanupRevision']>));
          break;
        case 'cleanupMissingPiSource':
          result = await storage.cleanupMissingPiSource(
            ...(args as Parameters<Storage['cleanupMissingPiSource']>),
          );
          break;
        case 'rebindCleanedPiSource':
          result = storage.rebindCleanedPiSource(
            ...(args as Parameters<Storage['rebindCleanedPiSource']>),
          );
          break;
        case 'setPiSyncState':
          result = storage.setPiSyncState(...(args as Parameters<Storage['setPiSyncState']>));
          break;
        case 'getPiSyncState':
          result = storage.getPiSyncState(...(args as Parameters<Storage['getPiSyncState']>));
          break;
        case 'listDshSources':
          result = storage.listDshSources(...(args as Parameters<Storage['listDshSources']>));
          break;
        case 'upsertDshSource':
          result = storage.upsertDshSource(...(args as Parameters<Storage['upsertDshSource']>));
          break;
        case 'importDshRequests':
          result = storage.importDshRequests(...(args as Parameters<Storage['importDshRequests']>));
          break;
        case 'markDshSourcesMissing':
          result = storage.markDshSourcesMissing(
            ...(args as Parameters<Storage['markDshSourcesMissing']>),
          );
          break;
        case 'allowCleanedDshSession':
          result = storage.allowCleanedDshSession(
            ...(args as Parameters<Storage['allowCleanedDshSession']>),
          );
          break;
        case 'getDshSyncState':
          result = storage.getDshSyncState();
          break;
        case 'setDshSyncState':
          result = storage.setDshSyncState(...(args as Parameters<Storage['setDshSyncState']>));
          break;
        case 'listAgentSources':
          result = storage.listAgentSources(...(args as Parameters<Storage['listAgentSources']>));
          break;
        case 'upsertAgentSource':
          result = storage.upsertAgentSource(...(args as Parameters<Storage['upsertAgentSource']>));
          break;
        case 'importAgentRequests':
          result = storage.importAgentRequests(
            ...(args as Parameters<Storage['importAgentRequests']>),
          );
          break;
        case 'pruneStaleAntigravityProjection':
          result = storage.pruneStaleAntigravityProjection(
            ...(args as Parameters<Storage['pruneStaleAntigravityProjection']>),
          );
          break;
        case 'markAgentSourcesMissing':
          result = storage.markAgentSourcesMissing(
            ...(args as Parameters<Storage['markAgentSourcesMissing']>),
          );
          break;
        case 'allowCleanedAgentSession':
          result = storage.allowCleanedAgentSession(
            ...(args as Parameters<Storage['allowCleanedAgentSession']>),
          );
          break;
        case 'getAgentSyncState':
          result = storage.getAgentSyncState(...(args as Parameters<Storage['getAgentSyncState']>));
          break;
        case 'setAgentSyncState':
          result = storage.setAgentSyncState(...(args as Parameters<Storage['setAgentSyncState']>));
          break;
        case 'getPiModelPrices':
          result = storage.getPiModelPrices();
          break;
        case 'setPiModelPrices':
          result = storage.setPiModelPrices(args[0] as DynamicPriceCatalog | null);
          break;
        case 'applyPiModelPrices':
          result = storage.applyPiModelPrices(args[0] as DynamicPriceCatalog | null);
          break;
        case 'getLoomSettings':
          result = storage.getLoomSettings();
          break;
        case 'updateLoomSettings':
          result = storage.updateLoomSettings(args[0]);
          break;
        case 'getSessionContextEdit':
          result = storage.getSessionContextEdit(args[0] as string);
          break;
        case 'saveSessionContextEditDraft':
          result = storage.saveSessionContextEditDraft(
            ...(args as Parameters<Storage['saveSessionContextEditDraft']>),
          );
          break;
        case 'applySessionContextEdit':
          result = storage.applySessionContextEdit(
            ...(args as Parameters<Storage['applySessionContextEdit']>),
          );
          break;
        case 'setSessionContextEditEnabled':
          result = storage.setSessionContextEditEnabled(args[0] as string, args[1] as boolean);
          break;
        case 'resetSessionContextEditDraft':
          result = storage.resetSessionContextEditDraft(
            args[0] as string,
            args[1] as 'active' | 'empty',
          );
          break;
        case 'listContextPresets':
          result = storage.listContextPresets();
          break;
        case 'getActiveContextEditForProxy':
          result = storage.getActiveContextEditForProxy(args[0] as string);
          break;
        case 'close':
          storage.close();
          port.postMessage({ id: id ?? 0 });
          port.close();
          return;
        default:
          throw new Error(`Unknown storage operation: ${method}`);
      }
      port.postMessage({ id: id ?? 0, result });
    } catch (error) {
      // Keep code/errcode so callers can tell a transient BUSY from a permanent failure.
      port.postMessage({ id: id ?? 0, error: storageErrorInfo(error) });
    }
  },
);
