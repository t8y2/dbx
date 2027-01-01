import type { DatabaseType, QueryResult, QueryTab, QueryResultRun } from "@/types/database";
import type { MultiDbExecutionTarget } from "@/types/sqlExecution";
import type { EditorSettings } from "@/stores/settingsStore";
import type { QueryMetadataPatch } from "@/stores/queryStore";
import { dataGridColumnLayoutScopeKey, loadDataGridColumnLayout } from "@/lib/dataGrid/dataGridColumnLayoutStorage";
import { uniqueDataGridColumnOrderKeys } from "@/lib/dataGrid/dataGridColumnOrder";
import { resolveColumnFormatter } from "@/lib/dataGrid/columnFormatter";
import { comparableQueryColumns } from "@/lib/query/queryTabComparison";
import { queryResultHasAmbiguousSource, resultSqlForGrid, tabularResultItems } from "@/lib/tabs/tabPresentation";
import { isBatchResultIncomplete } from "@/lib/query/queryPaginationResult";
import type { ResultItem } from "./resultSetNavigator";

export interface OpenResultSource {
  tabId: string;
  tabTitle: string;
  runId?: string;
  runTitle?: string;
  generation?: string;
  location: MultiDbExecutionTarget;
  item: ResultItem;
  sql: string;
  databaseType?: DatabaseType;
  metadata?: QueryMetadataPatch;
}

// Preserve persisted hidden columns without giving the read-only grid a live
// connection, which would trigger automatic index and foreign-key requests.
export function comparisonLayoutKey(source: OpenResultSource) {
  const { tableMeta, querySourceColumns } = source.metadata ?? {};
  const columns = source.item.result.columns;
  const scope = { ...source.location, databaseType: source.databaseType, sql: source.sql, context: "results", tableName: tableMeta?.tableName, tableSchema: tableMeta?.schema, columns, sourceColumns: querySourceColumns };
  const current = dataGridColumnLayoutScopeKey(scope);
  const legacy = dataGridColumnLayoutScopeKey(scope, true);
  if (current === legacy) return current;
  const keys = uniqueDataGridColumnOrderKeys(columns, querySourceColumns);
  return !loadDataGridColumnLayout(current, keys) && loadDataGridColumnLayout(legacy, keys) ? legacy : current;
}

export function comparisonMasks(settings: Pick<EditorSettings, "columnFormatters" | "customColumnFormatters">) {
  return new Set(
    Object.entries(settings.columnFormatters)
      .filter(([, value]) => resolveColumnFormatter(value, settings.customColumnFormatters)?.kind === "mask")
      .map(([key]) => key),
  );
}

function resultLocation(tab: QueryTab, result: QueryResult, run?: QueryResultRun): MultiDbExecutionTarget | undefined {
  const target = result.sourceExecutionTarget ?? run?.multiDbExecution?.target;
  if (target) return { ...target };
  // Without a retained target we cannot reconstruct a different connection's
  // database, schema, saved layout or formatter keys from the current editor.
  if (run?.connectionId && run.connectionId !== tab.connectionId) return;
  if (run && run.id !== tab.activeResultRunId && !run.connectionId) return;
  return { connectionId: tab.connectionId, database: tab.database, schema: tab.schema, catalog: tab.catalog };
}

function inMemory(slot: QueryTab | QueryResultRun) {
  return !slot.resultEvicted && (!slot.resultCacheState || slot.resultCacheState === "memory");
}

// Active runs are mirrored on the query tab. Never load an archived result or
// execute SQL just to populate the selector.
export function comparisonSources(tabs: readonly QueryTab[]): OpenResultSource[] {
  const sources: OpenResultSource[] = [];
  for (const tab of tabs) {
    if (tab.mode !== "query" || tab.isExecuting) continue;
    const add = (slot: QueryTab | QueryResultRun, run?: QueryResultRun) => {
      if (!inMemory(slot)) return;
      const results = slot.results?.length ? slot.results : slot.result ? [slot.result] : [];
      for (const item of tabularResultItems(results)) {
        const result = item.result;
        if (result.execution_error || result.graph_data || result.mongo_documents || result.neo4j_node_cells?.length || (!result.sourceExecutionTarget && queryResultHasAmbiguousSource({ result }))) continue;
        const location = resultLocation(tab, result, run);
        if (!location) continue;
        // Metadata belongs only to the active statement in this particular run.
        const metadata = slot.result === result ? { querySourceColumns: slot.querySourceColumns, queryDisplaySourceColumns: slot.queryDisplaySourceColumns, tableMeta: slot.tableMeta } : undefined;
        const sql = resultSqlForGrid({ result, sql: slot.sql, resultBaseSql: slot.resultBaseSql, lastExecutedSql: "lastExecutedSql" in slot ? slot.lastExecutedSql : undefined });
        sources.push({ tabId: tab.id, tabTitle: tab.title, runId: run?.id ?? tab.activeResultRunId, runTitle: run?.title, generation: slot.resultViewGeneration, location, metadata, sql, item: { ...item, incomplete: isBatchResultIncomplete(result, tab) } });
      }
    };
    add(
      tab,
      tab.resultRuns?.find((run) => run.id === tab.activeResultRunId),
    );
    for (const run of tab.resultRuns ?? []) if (run.id !== tab.activeResultRunId) add(run, run);
  }
  return sources;
}

export function initialComparison(sources: OpenResultSource[], tabId: string, runId: string | undefined, index: number | undefined, historical = false): [number, number] | undefined {
  const sameRun = (source: OpenResultSource) => source.tabId === tabId && source.runId === runId;
  let first = sources.findIndex((source) => sameRun(source) && source.item.index === index);
  // A historical batch can be parked on an affected-rows or messages item.
  if (first < 0 && (historical || index === undefined)) first = sources.findIndex(sameRun);
  if (first < 0) return;
  const available = (s: OpenResultSource) => s.item.result !== sources[first]!.item.result;
  const otherTab = sources.findIndex((s) => s.tabId !== tabId && available(s));
  const second = otherTab >= 0 ? otherTab : sources.findIndex(available);
  if (second >= 0) return [first, second];
}

// Guard both sides against a closed tab, eviction and reuse of the same slot.
export function comparisonAvailability(sources: OpenResultSource[], tabs: readonly QueryTab[], masks: ReadonlySet<string> = new Set(), connectionIds?: ReadonlySet<string>): boolean[] {
  const byId = new Map(tabs.map((tab) => [tab.id, tab]));
  return sources.map((source) => {
    const tab = byId.get(source.tabId);
    if (!tab || tab.mode !== "query" || tab.isExecuting) return false;
    const run = tab.resultRuns?.find((item) => item.id === source.runId);
    const slot = source.runId === tab.activeResultRunId ? tab : run;
    if (!slot || !inMemory(slot) || slot.resultViewGeneration !== source.generation) return false;
    const result = slot.results?.length ? slot.results[source.item.index] : slot.result;
    if (!result || result !== source.item.result) return false;
    const current = resultLocation(tab, result, run);
    const { location } = source;
    if (connectionIds && !connectionIds.has(location.connectionId)) return false;
    if (!current || current.connectionId !== location.connectionId || current.database !== location.database || current.schema !== location.schema || current.catalog !== location.catalog) return false;
    const scopedMasks = new Set([...masks].filter((key) => key.startsWith(location.connectionId + "::")));
    if (!scopedMasks.size) return true;
    // A read-only grid may still copy raw values. Exclude the whole source when
    // a mask applies or the original column mapping is no longer trustworthy.
    if (!source.metadata || slot.result !== result) return false;
    if (source.metadata.querySourceColumns !== slot.querySourceColumns || source.metadata.queryDisplaySourceColumns !== slot.queryDisplaySourceColumns || source.metadata.tableMeta !== slot.tableMeta) return false;
    return comparableQueryColumns(result, slot, { ...location, databaseType: source.databaseType, sql: source.sql }, scopedMasks).size === result.columns.length;
  });
}
