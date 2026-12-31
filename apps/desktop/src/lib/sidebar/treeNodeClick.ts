import type { DatabaseType, ObjectBrowserFilter, ObjectSourceKind, PackageMemberFocus, TreeNode, TreeNodeType } from "@/types/database";
import { customTypeCapabilities, supportsTypeObjectSource } from "@/lib/database/databaseObjectCapabilities";
import { supportsConnectionQueryActions } from "@/lib/database/databaseFeatureSupport";
import { matchesShortcut, type ShortcutLikeEvent } from "@/lib/editor/keyboardShortcuts";

export type TreeNodeRowAction = "open-data" | "open-source" | "open-extension-details" | "open-event-trigger-details" | "open-saved-sql" | "open-object-browser" | "open-object-browser-and-expand" | "open-mongo-field" | "locate-column" | "toggle" | "none";
export type TreeNodeRowDoubleClickAction =
  | "open-data"
  | "activate-data"
  | "open-object-browser"
  | "open-object-browser-and-expand"
  | "open-source"
  | "open-extension-details"
  | "open-event-trigger-details"
  | "open-saved-sql"
  | "open-mongo-field"
  | "locate-column"
  | "open-structure-editor"
  | "toggle"
  | "none";
export type SidebarSelectionCopyAction = "copy-name" | "none";
export type SidebarActivation = "single" | "double";

/**
 * Sidebar table double-click preference:
 * - `"default"`: follow the sidebar activation mode and data tab reuse settings.
 * - `"new-tab"`: single click locates an open same-table tab; double click opens data following `dataTabReuseMode`.
 * - `"structure"`: single click locates an open same-table tab without opening data; double click opens the table structure editor.
 */
export type SidebarTableDoubleClickAction = "default" | "new-tab" | "structure";

export type SidebarTablePointerClickPolicy = "default" | "locate-only";
export type SidebarTablePointerDoubleClickPolicy = "default" | "open-data-reuse" | "open-structure";

export function sidebarTablePointerClickPolicy(action: SidebarTableDoubleClickAction): SidebarTablePointerClickPolicy {
  if (action === "new-tab" || action === "structure") return "locate-only";
  return "default";
}

export function sidebarTablePointerDoubleClickPolicy(action: SidebarTableDoubleClickAction, canOpenStructureEditor: boolean): SidebarTablePointerDoubleClickPolicy {
  if (action === "new-tab") return "open-data-reuse";
  if (action === "structure") return canOpenStructureEditor ? "open-structure" : "open-data-reuse";
  return "default";
}

/**
 * Normalize the persisted/imported preference. Older builds stored the same
 * preference as the boolean `sidebarTableClickNavigation`, where `true` meant
 * "single click locates, double click opens table data". Accept both shapes
 * so existing settings files keep importing.
 */
export function normalizeSidebarTableDoubleClickAction(value: unknown, legacyValue?: unknown): SidebarTableDoubleClickAction {
  if (value === "default" || value === "new-tab" || value === "structure") return value;
  if (legacyValue === true) return "new-tab";
  return "default";
}

const dataNodeTypes = new Set<TreeNodeType>(["table", "view", "materialized_view"]);
const documentBrowserNodeTypes = new Set<TreeNodeType>(["mongo-collection", "mongo-bucket", "dynamodb-table"]);
const toggleLeafNodeTypes = new Set<TreeNodeType>([
  "redis-db",
  "mq-tenant",
  "mqtt-topic",
  "etcd-root",
  "etcd-dashboard",
  "etcd-access-control",
  "nacos-namespace",
  "nacos-access-control",
  "zookeeper-root",
  "consul-root",
  "consul-overview",
  "mongo-gridfs",
  "mongo-collection",
  "mongo-bucket",
  "dynamodb-table",
  "vector-collection",
  "elasticsearch-index",
  "meilisearch-system",
  "user-admin",
  "dameng-users",
  "dameng-roles",
  "dameng-job-admin",
  "database-job-admin",
  "postgres-aggregate-functions",
]);
// These are application entry points rather than database objects. They should
// always navigate on a single click, even when the user prefers double-click
// activation for ordinary tree objects.
const directNavigationTreeNodeTypes = new Set<TreeNodeType>(["consul-root", "consul-overview", "etcd-root", "etcd-dashboard", "etcd-access-control", "nacos-namespace", "nacos-access-control", "meilisearch-system", "postgres-aggregate-functions"]);
const repeatableNavigationTreeNodeTypes = new Set<TreeNodeType>(["etcd-root", "etcd-dashboard", "etcd-access-control", "nacos-namespace", "nacos-access-control"]);

export function isDirectNavigationTreeNode(type: TreeNodeType): boolean {
  return directNavigationTreeNodeTypes.has(type);
}

export function isRepeatableNavigationTreeNode(type: TreeNodeType): boolean {
  return repeatableNavigationTreeNodeTypes.has(type);
}

export function shouldActivateTreeNodeOnSingleClick(type: TreeNodeType, activation: SidebarActivation = "single"): boolean {
  return activation !== "double" || isDirectNavigationTreeNode(type);
}
const databaseActivationNodeTypes = new Set<TreeNodeType>(["database", "schema", "mongo-db"]);

export function shouldBrowseObjectsOnDatabaseActivation(type: TreeNodeType, enabled: boolean): boolean {
  return enabled && databaseActivationNodeTypes.has(type);
}
const queryOnActivationNodeTypes = new Set<TreeNodeType>(["connection", "database", "schema", "mongo-db"]);

/**
 * Whether activating this row should open (or focus) the connection's query
 * page for the "open query on connection open" preference. Specialized
 * workbench connections (nacos, consul, hbase, etcd, zookeeper, plugin, mq, mqtt,
 * meilisearch, salesforce) keep their dedicated surfaces instead — the same
 * `supportsConnectionQueryActions` gate the context menu applies to its
 * "New Query" entry.
 */
export function shouldOpenQueryOnTreeNodeActivation(node: Pick<TreeNode, "type" | "connectionId">, dbType: DatabaseType | undefined, enabled: boolean): boolean {
  return enabled && !!node.connectionId && queryOnActivationNodeTypes.has(node.type) && supportsConnectionQueryActions(dbType);
}
const sourceNodeTypes = new Set<TreeNodeType>(["materialized_view", "procedure", "function", "trigger", "event", "sequence", "synonym", "job", "package", "package-body", "type", "type-body"]);
const savedSqlNodeTypes = new Set<TreeNodeType>(["saved-sql-file"]);
const tableChildGroupNodeTypes = new Set<TreeNodeType>(["group-columns", "group-indexes", "group-fkeys", "group-triggers", "group-constraints", "group-partitions", "group-table-partitions", "group-table-subpartitions"]);
const databaseChildGroupNodeTypes = new Set<TreeNodeType>([
  "group-tables",
  "group-dolt-system-tables",
  "group-views",
  "group-materialized-views",
  "group-procedures",
  "group-functions",
  "group-internal-functions",
  "group-udf-functions",
  "group-triggers",
  "group-events",
  "group-sequences",
  "group-database-indexes",
  "group-synonyms",
  "group-jobs",
  "group-packages",
  "group-package-bodies",
  "group-types",
]);
const displayPathObjectNodeTypes = new Set<TreeNodeType>(["table", "view", "materialized_view", "procedure", "function", "trigger", "event", "sequence", "synonym", "package", "package-body", "type", "type-body"]);

const groupNodeObjectBrowserFilters: Partial<Record<TreeNodeType, ObjectBrowserFilter>> = {
  "group-tables": "tables",
  "group-views": "views",
  "group-materialized-views": "materializedViews",
  "group-procedures": "procedures",
  "group-functions": "functions",
  "group-triggers": "triggers",
  "group-events": "events",
};

/** 分组节点对应的对象浏览器分类：双击分组行时对象浏览器直接选中该分类。
 *  `group-triggers` 同时用于数据库级与表级分组；表级分组属于具体表节点，
 *  双击时应保持展开行为，而不是跳转到数据库范围的对象浏览器。 */
export function objectBrowserFilterForGroupNode(type: TreeNodeType, tableName?: string | null): ObjectBrowserFilter | undefined {
  if (type === "group-triggers" && tableName) return undefined;
  return groupNodeObjectBrowserFilters[type];
}

/** 该行是否提供行内「浏览」入口：连接行按该连接打开数据库浏览器，数据库行与模式行按行定位库，
 *  对象分组行额外定位分类。
 *  行内按钮与行上的 Enter 共用这一个判断，保证鼠标与键盘的行为一致。 */
export function rowOpensObjectBrowser(type: TreeNodeType, tableName?: string | null): boolean {
  return type === "connection" || type === "database" || type === "schema" || objectBrowserFilterForGroupNode(type, tableName) !== undefined;
}

export function objectSourceKindForTreeNode(type: TreeNodeType): ObjectSourceKind | null {
  if (type === "view") return "VIEW";
  if (type === "materialized_view") return "MATERIALIZED_VIEW";
  if (type === "procedure") return "PROCEDURE";
  if (type === "function") return "FUNCTION";
  if (type === "trigger") return "TRIGGER";
  if (type === "event") return "EVENT";
  if (type === "sequence") return "SEQUENCE";
  if (type === "synonym") return "SYNONYM";
  if (type === "job") return "JOB";
  if (type === "package") return "PACKAGE";
  if (type === "package-body") return "PACKAGE_BODY";
  if (type === "type") return "TYPE";
  if (type === "type-body") return "TYPE_BODY";
  return null;
}

export interface TreeNodeObjectSourceTarget {
  name: string;
  schema?: string;
  objectType: ObjectSourceKind;
  signature?: string;
}

/**
 * 包成员打开的是**包体**：实现在那里，光标才能落到子程序上（DataGrip 同行为）。
 * 只有包头、没有包体的包（纯常量/类型声明）由取源的 PACKAGE_BODY→PACKAGE 回退
 * 兜底（`loadObjectSourceWithRoutineFallback`），不会因此打不开。
 *
 * 成员签名**不进**取源身份：它描述的是成员而不是这个包体，带上去既会让后端按
 * 重载去匹配一个不存在的独立子程序，又会让同一个包体的每个成员各开一个 tab。
 * 成员身份另走 `packageMemberFocusForTreeNode`，只用于把光标放到实现上。
 */
export function objectSourceTargetForTreeNode(node: TreeNode): TreeNodeObjectSourceTarget | null {
  if ((node.type === "procedure" || node.type === "function") && node.parentType === "package" && node.parentName) {
    return {
      name: node.parentName,
      schema: node.parentSchema || node.schema,
      objectType: "PACKAGE_BODY",
    };
  }
  const objectType = objectSourceKindForTreeNode(node.type);
  if (!objectType) return null;
  return {
    name: node.objectName || node.label,
    schema: node.schema,
    objectType,
    signature: node.signature,
  };
}

/** 树上选中的包成员身份；非包成员返回 null。打开包体后据此把光标放到实现上。 */
export function packageMemberFocusForTreeNode(node: TreeNode): PackageMemberFocus | null {
  if ((node.type !== "procedure" && node.type !== "function") || node.parentType !== "package" || !node.parentName) return null;
  const name = node.objectName || node.label;
  if (!name) return null;
  return { name, kind: node.type, ...(node.signature ? { signature: node.signature } : {}) };
}

export function isDocumentBrowserTreeNode(type: TreeNodeType): boolean {
  return documentBrowserNodeTypes.has(type);
}

/**
 * Whether a tree node type may open an object source dialog for the given
 * connection type. TYPE/TYPE_BODY only have a real source implementation on
 * Oracle-family databases and Xugu; PostgreSQL-family databases list types
 * without a CREATE TYPE getter this cycle.
 */
function canOpenTreeNodeSource(type: TreeNodeType, dbType?: DatabaseType): boolean {
  if (type === "type" || type === "type-body") return supportsTypeObjectSource(dbType);
  return true;
}

export function treeNodeRowAction(type: TreeNodeType, canExpand: boolean, activation: SidebarActivation = "single", dbType?: DatabaseType, browseObjectsOnDatabaseActivation = false, canOpenObjectBrowser = false, autoExpandOnDatabaseActivation = true): TreeNodeRowAction {
  if (!shouldActivateTreeNodeOnSingleClick(type, activation)) return "none";
  if (type === "connection" && dbType === "mqtt") return "toggle";
  if (canOpenObjectBrowser && shouldBrowseObjectsOnDatabaseActivation(type, browseObjectsOnDatabaseActivation)) {
    return canExpand && autoExpandOnDatabaseActivation ? "open-object-browser-and-expand" : "open-object-browser";
  }
  if (type === "extension") return "open-extension-details";
  if (type === "event-trigger") return "open-event-trigger-details";
  if (savedSqlNodeTypes.has(type)) return "open-saved-sql";
  if (dataNodeTypes.has(type)) return "open-data";
  if (type === "column") return dbType === "mongodb" ? "open-mongo-field" : "locate-column";
  // PostgreSQL-family custom types: open read-only details (toggle when expandable).
  if (type === "type" && customTypeCapabilities(dbType).details) return canExpand ? "toggle" : supportsTypeObjectSource(dbType) ? "open-source" : "none";
  // Xugu and other databases: expandable package/type nodes toggle their members.
  if ((type === "package" || type === "type") && canExpand) return "toggle";
  if (sourceNodeTypes.has(type) && canOpenTreeNodeSource(type, dbType)) return "open-source";
  if (toggleLeafNodeTypes.has(type)) return "toggle";
  if (canExpand) return "toggle";
  return "none";
}

export function shouldRunTreeNodeRowAction(action: TreeNodeRowAction, clickDetail: number, allowRepeatedToggle = false): boolean {
  if (action === "toggle" && allowRepeatedToggle) return true;
  // Double-clicks emit a second click before dblclick; leave that event to the
  // double-click handler so expandable database rows do not toggle first.
  return action !== "none" && clickDetail <= 1;
}

export function treeNodeRowDoubleClickAction(
  type: TreeNodeType,
  canOpenObjectBrowser: boolean,
  activation: SidebarActivation = "single",
  canExpand = false,
  dbType?: DatabaseType,
  // 连接行的浏览入口已移到行内按钮/行尾 Enter，双击不再打开数据库浏览器；
  // 占位参数保留原有调用位置，避免调用方按位置传参时语义漂移。
  _canOpenDatabaseBrowser = false,
  browseObjectsOnDatabaseActivation = false,
  autoExpandOnDatabaseActivation = true,
): TreeNodeRowDoubleClickAction {
  // Single-click activation already handles the first click in a dblclick
  // sequence. Most rows have no trailing action, while field/index rows have
  // an explicit structure-editor action in either activation mode.
  if (type === "table") return activation === "double" ? "activate-data" : "none";
  // 连接节点不再由双击打开数据库浏览器：该入口改由行内按钮/行尾 Enter 触发，
  // 双击只保留通用的展开/折叠行为。
  if (type === "column" && dbType === "mongodb") return activation === "double" ? "open-mongo-field" : "none";
  // Field, index and constraint rows have an explicit double-click action regardless of
  // the sidebar activation preference. Single-click field navigation remains
  // responsible for locating a column in the data grid.
  if (type === "column" || type === "index" || type === "constraint") return "open-structure-editor";
  if (activation === "double") {
    if (type === "connection" && dbType === "mqtt") return "toggle";
    if (canOpenObjectBrowser && shouldBrowseObjectsOnDatabaseActivation(type, browseObjectsOnDatabaseActivation)) {
      return canExpand && autoExpandOnDatabaseActivation ? "open-object-browser-and-expand" : "open-object-browser";
    }
    if (canOpenObjectBrowser && type === "object-browser") return "open-object-browser";
    if (type === "extension") return "open-extension-details";
    if (type === "event-trigger") return "open-event-trigger-details";
    if (dataNodeTypes.has(type)) return "open-data";
    if (type === "type" && customTypeCapabilities(dbType).details) return canExpand ? "toggle" : supportsTypeObjectSource(dbType) ? "open-source" : "none";
    if (sourceNodeTypes.has(type) && canOpenTreeNodeSource(type, dbType)) return "open-source";
    if (savedSqlNodeTypes.has(type)) return "open-saved-sql";
    if (toggleLeafNodeTypes.has(type)) return "toggle";
    if (canExpand) return "toggle";
  }
  return "none";
}

export function sidebarSelectionCopyAction(event: ShortcutLikeEvent, platform?: string): SidebarSelectionCopyAction {
  return matchesShortcut(event, "Mod+C", platform) ? "copy-name" : "none";
}

export function copyNameForTreeNode(node: TreeNode): string {
  if (node.type === "index" && node.objectScope === "schema" && node.objectName) return node.objectName;
  if (tableChildGroupNodeTypes.has(node.type) && node.tableName) return node.tableName;
  if (databaseChildGroupNodeTypes.has(node.type)) return node.schema || node.database || node.label;
  if (node.type === "column") {
    if (node.meta && "name" in node.meta) return node.meta.name;
    return node.label.replace(/\s+\(.+\)$/, "");
  }
  if (node.type === "partition" || node.type === "subpartition") {
    if (node.objectName) return node.objectName;
    if (node.meta && "name" in node.meta) return node.meta.name;
    return node.label.replace(/\s+\(.+\)$/, "");
  }
  return node.label;
}

export function copyDisplayPathForTreeNode(node: TreeNode, connectionName: string): string | null {
  const connection = connectionName.trim();
  const database = node.database?.trim();
  const schema = (node.schema || (node.type === "schema" ? node.label : undefined))?.trim();
  if (!connection) return null;
  if (!database && !schema) return null;

  if (node.type === "database") {
    return database ? `${connection}.${database}` : null;
  }

  if (node.type === "schema") {
    const parts = [connection];
    if (database) parts.push(database);
    if (schema && schema !== database) parts.push(schema);
    return parts.length > 1 ? parts.join(".") : null;
  }

  if (!displayPathObjectNodeTypes.has(node.type)) return null;
  const objectName = (node.objectName || (node.type === "table" ? node.tableName : undefined) || node.label).trim();
  if (!objectName) return null;

  const parts = [connection];
  if (database) parts.push(database);
  if (schema && schema !== database) parts.push(schema);
  parts.push(objectName);
  return parts.join(".");
}
