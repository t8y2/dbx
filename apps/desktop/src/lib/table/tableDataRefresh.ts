import { combineDataGridOrderByInputs } from "@/composables/useDataGridSortBuilder";
import type { DatabaseType, QueryTab } from "@/types/database";

export function supportsFiltersBeforeDataLoad(databaseType: DatabaseType | undefined): boolean {
  return databaseType !== undefined && databaseType !== "hbase" && databaseType !== "victoriametrics" && databaseType !== "nebula";
}

type RefreshableDataTab = Pick<QueryTab, "mode" | "result" | "isExecuting">;

export function canReloadUnavailableDataTab(tab: RefreshableDataTab): boolean {
  return tab.mode === "data" && !tab.result && !tab.isExecuting;
}

type RestoredDataTabFilters = Pick<QueryTab, "whereInput" | "orderByInput" | "structuredOrderByInput">;

// 恢复的数据标签页没有 result，刷新走的是 DataGrid 之外那条不带参数的 reload 入口。
// onReloadData 把缺省的 whereInput/orderBy 当成“用户已清空”（DataGrid 清空筛选时
// 正是传 undefined），所以这里必须显式回带标签页自己持久化的过滤/排序，
// 否则刷新会退回整张表的数据（#7963）。
export function restoredDataTabReloadFilters(tab: RestoredDataTabFilters): { whereInput?: string; orderBy?: string } {
  const manualOrderBy = tab.orderByInput?.trim() || undefined;
  const structuredOrderBy = tab.structuredOrderByInput?.trim() || undefined;
  return {
    whereInput: tab.whereInput?.trim() || undefined,
    // 列头排序曾把同一子句同时写进两个字段（#16809）。升级前持久化的页签恢复时只保留一份，
    // 否则首次加载仍是 `col DESC, col DESC`（SQL Server 报 169）；网格挂载后会自行回写归一后的两个字段。
    orderBy: manualOrderBy === structuredOrderBy ? structuredOrderBy : combineDataGridOrderByInputs(manualOrderBy, structuredOrderBy),
  };
}
