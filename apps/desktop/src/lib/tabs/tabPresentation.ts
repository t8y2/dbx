import { useConnectionStore } from "@/stores/connectionStore";
import { mysqlDataCharsetEnabled } from "@/lib/connection/mysqlDataCharset";
import { useSettingsStore } from "@/stores/settingsStore";
import { hexToRgba } from "@/lib/common/color";
import { isLegacyWebView } from "@/lib/ui/legacyWebView";
import type { CSSProperties } from "vue";
import { findConnectionGroupPath } from "@/lib/sidebar/sidebarLayout";
import { activeTabSidebarTarget, findNodePathForTarget } from "@/lib/sidebar/sidebarActiveTabTarget";
import { supportsConnectionDatabaseInfo } from "@/lib/connection/connectionDatabaseInfo";
import { splitMongoCommandRanges } from "@/lib/mongo/mongoShellCommand";
import { executableStatementRanges, splitSqlStatementRanges, sqlStatementParameterOptionsForCompatibility, type SqlTextRange } from "@/lib/sql/sqlStatementRanges";
import type { SqlParameterOptions } from "@/lib/sql/sqlParameters";
import { normalizeQueryEditorPasteText } from "@/lib/editor/queryEditorLargePaste";
import { sqlTextFingerprint } from "@/lib/sql/sqlTextFingerprint";
import { isQueryExecutionErrorResult } from "@/lib/query/queryResultError";
import type { SqlErrorPosition } from "@/lib/backend/errorUtils";
import { queryResultSourceNameParts } from "@/lib/sql/queryResultSource";
import { isSqlServerVariablePreambleStatement, prependSqlServerBatchPreamble } from "@/lib/sql/sqlServerBatchPreamble";
import { insertResultRun } from "@/lib/query/results/resultRun";
import { normalizeExternalSqlPath } from "@/lib/sql/sqlFileOpen";
import type { BatchSqlExecution, ConnectionConfig, DatabaseType, QueryResult, QueryResultRun, QueryTab } from "@/types/database";
import type { ConnectionTabTitleFormat, DuplicateTabTitleMode, ResultTabNamingMode } from "@/stores/settingsStore";

type Translate = (key: string, params?: Record<string, unknown>) => string;
export type OutputView = "result" | "summary" | "explain" | "chart";
const TABLE_COMMENT_TOOLTIP_MAX_LENGTH = 50;

function tableCommentTooltipValue(comment: string | null | undefined): string | undefined {
  const normalized = comment?.trim().replace(/\s+/g, " ");
  if (!normalized) return undefined;
  const characters = Array.from(normalized);
  return characters.length <= TABLE_COMMENT_TOOLTIP_MAX_LENGTH ? normalized : `${characters.slice(0, TABLE_COMMENT_TOOLTIP_MAX_LENGTH - 1).join("")}…`;
}

function connectionUsername(connection: ConnectionConfig | undefined): string {
  const direct = connection?.username?.trim();
  if (direct) return direct;
  const externalAuth = (connection?.external_config as { auth?: { username?: unknown } } | undefined)?.auth;
  if (typeof externalAuth?.username === "string") {
    const externalUsername = externalAuth.username.trim();
    if (externalUsername) return externalUsername;
  }
  return "";
}

/**
 * Formats the connection label shown on database connection tabs according to
 * `connectionTabTitleFormat`. Connections without a username (e.g. SQLite or
 * password-only Redis) gracefully fall back to the connection name.
 */
export function formatConnectionDisplayName(connection: ConnectionConfig | undefined, fallbackName: string, format: ConnectionTabTitleFormat = useSettingsStore().editorSettings.connectionTabTitleFormat): string {
  const name = connection?.name || fallbackName;
  if (format !== "user-at-connection") return name;
  const username = connectionUsername(connection);
  if (!username || name.startsWith(`${username}@`)) return name;
  return `${username}@${name}`;
}

export function connectionDisplayName(connectionId: string): string {
  const connectionStore = useConnectionStore();
  return formatConnectionDisplayName(connectionStore.getConfig(connectionId), connectionId);
}

export function connectionGroupDisplayName(connectionId: string, t: Translate): string | undefined {
  const connectionStore = useConnectionStore();
  const path = findConnectionGroupPath(connectionStore.sidebarLayout, connectionId);
  if (path === null) return undefined;
  return path.join(" / ") || t("connectionGroup.ungroupedLabel");
}

export function connectionColor(connectionId: string): string {
  const connectionStore = useConnectionStore();
  return connectionStore.getConfig(connectionId)?.color || "";
}

function tabConnectionGeneratedColor(connectionId: string): string {
  let hash = 2166136261;
  for (const character of connectionId) {
    hash ^= character.codePointAt(0)!;
    hash = Math.imul(hash, 16777619);
  }
  const hue = (hash >>> 0) % 360;
  const saturation = 68;
  const lightness = 52;
  const chroma = (1 - Math.abs((2 * lightness) / 100 - 1)) * (saturation / 100);
  const hueSector = hue / 60;
  const x = chroma * (1 - Math.abs((hueSector % 2) - 1));
  const match = lightness / 100 - chroma / 2;
  const [red, green, blue] = hueSector < 1 ? [chroma, x, 0] : hueSector < 2 ? [x, chroma, 0] : hueSector < 3 ? [0, chroma, x] : hueSector < 4 ? [0, x, chroma] : hueSector < 5 ? [x, 0, chroma] : [chroma, 0, x];
  return `#${[red, green, blue]
    .map((channel) =>
      Math.round((channel + match) * 255)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

/** Returns a stable visual identity for a tab's connection when no custom color is set. */
export function tabConnectionColor(connectionId: string): string {
  const configured = connectionColor(connectionId);
  if (configured) return configured;
  return tabConnectionGeneratedColor(connectionId);
}

export function isConnectionReadonly(connectionId: string): boolean {
  const connectionStore = useConnectionStore();
  const connection = connectionStore.getConfig(connectionId);
  return mysqlDataCharsetEnabled(connection) || connection?.read_only === true;
}

function jdbcTargetLabel(connection: ConnectionConfig): string {
  const url = connection.connection_string?.trim() || "";
  const serviceMatch = url.match(/@\/\/[^/?;]+\/([^?;]+)/);
  if (serviceMatch?.[1]) return serviceMatch[1];
  const sidMatch = url.match(/@[^:]+:\d+:([^?;]+)/);
  if (sidMatch?.[1]) return sidMatch[1];
  const pathMatch = url.match(/^jdbc:[^:]+:\/\/[^/?;]+\/([^?;]+)/);
  if (pathMatch?.[1]) return pathMatch[1];
  return connection.driver_label || "JDBC";
}

export function databaseDisplayNameForTab(connectionId: string, database: string, t: Translate): string {
  const connectionStore = useConnectionStore();
  const connection = connectionStore.getConfig(connectionId);
  if (connection?.db_type === "redis" && database !== "") return `db${database}`;
  if (connection?.db_type === "jdbc" && !database) return jdbcTargetLabel(connection);
  return database || t("editor.noDatabase");
}

export function isPreviewTab(tab: QueryTab): boolean {
  const connectionStore = useConnectionStore();
  const config = connectionStore.getConfig(tab.connectionId);
  // Tolerant of a config that has no name yet (partially loaded or migrated
  // connection): such a tab is simply not a preview tab.
  return Boolean(config?.name?.startsWith("[Preview]"));
}

function queryTitle(tab: QueryTab): string | undefined {
  if (tab.customTitle || tab.savedSqlId || tab.objectSource) return tab.title.trim() || undefined;
  return undefined;
}

export function isEventObjectBrowserTab(tab: QueryTab): boolean {
  return tab.mode === "objects" && (tab.objectBrowser?.initialObjectFilter === "events" || tab.objectBrowser?.eventName !== undefined || tab.objectBrowser?.eventCreateRequestId !== undefined);
}

/**
 * Longest custom suffix accepted by the tab suffix editor.
 *
 * The suffix keeps its full width until the whole title area is used up: the
 * title shortens first, and only then does the suffix itself end in an ellipsis.
 * 8 characters fit completely in every `tabMaxWidth` preset from 240px up, even
 * with pin and read-only controls; the narrowest presets may ellipsize it, and the
 * tab tooltip always shows the full text.
 */
export const TAB_TITLE_SUFFIX_MAX_LENGTH = 8;

/** A tab label split so the suffix can be rendered without being truncated. */
export interface TabTitleParts {
  base: string;
  suffix: string;
}

export function joinTabTitleParts(parts: TabTitleParts): string {
  return parts.suffix ? `${parts.base} ${parts.suffix}` : parts.base;
}

/**
 * Display titles for a whole tab list.
 *
 * Tabs whose plain title collides (most obviously several query tabs on the
 * same connection and database, which all render `connection@database`) get a
 * 1-based numeric suffix so the strip stays readable. The first tab keeps no
 * suffix when its title is unique, so single-tab windows look exactly as
 * before. A tab with a user-chosen `titleSuffix` shows that instead of a number.
 *
 * 编号不在这里计算，而是由 `syncTabTitleNumbers` 一次性写进标签（见该函数）：渲染
 * 函数只看标签上已有的编号，这样关闭一个重名标签不会让后面的标签被重新编号
 * （#9938）。未分配编号的标签按原样显示。编号同时也是「该标签参与重名」的标记，
 * 具体显示成序号、连接名还是不显示由 `duplicateTabTitleMode` 决定。
 */
export function tabDisplayTitles(tabs: QueryTab[], t: Translate): Map<string, string> {
  const titles = new Map<string, string>();
  for (const [id, parts] of tabDisplayTitleParts(tabs, t)) titles.set(id, joinTabTitleParts(parts));
  return titles;
}

/**
 * Same labels as `tabDisplayTitles`, split into the title and its suffix so the
 * tab strip can truncate the title while always showing the suffix in full.
 */
export function tabDisplayTitleParts(tabs: QueryTab[], t: Translate): Map<string, TabTitleParts> {
  const parts = new Map<string, TabTitleParts>();
  const mode = useSettingsStore().editorSettings.duplicateTabTitleMode;
  const connectionNameIds = mode === "connection" ? connectionNameSuffixTabIds(tabs, t) : new Set<string>();
  for (const tab of tabs) {
    const base = tabDisplayTitle(tab, t);
    parts.set(tab.id, { base, suffix: tabTitleSuffix(tab, base, mode, connectionNameIds.has(tab.id)) });
  }
  return parts;
}

function customTitleSuffix(tab: QueryTab): string | undefined {
  return tab.titleSuffix?.trim() || undefined;
}

/**
 * 在「对象名 + 连接名」策略下，挑出真正可以用连接名当后缀的标签。
 *
 * `syncTabTitleNumbers` 已经把「参与重名分组」记录在 `titleNumber` 上，这里只决定
 * 这个标记最终渲染成序号还是连接名，不在渲染路径里写标签状态。按整组判定，保证
 * 同一组不会混用两种后缀：
 * 1. 组内每个标签必须属于不同连接，否则连接名本身也重复，仍然区分不了；
 * 2. 组内标题不能已经带连接名（query 页签的完整标题就是 `连接名@数据库`，再加
 *    一次会变成 `prod@app prod`），这种情况保持序号。
 * 任一条件不满足就整组退回序号；非连接名策略下直接返回空集合，历史行为完全不变。
 */
function connectionNameSuffixTabIds(tabs: QueryTab[], t: Translate): Set<string> {
  const ids = new Set<string>();
  if (useSettingsStore().editorSettings.duplicateTabTitleMode !== "connection") return ids;

  const groups = new Map<string, { tab: QueryTab; base: string }[]>();
  for (const tab of tabs) {
    const base = tabDisplayTitle(tab, t);
    const key = `${tab.mode || "query"}\u0000${base}`;
    const group = groups.get(key);
    if (group) group.push({ tab, base });
    else groups.set(key, [{ tab, base }]);
  }

  for (const group of groups.values()) {
    const candidates = group.filter(({ tab, base }) => !customTitleSuffix(tab) && tabTitleNumber(tab, base) !== undefined);
    if (candidates.length === 0) continue;
    const names = candidates.map(({ tab }) => connectionDisplayName(tab.connectionId));
    if (new Set(names).size !== names.length) continue;
    if (names.some((name, index) => candidates[index]!.base.includes(name))) continue;
    for (const { tab } of candidates) ids.add(tab.id);
  }
  return ids;
}

/** The suffix a tab currently shows: its custom one, else the automatic disambiguator. */
function tabTitleSuffix(tab: QueryTab, title: string, mode: DuplicateTabTitleMode, useConnectionName = false): string {
  const custom = customTitleSuffix(tab);
  if (custom) return custom;
  if (mode === "none") return "";
  const number = tabTitleNumber(tab, title);
  if (number === undefined) return "";
  return useConnectionName ? connectionDisplayName(tab.connectionId) : String(number);
}

/**
 * Finds another open tab that would show exactly the same label as `target`
 * once `suffix` is applied to it — same title and same suffix, whether the other
 * tab's suffix is custom, a connection name or an automatic number.
 */
export function findTabWithSameTitleSuffix(tabs: QueryTab[], target: QueryTab, suffix: string, t: Translate): QueryTab | undefined {
  const wanted = suffix.trim();
  if (!wanted) return undefined;
  const base = tabDisplayTitle(target, t);
  const targetMode = target.mode || "query";
  const duplicateMode = useSettingsStore().editorSettings.duplicateTabTitleMode;
  const connectionNameIds = duplicateMode === "connection" ? connectionNameSuffixTabIds(tabs, t) : new Set<string>();
  return tabs.find((tab) => tab.id !== target.id && (tab.mode || "query") === targetMode && tabDisplayTitle(tab, t) === base && tabTitleSuffix(tab, base, duplicateMode, connectionNameIds.has(tab.id)) === wanted);
}

function tabTitleNumber(tab: QueryTab, title: string): number | undefined {
  if (isPreviewTab(tab)) return undefined;
  return tab.titleNumber !== undefined && tab.titleNumberKey === title ? tab.titleNumber : undefined;
}

/**
 * Assigns the stable numeric suffix used by `tabDisplayTitles` to every tab
 * whose plain title collides with another tab's.
 *
 * The number is minted once — when the collision first appears — and is never
 * recycled afterwards: closing the middle tab of `x 1 / x 2 / x 3` leaves
 * `x 1 / x 3` instead of renumbering the survivor to `x 2` (#9938), and a newly
 * created tab continues after the highest number still in use (so the next tab
 * there becomes `x 4`). A tab that no longer collides and was never numbered
 * stays unsuffixed, which keeps single-tab windows unchanged, while a tab that
 * carries a number keeps it until it is closed.
 *
 * Tabs with a custom `titleSuffix` are skipped: they show that suffix instead of a
 * number and do not count towards the numbered group.
 *
 * Callers own the tab list, so this runs from the store whenever the list or
 * any contributing title changes — never from a render/computed path.
 */
export function syncTabTitleNumbers(tabs: QueryTab[], t: Translate): void {
  const groups = new Map<string, QueryTab[]>();
  // Custom suffixes already shown under each title, so a freshly minted number
  // never lands on a label another tab has claimed (e.g. a custom suffix "2").
  const customSuffixes = new Map<string, Set<string>>();
  for (const tab of tabs) {
    if (isPreviewTab(tab)) continue;
    const title = tabDisplayTitle(tab, t);
    const groupKey = `${tab.mode || "query"}\u0000${title}`;
    const custom = customTitleSuffix(tab);
    if (custom) {
      // A custom suffix replaces the number, so the tab leaves the numbering
      // pool. Dropping its old number means clearing the suffix later mints a
      // fresh one instead of resurrecting a stale value.
      tab.titleNumber = undefined;
      tab.titleNumberKey = undefined;
      const used = customSuffixes.get(groupKey);
      if (used) used.add(custom);
      else customSuffixes.set(groupKey, new Set([custom]));
      continue;
    }
    const group = groups.get(groupKey);
    if (group) group.push(tab);
    else groups.set(groupKey, [tab]);
  }

  for (const [groupKey, group] of groups) {
    const title = groupKey.slice(groupKey.indexOf("\u0000") + 1);
    const numbered = group.filter((tab) => tabTitleNumber(tab, title) !== undefined);
    if (group.length < 2 && numbered.length === 0) {
      // A lone, never-numbered tab shows its plain title; drop a number that a
      // previous title left behind so state does not accumulate stale suffixes.
      for (const tab of group) {
        if (tab.titleNumber !== undefined) {
          tab.titleNumber = undefined;
          tab.titleNumberKey = undefined;
        }
      }
      continue;
    }
    let next = numbered.reduce((highest, tab) => Math.max(highest, tab.titleNumber ?? 0), 0) + 1;
    for (const tab of group) {
      if (tabTitleNumber(tab, title) !== undefined) continue;
      while (customSuffixes.get(groupKey)?.has(String(next))) next += 1;
      tab.titleNumber = next;
      tab.titleNumberKey = title;
      next += 1;
    }
  }
}

export function tabDisplayTitle(tab: QueryTab, t: Translate): string {
  const database = databaseDisplayNameForTab(tab.connectionId, tab.database, t);
  const settingsStore = useSettingsStore();
  const compact = settingsStore.editorSettings.compactTabTitle;
  if (isPreviewTab(tab)) return tab.title;
  if (useConnectionStore().getConfig(tab.connectionId)?.db_type === "redis") {
    // Redis query tabs normally identify their logical database (db0/db1), but a
    // saved SQL file or external SQL file is a document: show its file title
    // instead, otherwise every Redis file tab looks like the same database.
    if (!tab.isDefaultQuery && (tab.savedSqlId || tab.externalSqlPath) && tab.title.trim()) return tab.title;
    return tab.database ? database : connectionDisplayName(tab.connectionId);
  }
  if (tab.mode === "data" && tab.tableMeta?.tableName) {
    if (compact) return tab.tableMeta.tableName;
    const schema = tab.tableMeta.schema || tab.schema;
    const suffix = schema && schema !== tab.database ? `@${database}.${schema}` : `@${database}`;
    return `${tab.tableMeta.tableName}${suffix}`;
  }
  if (tab.mode === "query") {
    const title = queryTitle(tab);
    const source = tab.objectSource ?? tab.sourceLoad?.request;
    if (settingsStore.editorSettings.hideProcedureTabSignatures && source?.objectType === "PROCEDURE" && source.signature) {
      const sourceTitle = `Source - ${source.name}`;
      if (title === `${sourceTitle}(${source.signature})`) return sourceTitle;
    }
    if (title) return title;
    if (compact) return connectionDisplayName(tab.connectionId);
    const hasDatabase = Boolean(tab.database?.trim());
    const schema = tab.schema?.trim();
    let scope = database;
    if (schema && schema !== tab.database) {
      scope = hasDatabase ? `${database}.${schema}` : schema;
    }
    if (tab.catalog?.trim()) {
      scope = `${tab.catalog.trim()}.${scope}`;
    }
    return `${connectionDisplayName(tab.connectionId)}@${scope}`;
  }
  if (tab.mode === "mongo" && tab.sql) {
    if (compact) return tab.sql;
    return `${tab.sql}@${database}`;
  }
  if (tab.mode === "mongo-gridfs") {
    if (compact) return t("tabs.gridfs");
    return `${t("tabs.gridfs")}@${database}`;
  }
  if (tab.mode === "mongo-bucket") {
    const bucketName = tab.mongoBucket?.bucketName || tab.sql || tab.title.split(".").pop() || tab.title;
    if (compact) return bucketName;
    return `${bucketName}@${database}`;
  }
  if (tab.mode === "vector" && tab.sql) {
    if (compact) return tab.sql;
    return `${tab.sql}@${database}`;
  }
  if (tab.mode === "hbase" && tab.sql) {
    if (compact) return tab.sql;
    return `${tab.sql}@${database}`;
  }
  if (tab.mode === "redis") {
    if (compact) return connectionDisplayName(tab.connectionId);
    return `${connectionDisplayName(tab.connectionId)}@${database}`;
  }
  if (tab.mode === "etcd") {
    if (compact) return connectionDisplayName(tab.connectionId);
    return `${connectionDisplayName(tab.connectionId)}@keys`;
  }
  if (tab.mode === "etcd-dashboard") {
    if (compact) return connectionDisplayName(tab.connectionId);
    return `${connectionDisplayName(tab.connectionId)}@dashboard`;
  }
  if (tab.mode === "etcd-access-control") {
    if (compact) return connectionDisplayName(tab.connectionId);
    return `${connectionDisplayName(tab.connectionId)}@${t("tabs.etcdAccessControl")}`;
  }
  if (tab.mode === "nacos-access-control") {
    if (compact) return connectionDisplayName(tab.connectionId);
    return `${connectionDisplayName(tab.connectionId)}@${t("tabs.nacosAccessControl")}`;
  }
  if (tab.mode === "zookeeper") {
    if (compact) return connectionDisplayName(tab.connectionId);
    return `${connectionDisplayName(tab.connectionId)}@keys`;
  }
  if (tab.mode === "consul") {
    if (compact) return connectionDisplayName(tab.connectionId);
    return `${connectionDisplayName(tab.connectionId)}@keys`;
  }
  if (tab.mode === "consul-overview") {
    if (compact) return connectionDisplayName(tab.connectionId);
    return `${connectionDisplayName(tab.connectionId)}@${t("consul.ui.overview")}`;
  }
  if (tab.mode === "mqtt") {
    return `${connectionDisplayName(tab.connectionId)} - ${t("connection.mqttConsoleTitle")}`;
  }
  if (tab.mode === "dolt-version-control") {
    const branch = tab.workspaceBranch?.trim();
    return `${connectionDisplayName(tab.connectionId)} VCS@${database}${branch ? `.${branch}` : ""}`;
  }
  if (tab.mode === "databases") {
    if (compact) return t("tabs.databases");
    return `${t("tabs.databases")}@${connectionDisplayName(tab.connectionId)}`;
  }
  if (tab.mode === "objects") {
    if (isEventObjectBrowserTab(tab)) {
      const eventTitle = tab.objectBrowser?.eventName || t("tree.events");
      if (compact) return eventTitle;
      return `${eventTitle}@${database}`;
    }
    const schema = tab.objectBrowser?.schema;
    const objectScope = tab.catalog ? `${tab.catalog}.${database}` : database;
    if (compact) return schema || objectScope;
    return schema ? `${schema}@${objectScope}` : objectScope;
  }
  if (tab.mode === "users") {
    if (compact) return t("tabs.users");
    return `${t("tabs.users")}@${connectionDisplayName(tab.connectionId)}`;
  }
  if (tab.mode === "database-search") {
    const scope = tab.schema ? `${database}.${tab.schema}` : database;
    if (compact) return t("databaseSearch.title");
    return `${t("databaseSearch.title")}@${scope}`;
  }
  return tab.title;
}

function loadedSidebarTableComment(tab: QueryTab, connectionStore: ReturnType<typeof useConnectionStore>): string | null | undefined {
  const target = activeTabSidebarTarget(tab);
  if (target?.type !== "table") return;
  const schema = target.schema || target.database;
  if (!schema) return;
  const root = connectionStore.findConnectionNode(tab.connectionId);
  if (!root?.children?.length) return;
  // Keep missing schema information from selecting a same-named table in a different schema.
  const path = findNodePathForTarget({ ...target, schema, catalog: tab.tableMeta?.catalog ?? target.catalog }, root.children);
  return path ? path[path.length - 1]?.comment : undefined;
}

export function tabTooltipLines(tab: QueryTab, t: Translate): { label: string; value: string }[] {
  const connName = connectionDisplayName(tab.connectionId);
  const groupName = connectionGroupDisplayName(tab.connectionId, t);
  const connectionStore = useConnectionStore();
  const connection = connectionStore.getConfig(tab.connectionId);
  const isPluginTab = tab.mode === "plugin-workbench" || tab.mode === "plugin-filesystem";
  const database = isPluginTab ? tab.database || connection?.database || "" : tab.database;
  const showDatabase = (!connection || supportsConnectionDatabaseInfo(connection.db_type)) && (!isPluginTab || Boolean(database.trim()));
  const lines: { label: string; value: string }[] = [
    { label: t("tabs.tooltipConnection"), value: connName },
    ...(groupName ? [{ label: t("tabs.tooltipGroup"), value: groupName }] : []),
    ...(showDatabase ? [{ label: t("tabs.tooltipDatabase"), value: databaseDisplayNameForTab(tab.connectionId, database, t) }] : []),
  ];
  const schema = tab.schema?.trim() || (tab.mode === "objects" ? tab.objectBrowser?.schema?.trim() : tab.tableMeta?.schema?.trim());
  if (schema && (tab.mode === "objects" || schema !== database)) {
    lines.push({ label: t("tabs.tooltipSchema"), value: schema });
  }
  if (tab.mode === "query" && queryTitle(tab)) {
    lines.unshift({ label: t("tabs.tooltipTitle"), value: tab.title });
  }
  // The suffix can be ellipsized in a narrow tab, so the tooltip is where its full text lives.
  const customSuffix = customTitleSuffix(tab);
  if (customSuffix) lines.unshift({ label: t("tabs.tooltipSuffix"), value: customSuffix });
  if (tab.mode === "query" && tab.externalSqlPath) {
    lines.push({ label: t("tabs.tooltipFilePath"), value: tab.externalSqlPath });
    if (tab.externalSqlFileMissing) lines.push({ label: t("tabs.tooltipFileStatus"), value: t("tabs.externalFileMissing") });
  }
  if (tab.mode === "data" && tab.tableMeta?.tableName) {
    lines.push({ label: t("tabs.tooltipTable"), value: tab.tableMeta.tableName });
    const comment = tableCommentTooltipValue(tab.tableComment === undefined ? loadedSidebarTableComment(tab, connectionStore) : tab.tableComment);
    if (comment) {
      lines.push({ label: t("tabs.tooltipTableComment"), value: comment });
    }
  }
  if (tab.mode === "mongo" && tab.sql) {
    lines.push({ label: t("tabs.tooltipCollection"), value: tab.sql });
  }
  if (tab.mode === "mongo-gridfs") {
    lines.push({ label: t("tabs.gridfs"), value: t("tabs.gridfs") });
  }
  if (tab.mode === "mongo-bucket") {
    lines.push({ label: t("tabs.gridfs"), value: tab.mongoBucket?.bucketName || tab.sql || tab.title });
  }
  if (tab.mode === "vector" && tab.sql) {
    lines.push({ label: t("tabs.tooltipCollection"), value: tab.sql });
  }
  if (tab.mode === "hbase" && tab.sql) {
    lines.push({ label: t("tabs.tooltipTable"), value: tab.sql });
  }
  return lines;
}

type ResultSourceFields = Pick<QueryResult, "sourceLabel" | "sourceLabelKind" | "sourceQualifier" | "sourceName">;
type ResultNamingOptions = { includeSourceDatabase?: boolean; namingMode?: ResultTabNamingMode; preferComments?: boolean };

function resultSourceLabel(result: ResultSourceFields, includeSourceDatabase: boolean): string | undefined {
  if (result.sourceName) {
    if (!includeSourceDatabase) return result.sourceName;
    return result.sourceQualifier ? `${result.sourceQualifier}.${result.sourceName}` : result.sourceName;
  }
  return result.sourceLabelKind === "comment" ? undefined : result.sourceLabel;
}

function resultNamingLabel(result: ResultSourceFields, options: ResultNamingOptions): string | undefined {
  if (options.namingMode === "ordinal") return undefined;
  const commentLabel = result.sourceLabelKind === "comment" ? result.sourceLabel : undefined;
  if (options.namingMode === "comment") return commentLabel;
  if (options.preferComments !== false && commentLabel) return commentLabel;
  return resultSourceLabel(result, options.includeSourceDatabase !== false);
}

export function middleEllipsis(value: string, maxLength = 24): string {
  if (value.length <= maxLength) return value;
  if (maxLength <= 3) return ".".repeat(Math.max(0, maxLength));
  const visibleLength = maxLength - 3;
  const startLength = Math.ceil(visibleLength / 2);
  const endLength = Math.floor(visibleLength / 2);
  const end = endLength > 0 ? value.slice(-endLength) : "";
  return `${value.slice(0, startLength)}...${end}`;
}

// 无来源对象的结果（如外层 SELECT * FROM (...) 包装查询）页签 tooltip 会回退到 SQL 文本；
// 整条语句会把浮层撑成遮挡工作区的巨块并拦截点击，这里折叠空白并限制长度 (#13266)
export function sourceStatementTooltip(statement: string | undefined, maxLength = 160): string | undefined {
  const singleLine = statement?.replace(/\s+/g, " ").trim();
  if (!singleLine) return undefined;
  return singleLine.length > maxLength ? `${singleLine.slice(0, maxLength)}…` : singleLine;
}

export function queryResultSqlWithPreamble(result: Pick<QueryResult, "sourceStatement" | "sourcePreamble"> | undefined): string | undefined {
  if (!result?.sourceStatement || queryResultHasAmbiguousSourceResult(result)) return undefined;
  return prependSqlServerBatchPreamble(result.sourcePreamble, result.sourceStatement);
}

function queryResultHasAmbiguousSourceResult(result: Pick<QueryResult, "sourceStatement" | "sourcePreamble" | "sourceStatementAmbiguous"> | undefined): boolean {
  // 旧快照可能已保存了带序列取值的前置语句。
  if (result?.sourcePreamble) {
    const statements = splitSqlStatementRanges(result.sourcePreamble, "sqlserver");
    if (!statements.length || !statements.every(({ sql }) => isSqlServerVariablePreambleStatement(sql))) return true;
  }
  return !!result && !result.sourceStatement && result.sourceStatementAmbiguous === true;
}

/** A result with no safe individual replay target (multi-statement SQL Server batch). */
export function queryResultHasAmbiguousSource(tab: Pick<QueryTab, "result">): boolean {
  return queryResultHasAmbiguousSourceResult(tab.result);
}

/**
 * An ambiguous result may only be written by a full export when its cached
 * rows are provably complete; otherwise the export must ask the user to run
 * the intended SELECT explicitly instead of writing a partial snapshot.
 */
export function queryResultAmbiguousIncompleteForFullExport(result: QueryResult | undefined): boolean {
  if (!queryResultHasAmbiguousSourceResult(result)) return false;
  return result!.truncated === true || result!.has_more === true || result!.page_has_more === true || !!result!.large_value_cells?.length || !!result!.large_value_refs?.length || !!result!.sqlPage;
}

export function resultSqlForGrid(tab: Pick<QueryTab, "result" | "resultBaseSql" | "lastExecutedSql" | "sql">): string {
  if (queryResultHasAmbiguousSource(tab)) return "";
  return queryResultSqlWithPreamble(tab.result) || tab.resultBaseSql || tab.lastExecutedSql || tab.sql;
}

/**
 * Resolves a result's executed statement back to its current editor range.
 * A stale or ambiguous source is ignored instead of highlighting a different
 * statement that happens to have the same text.
 */
export function resultSourceRange(editorSql: string, result: Pick<QueryResult, "sourceStatement" | "sourceFrom" | "sourceTo"> | undefined, resultIndex: number | undefined, databaseType?: DatabaseType, parameterOptions?: SqlParameterOptions): SqlTextRange | undefined {
  const sourceStatement = result?.sourceStatement;
  if (!sourceStatement) return undefined;
  if (typeof result.sourceFrom === "number" && typeof result.sourceTo === "number" && editorSql.slice(result.sourceFrom, result.sourceTo) === sourceStatement) {
    return { from: result.sourceFrom, to: result.sourceTo, sql: sourceStatement };
  }

  const statements = statementRanges(editorSql, databaseType, parameterOptions);
  const indexed = typeof resultIndex === "number" ? statements[resultIndex] : undefined;
  if (indexed?.sql === sourceStatement) {
    return { from: indexed.from, to: indexed.to, sql: indexed.sql };
  }

  const matches = statements.filter((statement) => statement.sql === sourceStatement);
  if (matches.length !== 1) return undefined;
  const [match] = matches;
  return { from: match.from, to: match.to, sql: match.sql };
}

export type StatementExecutionMarkerStatus = "running" | "success" | "error";

export interface StatementExecutionMarker {
  from: number;
  status: StatementExecutionMarkerStatus;
  successCount: number;
  errorCount: number;
  runningCount?: number;
}

export function sameStatementExecutionMarkers(a: readonly StatementExecutionMarker[], b: readonly StatementExecutionMarker[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((marker, index) => {
    const other = b[index];
    return marker.from === other.from && marker.status === other.status && marker.successCount === other.successCount && marker.errorCount === other.errorCount && (marker.runningCount ?? 0) === (other.runningCount ?? 0);
  });
}

function lineStartOffset(sql: string, from: number): number {
  return sql.lastIndexOf("\n", Math.max(0, from - 1)) + 1;
}

function statementRanges(sql: string, databaseType?: DatabaseType, parameterOptions?: SqlParameterOptions): SqlTextRange[] {
  if (databaseType === "redis") return executableStatementRanges(sql, databaseType);
  if (databaseType === "mongodb") return splitMongoCommandRanges(sql).map(({ from, to, text }) => ({ from, to, sql: text }));
  return splitSqlStatementRanges(sql, databaseType, parameterOptions ?? sqlStatementParameterOptionsForCompatibility(databaseType));
}

// 只把可定位的整篇或连续选区映射回编辑器。重试、错误定位仍使用提交后的文本和区间。
export function parameterMarkerLineOffsets(editorSql: string, template: string, sourceOffset: number | undefined, count: number, databaseType?: DatabaseType, parameterOptions?: SqlParameterOptions): number[] {
  const document = normalizeQueryEditorPasteText(editorSql);
  const original = normalizeQueryEditorPasteText(template);
  const source = sourceOffset === undefined ? original.trim() : original;
  const start = sourceOffset ?? document.length - document.trimStart().length;
  if (sourceOffset === undefined ? document.trim() !== source : !document.startsWith(source, start)) return [];
  const statements = statementRanges(source, databaseType, parameterOptions);
  if (statements.length !== count) return [];
  return statements.map((statement) => lineStartOffset(document, start + statement.from));
}

function liveStatementExecutionMarkers(editorSql: string, batch: BatchSqlExecution): StatementExecutionMarker[] {
  if (sqlTextFingerprint(editorSql) !== batch.editorFingerprint || batch.total === 0) return [];
  const byLine = new Map<number, { success: number; error: number; running: number }>();
  for (const item of batch.items) {
    if (item.status !== "running" && item.status !== "success" && item.status !== "error") continue;
    if (!batch.parameterMarkerOffsets && editorSql.slice(item.from, item.to) !== item.sql) continue;
    const from = batch.parameterMarkerOffsets ? batch.parameterMarkerOffsets[item.statementIndex] : lineStartOffset(editorSql, item.from);
    if (from === undefined) continue;
    const current = byLine.get(from) ?? { success: 0, error: 0, running: 0 };
    current[item.status] += 1;
    byLine.set(from, current);
  }
  return [...byLine.entries()]
    .sort(([a], [b]) => a - b)
    .map(([from, counts]) => ({
      from,
      status: counts.error > 0 ? "error" : counts.running > 0 ? "running" : "success",
      successCount: counts.success,
      errorCount: counts.error,
      ...(counts.running > 0 ? { runningCount: counts.running } : {}),
    }));
}

export function statementExecutionMarkers(
  editorSql: string,
  results: QueryResult[] | undefined,
  databaseType?: DatabaseType,
  submittedSql = editorSql,
  executionEditorFingerprint = sqlTextFingerprint(editorSql),
  batch?: BatchSqlExecution,
  parameterOptions?: SqlParameterOptions,
): StatementExecutionMarker[] {
  if (batch?.items.length) return liveStatementExecutionMarkers(editorSql, batch);
  if (!results?.length || sqlTextFingerprint(editorSql) !== executionEditorFingerprint) return [];
  const submittedStatements = statementRanges(submittedSql, databaseType, parameterOptions);
  if (submittedStatements.length <= 1) return [];
  const submittedStatementTexts = new Set(submittedStatements.map((statement) => statement.sql));

  const byLine = new Map<number, { success: number; error: number }>();
  for (const result of results) {
    if (result.server_message === true || !result.sourceStatement) continue;
    const statementIndex = result.statement_index;
    if (statementIndex !== undefined && (!Number.isInteger(statementIndex) || statementIndex < 0)) continue;
    const absoluteRange =
      Number.isInteger(result.sourceFrom) && Number.isInteger(result.sourceTo) && result.sourceFrom! >= 0 && result.sourceTo! > result.sourceFrom! && result.sourceTo! <= editorSql.length && editorSql.slice(result.sourceFrom, result.sourceTo) === result.sourceStatement
        ? { from: result.sourceFrom!, to: result.sourceTo!, sql: result.sourceStatement }
        : undefined;
    // Manual transactions and non-streaming drivers can omit statement indexes.
    // Their preserved editor ranges still identify the executed selection; never
    // infer an unindexed result's position from its order in the result array.
    if (statementIndex === undefined) {
      if ((!absoluteRange && result.parameterMarkerLine === undefined) || !submittedStatementTexts.has(result.sourceStatement)) continue;
    } else if (submittedStatements[statementIndex]?.sql !== result.sourceStatement) continue;
    const range = absoluteRange ?? (submittedSql === editorSql && statementIndex !== undefined ? submittedStatements[statementIndex] : undefined);
    const from = result.parameterMarkerLine ?? (range ? lineStartOffset(editorSql, range.from) : undefined);
    if (from === undefined) continue;
    const current = byLine.get(from) ?? { success: 0, error: 0 };
    if (result.execution_error === true) current.error += 1;
    else current.success += 1;
    byLine.set(from, current);
  }

  return [...byLine.entries()]
    .sort(([a], [b]) => a - b)
    .map(([from, counts]) => {
      return {
        from,
        status: counts.error > 0 ? "error" : "success",
        successCount: counts.success,
        errorCount: counts.error,
      };
    });
}

export function queryResultBaseSql(tab: Pick<QueryTab, "result" | "resultBaseSql" | "lastExecutedSql" | "sql">): string {
  return resultSqlForGrid(tab);
}

export function queryResultExecutionSql(tab: Pick<QueryTab, "result" | "resultBaseSql" | "resultSortedSql" | "lastExecutedSql" | "sql">): string {
  if (queryResultHasAmbiguousSource(tab)) return "";
  return tab.resultSortedSql || resultSqlForGrid(tab);
}

export function tabularResultItems(results: QueryResult[] | undefined, options: ResultNamingOptions = {}): { result: QueryResult; index: number; n: number; label?: string; displayLabel?: string; labelTruncated: boolean; title?: string }[] {
  if (!results) return [];
  return results
    .map((result, index) => ({ result, index }))
    .filter((item) => item.result.columns.length > 0 && item.result.server_message !== true)
    .map((item, ordinal) => {
      const displaySource = resultNamingLabel(item.result, options);
      const displayLabel = displaySource ? middleEllipsis(displaySource) : undefined;
      return {
        ...item,
        n: ordinal + 1,
        label: displaySource,
        displayLabel,
        labelTruncated: !!displaySource && displayLabel !== displaySource,
        title: item.result.sourceLabel || sourceStatementTooltip(item.result.sourceStatement),
      };
    });
}

export function activeResultRun(tab: Pick<QueryTab, "resultRuns" | "activeResultRunId">) {
  return tab.resultRuns?.find((run) => run.id === tab.activeResultRunId);
}

/**
 * 执行批次默认显示名：取该批次主结果的来源（库名.表名 / 表名）。
 * 连表查询同样取 FROM 之后的第一个物理表，与结果集页签的来源解析保持一致。
 */
function resultRunSourceLabel(run: QueryResultRun, options: ResultNamingOptions, fallback: { database?: string; databaseType?: DatabaseType }): string | undefined {
  const includeSourceDatabase = options.includeSourceDatabase !== false;
  const namingMode = options.namingMode ?? "source";
  if (namingMode === "ordinal") return undefined;
  // 优先用批次自带的来源：非活动批次的结果 payload 会被回收，payload 里的来源会丢失
  const own = run.sourceLabelKind === "comment" ? (namingMode === "comment" || options.preferComments !== false ? run.sourceLabel : undefined) : namingMode === "comment" ? undefined : includeSourceDatabase ? run.sourceLabel || run.sourceName : run.sourceName || run.sourceLabel;
  if (own) return own;
  const candidates = run.result ? [run.result, ...(run.results ?? [])] : (run.results ?? []);
  for (const result of candidates) {
    if (!result) continue;
    // 批次级来源缺失时回退到结果本身；关闭“结果集名称包含数据库名”时优先用对象名
    const label = resultNamingLabel(result, options);
    if (label) return label;
  }
  // 历史批次（功能上线前创建的）没有来源信息：用批次 SQL 重新解析，连表查询同样取第一个物理表
  if (namingMode === "source" && run.sql && fallback.databaseType) {
    const parts = queryResultSourceNameParts(run.sql, { database: fallback.database, databaseType: fallback.databaseType });
    if (parts) return includeSourceDatabase ? (parts.qualifier ? `${parts.qualifier}.${parts.name}` : parts.name) : parts.name;
  }
  return undefined;
}

export function resultRunItems(
  tab: Pick<QueryTab, "resultRuns" | "activeResultRunId" | "pendingResultRun" | "parallelResultRuns">,
  options: ResultNamingOptions & { database?: string; databaseType?: DatabaseType } = {},
): { id: string; title: string; sequence: number; active: boolean; pinned: boolean; sourceLabel?: string; pending?: boolean }[] {
  const fallback = { database: options.database, databaseType: options.databaseType };
  const seenBySource = new Map<string, number>();
  const runs = (tab.parallelResultRuns ?? []).reduce(insertResultRun, tab.resultRuns ?? []);
  const pending = tab.pendingResultRun;
  return (pending ? insertResultRun(runs, pending) : runs).map((run) => {
    const source = resultRunSourceLabel(run, options, fallback);
    let sourceLabel = source;
    if (source) {
      // 同一张表被查询多次时用序号后缀区分页签（users、users (2)…）
      const seen = (seenBySource.get(source) ?? 0) + 1;
      seenBySource.set(source, seen);
      if (seen > 1) sourceLabel = `${source} (${seen})`;
    }
    return {
      id: run.id,
      // 系统默认标题（Run N）由来源名取代；用户重命名/多库按目标命名过的标题优先
      title: run.customTitle ? run.title : "",
      sequence: run.sequence,
      active: run.id === (tab.activeResultRunId ?? pending?.id),
      ...(run === pending || tab.parallelResultRuns?.includes(run) ? { pending: true } : {}),
      pinned: run.pinned === true,
      sourceLabel,
    };
  });
}

export function resultGridCacheKey(tab: Pick<QueryTab, "id" | "activeResultRunId" | "activeResultIndex">): string {
  return `${tab.id}-${tab.activeResultRunId ?? "current"}-${tab.activeResultIndex ?? 0}`;
}

export function resultGridColumnWidthCacheKey(tab: Pick<QueryTab, "id"> & Partial<Pick<QueryTab, "activeResultIndex" | "externalSqlPath" | "savedSqlId">>): string {
  const resultIndex = tab.activeResultIndex ?? 0;
  if (tab.externalSqlPath) {
    return `result-column-width-file-${normalizeExternalSqlPath(tab.externalSqlPath)}-${resultIndex}`;
  }
  if (tab.savedSqlId) {
    return `result-column-width-saved-${tab.savedSqlId}-${resultIndex}`;
  }
  return `result-column-width-${tab.id}-${resultIndex}`;
}

export function resultGridInstanceKey(tab: Pick<QueryTab, "id" | "activeResultRunId" | "activeResultIndex" | "resultGridRevision">): string {
  return `${resultGridCacheKey(tab)}-${tab.resultGridRevision ?? "initial"}`;
}

export function resultGroupGridInstanceKeys(tab: Pick<QueryTab, "id" | "activeResultRunId" | "activeResultIndex" | "resultGridRevision" | "results">): string[] {
  if (!tab.results?.length) return [resultGridInstanceKey(tab)];
  return Array.from({ length: tab.results.length }, (_, activeResultIndex) => resultGridInstanceKey({ ...tab, activeResultIndex }));
}

export function nextExecutionSummaryView(currentView: OutputView, canShowResult: boolean): OutputView {
  if (currentView === "summary" && canShowResult) return "result";
  return "summary";
}

export type ExecutionSummaryStatus = "pending" | "running" | "success" | "error" | "skipped" | "cancelled";

/** A statement whose duration is final: only these may report a backend time. */
export function isSettledBatchStatement(status: ExecutionSummaryStatus): boolean {
  return status === "success" || status === "error" || status === "cancelled";
}

/**
 * Live elapsed time for the statement currently running inside a batch.
 * It counts from the moment the statement itself started (`startedAt`, stamped
 * when it switches to running). An item without one falls back to the batch
 * start minus the durations of the settled statements before it.
 */
export function runningStatementElapsedMs(batch: Pick<BatchSqlExecution, "startedAt" | "items">, statementIndex: number, now: number): number {
  const startedAt = batch.items[statementIndex]?.startedAt;
  if (startedAt !== undefined) return Math.max(0, now - startedAt);
  let settledMs = 0;
  for (const item of batch.items) {
    if (item.statementIndex >= statementIndex) break;
    if (isSettledBatchStatement(item.status)) settledMs += item.executionTimeMs ?? 0;
  }
  return Math.max(0, now - batch.startedAt - settledMs);
}

export interface ExecutionSummaryItem {
  result?: QueryResult;
  index: number;
  statementIndex: number;
  sql?: string;
  sourceFrom?: number;
  sourceTo?: number;
  status: ExecutionSummaryStatus;
  error?: string;
  /** Backend-reported error row/column, when the driver provides one. */
  errorPosition?: SqlErrorPosition;
  returnedColumns: number;
  returnedRows: number;
  affectedRows: number;
  rowCount: number;
  executionTimeMs: number;
  hasTabularResult: boolean;
  isError: boolean;
}

export function executionSummaryItems(tab: Pick<QueryTab, "result" | "results" | "batchSqlExecution">): ExecutionSummaryItem[] {
  const results = tab.results?.length ? tab.results : tab.result ? [tab.result] : [];
  if (tab.batchSqlExecution?.items.length) {
    const resultsByStatementIndex = new Map<number, QueryResult>();
    results.forEach((result, resultIndex) => {
      resultsByStatementIndex.set(result.statement_index ?? resultIndex, result);
    });
    return tab.batchSqlExecution.items.map((item, index) => {
      const result = resultsByStatementIndex.get(item.statementIndex);
      const returnedRows = result?.rows.length ?? 0;
      const affectedRows = item.affectedRows ?? result?.affected_rows ?? 0;
      const hasTabularResult = (result?.columns.length ?? 0) > 0;
      return {
        result,
        index,
        statementIndex: item.statementIndex,
        sql: item.sql,
        sourceFrom: item.from,
        sourceTo: item.to,
        status: item.status,
        error: item.error,
        errorPosition: item.errorDetails?.errorPosition ?? result?.error?.errorPosition,
        returnedColumns: result?.columns.length ?? 0,
        returnedRows,
        affectedRows,
        rowCount: hasTabularResult ? returnedRows : affectedRows,
        // Only a settled statement may inherit the backend time: the previous run's
        // result stays mounted while the new one executes (#10008), so a running
        // item would otherwise report the last run's duration (issue #16762).
        executionTimeMs: item.executionTimeMs ?? (isSettledBatchStatement(item.status) ? (result?.execution_time_ms ?? 0) : 0),
        hasTabularResult,
        isError: item.status === "error",
      };
    });
  }
  return results.map((result, index) => {
    const isError = isQueryExecutionErrorResult(result);
    return {
      result,
      index,
      statementIndex: result.statement_index ?? index,
      sql: result.sourceStatement,
      sourceFrom: result.sourceFrom,
      sourceTo: result.sourceTo,
      status: isError ? "error" : "success",
      error: isError ? String(result.rows[0]?.[0] ?? "") : undefined,
      errorPosition: result.error?.errorPosition,
      returnedColumns: result.columns.length,
      returnedRows: result.rows.length,
      affectedRows: result.affected_rows,
      rowCount: result.columns.length > 0 ? result.rows.length : result.affected_rows,
      executionTimeMs: result.execution_time_ms,
      hasTabularResult: result.columns.length > 0,
      isError,
    };
  });
}

export function tabModeLabel(tab: QueryTab, t: Translate): string {
  if (tab.mode === "data") return t("tabs.table");
  if (tab.mode === "query") return t("tabs.sql");
  if (tab.mode === "mongo") return t("tabs.mongo");
  if (tab.mode === "mongo-gridfs" || tab.mode === "mongo-bucket") return t("tabs.gridfs");
  if (tab.mode === "vector") return t("tabs.vector");
  if (tab.mode === "hbase") return "HBase";
  if (tab.mode === "redis") return t("tabs.redis");
  if (tab.mode === "etcd") return t("tabs.etcd");
  if (tab.mode === "etcd-dashboard") return t("tabs.etcdDashboard");
  if (tab.mode === "etcd-access-control") return t("tabs.etcdAccessControl");
  if (tab.mode === "nacos-access-control") return t("tabs.nacosAccessControl");
  if (tab.mode === "zookeeper") return t("tabs.zookeeper");
  if (tab.mode === "consul") return t("tabs.consul");
  if (tab.mode === "consul-overview") return t("consul.ui.overview");
  if (tab.mode === "nacos") return "Nacos";
  if (tab.mode === "databases") return t("tabs.databases");
  if (isEventObjectBrowserTab(tab)) return t("tree.events");
  if (tab.mode === "objects") return t("tabs.objects");
  if (tab.mode === "users") return t("tabs.users");
  if (tab.mode === "dolt-version-control") return t("doltVersionControl.title");
  if (tab.mode === "database-search") return t("databaseSearch.title");
  return tab.mode;
}

export function tabDatabaseIconType(tab: QueryTab): string {
  const connectionStore = useConnectionStore();
  const connection = connectionStore.getConfig(tab.connectionId);
  if (!connection) return tab.mode === "mq" ? "mq" : "unknown";
  if (connection.db_type === "mq") {
    const externalConfig = connection.external_config as { systemKind?: unknown } | undefined;
    const systemKind = typeof externalConfig?.systemKind === "string" ? externalConfig.systemKind : "";
    if (connection.driver_profile === "kafka" || systemKind === "kafka") return "kafka";
    if (connection.driver_profile === "rocketmq" || systemKind === "rocketmq") return "rocketmq";
    if (connection.driver_profile === "rabbitmq" || systemKind === "rabbitmq") return "rabbitmq";
    if (connection.driver_profile === "pulsar" || systemKind === "pulsar") return "pulsar";
  }
  return connection.driver_profile || connection.db_type;
}

export function tabIconClass(tab: QueryTab): string {
  const connection = useConnectionStore().getConfig(tab.connectionId);
  if (tab.externalSqlFileMissing) return "text-amber-600 dark:text-amber-400";
  if (tab.mode === "mq") return "";
  if (tab.objectSource?.objectType === "VIEW") return "text-purple-500";
  if (tab.objectSource?.objectType === "MATERIALIZED_VIEW") return "text-indigo-500";
  if (tab.objectSource?.objectType === "PROCEDURE") return "text-blue-500";
  if (tab.objectSource?.objectType === "FUNCTION") return "text-amber-500";
  if (tab.objectSource?.objectType === "TRIGGER") return "text-orange-300";
  if (tab.objectSource?.objectType === "EVENT" || tab.objectSource?.objectType === "JOB") return "text-orange-400";
  if (tab.objectSource?.objectType === "SEQUENCE") return "text-emerald-500";
  if (tab.objectSource?.objectType === "SYNONYM") return "text-sky-500";
  if (tab.objectSource?.objectType === "PACKAGE") return "text-cyan-500";
  if (tab.objectSource?.objectType === "PACKAGE_BODY") return "text-cyan-400";
  if (tab.objectSource?.objectType === "TYPE") return "text-violet-500";
  if (tab.objectSource?.objectType === "TYPE_BODY") return "text-violet-400";
  if (isEventObjectBrowserTab(tab)) return "text-orange-400";
  if (tab.mode === "users") return "text-primary";
  if (tab.mode === "redis") return "text-red-400";
  if (tab.mode === "data" && tab.tableMeta?.tableType?.toUpperCase() === "VIEW") return "text-purple-500";
  if (tab.mode === "data" && tab.tableMeta?.tableType?.toUpperCase() === "MATERIALIZED_VIEW") return "text-indigo-500";
  if (tab.mode === "databases" || tab.mode === "objects") return "text-amber-500 dark:text-amber-400";
  if (tab.mode === "data" && connection?.db_type === "dynamodb") return "text-amber-500";
  if (tab.mode === "data" || tab.mode === "hbase") return "text-green-500";
  if (tab.mode === "mongo") return "text-green-400";
  if (tab.mode === "vector") return "text-cyan-400";
  if (tab.mode === "structure") return "text-blue-500";
  // Match the saved query file icon in the connection sidebar.
  if (tab.mode === "query") return "text-blue-400";
  return "text-blue-600 dark:text-blue-400";
}

// WebKit without color-mix() (macOS 12 Safari < 16.2) invalidates these inline
// values at computed-value time, leaving the active tab with no background at
// all — and it also fails to substitute var() references inside inline custom
// properties, so the legacy branch resolves the theme token to concrete rgb
// once per call instead of leaning on rgba(var(--dbx-foreground-rgb), …).
function foregroundRgb(): string {
  if (typeof document !== "undefined") {
    const rgb = getComputedStyle(document.documentElement).getPropertyValue("--dbx-foreground-rgb").trim();
    if (rgb) return rgb;
  }
  return "10, 10, 10";
}

export function appTabActiveBackground(): string {
  if (isLegacyWebView()) return `rgba(${foregroundRgb()}, 0.18)`;
  return "color-mix(in srgb, var(--foreground) 18%, var(--background))";
}

export function appTabActiveIndicator(): string {
  if (isLegacyWebView()) return `inset 0 -2px 0 rgba(${foregroundRgb()}, 0.72)`;
  return "inset 0 -2px 0 color-mix(in srgb, var(--foreground) 72%, transparent)";
}

export function tabColorStyle(tab: QueryTab, active: boolean, isClassic: boolean): CSSProperties | undefined {
  const settings = useSettingsStore().editorSettings;
  if (!settings.colorizeConnectionTabs || (settings.colorizeConnectionTabsScope === "active" && !active)) {
    const activeIndicator = appTabActiveIndicator();
    const background = appTabActiveBackground();
    if (isClassic) return active ? { "--app-tab-background": background, boxShadow: activeIndicator } : undefined;
    return active ? { "--app-tab-background": background, borderColor: "var(--ring)" } : undefined;
  }
  const activeIndicator = appTabActiveIndicator();
  const color = tabConnectionColor(tab.connectionId);
  if (isClassic) {
    return {
      "--app-tab-background": hexToRgba(color, active ? 0.24 : 0.07),
      "--app-tab-hover-background": hexToRgba(color, 0.14),
      boxShadow: active ? activeIndicator : undefined,
    };
  }
  return {
    "--app-tab-background": hexToRgba(color, active ? 0.24 : 0.09),
    "--app-tab-hover-background": hexToRgba(color, 0.16),
    borderColor: active ? hexToRgba(color, 0.72) : hexToRgba(color, 0.18),
  };
}

export function dirtyTabTitleStyle(isDirty: boolean): CSSProperties | undefined {
  if (!isDirty) {
    return undefined;
  }
  return {
    fontStyle: "italic",
    fontWeight: 700,
    transform: "skewX(-8deg)",
    transformOrigin: "left center",
  };
}
