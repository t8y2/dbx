import { reactive } from "vue";
import type { NavigationTarget } from "@/composables/useNavigationTargets";
import type { QueryTab } from "@/types/database";
import type { DataGridViewSelectionSnapshot } from "@/lib/dataGrid/dataGridViewStateCache";
import { resultSqlForGrid } from "@/lib/tabs/tabPresentation";

/**
 * 外键跳转的返回栈。每次同面板跳转前压入"跳转前网格内容
 * 如何恢复"；返回时从栈顶向下找到仍与当前 tab 状态匹配的条目——table-data 条目
 * 比对到达表身份（tab 被侧边栏等其它导航改指别处即作废），query 条目比对当前
 * 显示结果的 SQL（用户重跑过其它查询即作废）——之上的失配条目视为过期丢弃，
 * 保证"返回"只回退一条未被打破的跳转链。
 */
export interface ForeignKeyDrillBackEntry {
  restore: { kind: "tableTarget"; target: NavigationTarget } | { kind: "queryResult"; sql: string; page?: { limit?: number; offset?: number } };
  /**
   * 跳转前网格的视口快照（滚动位置 + 选区 + probe 完整性指纹）。返回落地后
   * 由 DataGrid 按 probe 匹配重放：数据在跳转期间变了就整体放弃（干净起点）。
   */
  view?: ForeignKeyDrillBackView;
  /** table-data 到达身份（与 tableMeta 同形，matchesNavigationDataTab 的比对口径） */
  arrivedAt?: { connectionId: string; database: string; catalog?: string; schema?: string; tableName: string };
  /** query 路径到达时执行的 SQL（跳转结果落地后与 resultSqlForGrid(tab) 按去尾分号/空白的归一口径相等：单结果看 resultBaseSql，组内替换看 result.sourceStatement——构建 SQL 带 `;` 而 sourceStatement 经切分不带，见 drillBackPaneSqlIdentity） */
  arrivedSql?: string;
  /** 返回目标描述：tableTarget 为源表名，queryResult 为上一个结果 */
  label?: string;
}

/**
 * 跳转瞬间的网格视口（只存原始类型，与 dataGridViewStateCache 的快照同一
 * 约束）。`probe` 是跳转前数据集的指纹：返回后重放前先比对，失配即放弃——
 * 宁可干净起点也不把滚动/选区套到换了内容的结果上。
 */
export interface ForeignKeyDrillBackView {
  renderer: "dom" | "canvas";
  probe: string;
  viewport: { top: number; left: number };
  selection?: DataGridViewSelectionSnapshot;
}

export const MAX_FOREIGN_KEY_DRILL_BACK = 20;

/** 两个恢复辅助函数实际读取的 tab 字段（结构性子集，便于复用与测试） */
export type ForeignKeyDrillBackTab = Pick<QueryTab, "result" | "connectionId" | "database" | "sql" | "mode" | "catalog" | "schema" | "lastExecutedSql" | "resultBaseSql" | "whereInput" | "tableMeta" | "orderByInput" | "structuredOrderByInput" | "resultPageLimit" | "resultPageOffset">;

const stacks = reactive(new Map<string, ForeignKeyDrillBackEntry[]>());

// 跳转"落地前"标记：push 之后、新表元数据/新查询结果就位
// 之前，返回按钮的 computed 会立即重算——此刻 tab 仍显示跳转前内容，若无
// 此标记 peek 会把刚压入（或返回后重新等待匹配）的栈顶当失配条目丢掉，
// 按钮永远不出现。标记在条目首次匹配成功时清除；被更新的跳转覆盖时自愈。
const pendingArrivals = new Map<string, ForeignKeyDrillBackEntry>();

function stackTopEntry(tabId: string): ForeignKeyDrillBackEntry | undefined {
  const stack = stacks.get(tabId);
  return stack?.[stack.length - 1];
}

function removeEntry(tabId: string, entry: ForeignKeyDrillBackEntry): void {
  const stack = stacks.get(tabId);
  if (!stack) return;
  const index = stack.lastIndexOf(entry);
  if (index >= 0) stack.splice(index, 1);
  if (!stack.length) stacks.delete(tabId);
  if (pendingArrivals.get(tabId) === entry) pendingArrivals.delete(tabId);
}

/**
 * 压入一个返回点，返回"经栈读出的引用"。调用方在跳转失败时必须用该引用
 * 调 removeForeignKeyDrillBackEntry 撤回——否则失败的跳转会留下永远隐藏的
 * 死条目（pendingArrivals 会把栈顶判为未落地而永不匹配）。
 */
export function pushForeignKeyDrillBack(tabId: string, entry: ForeignKeyDrillBackEntry): ForeignKeyDrillBackEntry {
  const stack = stacks.get(tabId) ?? [];
  stack.push(entry);
  stacks.set(tabId, stack.slice(-MAX_FOREIGN_KEY_DRILL_BACK));
  // stacks 是 reactive Map：从栈里读出的条目是代理对象，而 entry 是原始
  // 引用——必须统一存"经栈读出的引用"，否则 peek 里的 === 恒为 false。
  const stored = stackTopEntry(tabId)!;
  pendingArrivals.set(tabId, stored);
  return stored;
}

/** 撤回一个已压入的返回点（跳转失败时的清理路径；按引用精确匹配） */
export function removeForeignKeyDrillBackEntry(tabId: string, entry: ForeignKeyDrillBackEntry): void {
  removeEntry(tabId, entry);
}

/** 丢弃某个 tab 的全部返回点（tab 关闭时调用，避免 Map 泄漏） */
export function forgetForeignKeyDrillBack(tabId: string): void {
  stacks.delete(tabId);
  pendingArrivals.delete(tabId);
  pendingViewReplays.delete(tabId);
}

/** 返回导航发起后把（弹出后的）栈顶重新标记为等待落地：恢复途中 tab 内容被改写，期间不可把它当失配丢弃 */
export function markForeignKeyDrillBackPendingArrival(tabId: string): void {
  const top = stackTopEntry(tabId);
  if (top) pendingArrivals.set(tabId, top);
}

export function foreignKeyDrillBackEntries(tabId: string): readonly ForeignKeyDrillBackEntry[] {
  return stacks.get(tabId) ?? [];
}

/** 不出栈地找下一个可返回条目（同时丢弃栈顶已失配的过期条目；落地前的条目只隐藏不丢弃） */
export function peekForeignKeyDrillBack(tabId: string, matches: (entry: ForeignKeyDrillBackEntry) => boolean): ForeignKeyDrillBackEntry | null {
  const stack = stacks.get(tabId);
  if (!stack) return null;
  let entry = stack[stack.length - 1] ?? null;
  while (entry) {
    if (matches(entry)) {
      if (pendingArrivals.get(tabId) === entry) pendingArrivals.delete(tabId);
      return entry;
    }
    if (pendingArrivals.get(tabId) === entry) return null;
    stack.pop();
    entry = stack[stack.length - 1] ?? null;
  }
  if (!stack.length) {
    stacks.delete(tabId);
    pendingArrivals.delete(tabId);
  }
  return null;
}

export function popForeignKeyDrillBack(tabId: string, matches: (entry: ForeignKeyDrillBackEntry) => boolean): ForeignKeyDrillBackEntry | null {
  const entry = peekForeignKeyDrillBack(tabId, matches);
  if (entry) removeEntry(tabId, entry);
  return entry;
}

/**
 * table-data 跳转前从 tab 捕获可恢复目标：表身份 + 当时的筛选（whereInput）、
 * 排序（orderByInput/structuredOrderByInput）与分页（resultPageLimit/Offset）。
 * 列筛选以 whereInput 呈现（数据 tab 的条件编辑器把每列规则编译进该条件），
 * 返回时随 SQL 一起重建；只有本地排序等网格内状态由 view 快照另行兜底。
 */
export function foreignKeyDrillTableTargetFromTab(tab: ForeignKeyDrillBackTab): NavigationTarget | null {
  const tableName = tab.tableMeta?.tableName;
  if (!tab.connectionId || !tab.database || !tableName) return null;
  return {
    connectionId: tab.connectionId,
    database: tab.database,
    catalog: tab.tableMeta?.catalog ?? tab.catalog,
    schema: tab.tableMeta?.schema ?? tab.schema,
    tableName,
    tableType: tab.tableMeta?.tableType,
    whereInput: tab.whereInput || undefined,
    orderByInput: tab.orderByInput || undefined,
    structuredOrderByInput: tab.structuredOrderByInput || undefined,
    page: tab.resultPageLimit != null || tab.resultPageOffset != null ? { limit: tab.resultPageLimit, offset: tab.resultPageOffset } : undefined,
  };
}

export function foreignKeyDrillBackEntryMatchesTab(entry: ForeignKeyDrillBackEntry, tab: ForeignKeyDrillBackTab): boolean {
  if (entry.restore.kind === "tableTarget") {
    const arrivedAt = entry.arrivedAt;
    if (!arrivedAt) return false;
    return (
      tab.mode === "data" &&
      tab.connectionId === arrivedAt.connectionId &&
      tab.database === arrivedAt.database &&
      (tab.tableMeta?.catalog ?? tab.catalog ?? "") === (arrivedAt.catalog ?? "") &&
      (tab.tableMeta?.schema ?? tab.schema ?? "") === (arrivedAt.schema ?? "") &&
      tab.tableMeta?.tableName === arrivedAt.tableName
    );
  }
  // Multi-result tabs keep the tab-level resultBaseSql on the batch (group) SQL
  // when a group member is replaced in place, so comparing against it never
  // matches the drilled-in result. The SQL behind the DISPLAYED result
  // (`result?.sourceStatement`) is the canonical arrival identity in both
  // layouts — same helper the grid itself uses (resultSqlForGrid).
  return !!entry.arrivedSql && drillBackPaneSqlIdentity(resultSqlForGrid(tab)) === drillBackPaneSqlIdentity(entry.arrivedSql);
}

/**
 * 语句归一化的比对口径：构建器生成的 SELECT 以 `;` 结尾（LimitOffset 形态），
 * 而结果面板的两类身份一个含分号（单结果的 resultBaseSql 直存构建 SQL）、
 * 一个不含（sourceStatement 经语句切分剥掉终止分号与首尾空白）。匹配键两侧
 * 都去掉尾部分号/空白后比较，两种面板身份同时成立；批次 SQL 与成员语句依旧
 * 不相等，不会误配。
 */
function drillBackPaneSqlIdentity(sql: string): string {
  return sql.trim().replace(/[\s;]+$/, "");
}

// ---- 返回落地的视口重放交接 ----

/**
 * 返回导航发起后，执行方（openTableTarget 的复用路径 / executeTabSql）会先把
 * tab.result 置空再等新结果落地——data tab 的网格随 v-if 卸载重挂，query tab
 * 的网格实例也可能随 result key 换代。发起返回的旧实例随后直接重放会写进已
 * 卸载的 scroller 而静默失效。这里按 tab 交接：发起方把弹出条目携带的视口
 * 快照入队，落地后的（可能是重挂后的）网格实例在结果就绪时取出重放；probe
 * 失配即放弃（干净起点，同 replayForeignKeyDrillBackView 的既有语义）。
 */
const pendingViewReplays = new Map<string, ForeignKeyDrillBackView>();

export function queueForeignKeyDrillBackViewForReplay(tabId: string, view: ForeignKeyDrillBackView | undefined): void {
  if (!view) return;
  pendingViewReplays.set(tabId, view);
}

export function takeForeignKeyDrillBackViewForReplay(tabId: string): ForeignKeyDrillBackView | undefined {
  const view = pendingViewReplays.get(tabId);
  if (view) pendingViewReplays.delete(tabId);
  return view;
}
