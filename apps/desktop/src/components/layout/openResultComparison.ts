import type { QueryTab, QueryResultRun } from "@/types/database";
import type { MultiDbExecutionTarget } from "@/types/sqlExecution";
import { tabularResultItems } from "@/lib/tabs/tabPresentation";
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
        if (result.execution_error || result.neo4j_node_cells?.length) continue;
        const target = result.sourceExecutionTarget ?? run?.multiDbExecution?.target;
        const connectionId = run?.connectionId ?? tab.connectionId;
        const location = target ? { ...target } : connectionId === tab.connectionId ? { connectionId, database: tab.database, schema: tab.schema, catalog: tab.catalog } : { connectionId, database: "" };
        sources.push({ tabId: tab.id, tabTitle: tab.title, runId: run?.id ?? tab.activeResultRunId, runTitle: run?.title, generation: slot.resultViewGeneration, location, item: { ...item, incomplete: isBatchResultIncomplete(result, tab) } });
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

export function initialComparison(sources: OpenResultSource[], tabId: string, runId: string | undefined, index: number): [number, number] | undefined {
  const first = sources.findIndex((source) => source.tabId === tabId && source.runId === runId && source.item.index === index);
  if (first < 0) return;
  const available = (s: OpenResultSource) => s.item.result !== sources[first]!.item.result;
  const otherTab = sources.findIndex((s) => s.tabId !== tabId && available(s));
  const second = otherTab >= 0 ? otherTab : sources.findIndex(available);
  if (second >= 0) return [first, second];
}

// Guard both sides against a closed tab, eviction and reuse of the same slot.
export function comparisonAvailability(sources: OpenResultSource[], tabs: readonly QueryTab[]): boolean[] {
  const byId = new Map(tabs.map((tab) => [tab.id, tab]));
  return sources.map((source) => {
    const tab = byId.get(source.tabId);
    if (!tab || tab.mode !== "query" || tab.isExecuting) return false;
    const slot = source.runId === tab.activeResultRunId ? tab : tab.resultRuns?.find((run) => run.id === source.runId);
    if (!slot || !inMemory(slot) || slot.resultViewGeneration !== source.generation) return false;
    const result = slot.results?.length ? slot.results[source.item.index] : slot.result;
    return result === source.item.result;
  });
}
