import { dataGridPendingChangesState } from "@/composables/useDataGridEditor";
import { resultGroupGridInstanceKeys } from "@/lib/tabs/tabPresentation";
import type { QueryTab } from "@/types/database";

export type TabResultPendingChangesState = "saving" | "pending" | undefined;

export function tabResultGroupPendingChangesState(tab: Pick<QueryTab, "id" | "activeResultRunId" | "activeResultIndex" | "resultGridRevision" | "resultViewGeneration" | "results">): TabResultPendingChangesState {
  const states = resultGroupGridInstanceKeys(tab).map((key) => dataGridPendingChangesState(key, tab.id, tab.resultViewGeneration));
  return states.includes("saving") ? "saving" : states.includes("pending") ? "pending" : undefined;
}
