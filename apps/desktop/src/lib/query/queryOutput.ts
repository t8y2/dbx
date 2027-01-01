import type { DatabaseType, QueryTab } from "@/types/database";
import type { EditorSettings } from "@/stores/settingsStore";

type QueryOutputState = Pick<
  QueryTab,
  "result" | "results" | "resultRuns" | "resultEvicted" | "explainPlan" | "explainError" | "explainTableResult" | "explainTableError" | "isExecuting" | "isExplaining" | "liveQueryMessages" | "objectSource" | "objectSourceCompileErrors" | "objectSourceEditorRevision"
>;

export function currentCompilerReport(tab: QueryOutputState) {
  const report = tab.objectSourceCompileErrors;
  if (!report?.messages.length || (report.editorRevision !== undefined && report.editorRevision !== (tab.objectSourceEditorRevision ?? 0))) return;
  if (report.executionId) return tab.result?.sourceExecutionId === report.executionId ? report : undefined;
  if (report.name === tab.objectSource?.name && report.objectType === tab.objectSource.objectType) return report;
}

export function hasFocusableQueryResult(tab: Pick<QueryTab, "mode" | "result"> | null | undefined): boolean {
  const result = tab?.result;
  return tab?.mode === "query" && !!result?.columns.length && result.server_message !== true && result.execution_error !== true;
}

export function hasQueryOutput(tab: QueryOutputState | null | undefined): boolean {
  if (tab && currentCompilerReport(tab)) return true;
  return (
    !!tab && (!!tab.liveQueryMessages?.length || !!tab.result || !!tab.results?.length || !!tab.resultRuns?.length || tab.resultEvicted === true || !!tab.explainPlan || !!tab.explainError || !!tab.explainTableResult || !!tab.explainTableError || tab.isExecuting === true || tab.isExplaining === true)
  );
}

export function queryResultsDockedRight(settings: Pick<EditorSettings, "queryResultsOnRight" | "elasticsearchResultsOnRight">, databaseType: DatabaseType | undefined): boolean {
  return settings.queryResultsOnRight || (settings.elasticsearchResultsOnRight && databaseType === "elasticsearch");
}
