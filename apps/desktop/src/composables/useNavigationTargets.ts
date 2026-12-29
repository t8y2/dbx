import { canShareMysqlTableRead } from "@/lib/table/mysqlTableOpen";
import * as api from "@/lib/backend/api";
import { connectionObjectTreeNodeSchema, effectiveDatabaseTypeForConnection, metadataSchemaForConnection } from "@/lib/database/jdbcDialect";
import { canPreviewOracleTable, createTablePreview, invalidateTableMetadataCache, loadTableMetadata, type TablePreviewMetadata, type TableMetadataLoadResult } from "@/lib/metadata/tableMetadataCache";
import { canApplyDataTabMetadata, canReuseActiveDataTab, canReuseActiveMongoTab, type DataTabReuseMode } from "@/lib/sidebar/dataTabOpenPolicy";
import { isNoSnapshotErrorResult, isQueryExecutionErrorResult } from "@/lib/query/queryResultError";
import { buildTableSelectSql, requiresEagerTableMetadataForDataOpen } from "@/lib/table/tableSelectSql";
import { loadTableDataQueryDefaults, removeTableDataQueryDefaults, shouldRetryWithoutTableDataQueryDefaults } from "@/lib/table/tableDataQueryDefaults";
import { resolveTableDefaultSort, applyTableDefaultSortResult } from "@/lib/table/tableDefaultSort";
import { combineDataGridOrderByInputs } from "@/composables/useDataGridSortBuilder";
import { tableDataLargeValuePreviewOptions } from "@/lib/dataGrid/dataGridLargeValues";
import { foreignKeyDrillBackEntryMatchesTab, foreignKeyDrillTableTargetFromTab, pushForeignKeyDrillBack, removeForeignKeyDrillBackEntry, type ForeignKeyDrillBackView } from "@/lib/dataGrid/foreignKeyDrillBack";
import { sqlExecutionTargetCapabilities } from "@/lib/database/sqlExecutionTargetCapabilities";
import { resultSqlForGrid } from "@/lib/tabs/tabPresentation";
import type { MultiDbExecutionTarget } from "@/types/sqlExecution";
import type { SqlExecutionTargetContext } from "@/lib/database/sqlExecutionTargetRegistry";
import { editableRowIdentifierColumns, isViewTableType, physicalTablePrimaryKeys, postgresTupleLocatorUnsupportedEngine, shouldIncludeSyntheticRowId } from "@/lib/table/tableEditing";
import { markRowIdLocatorUnsupportedForError, queryResultErrorText, rowIdLocatorTableKey, rowIdLocatorUnsupported, shouldKeepRowIdLocatorDisabled, shouldRetryWithoutRowIdLocator } from "@/lib/table/tableRowIdSupport";
import { tableOpenPageLimit } from "@/lib/table/tableOpenPageLimit";
import { uuid } from "@/lib/common/utils";
import { beginDataTabNavigation, endDataTabNavigation, isCurrentDataTabNavigation } from "@/lib/tabs/dataTabNavigationGeneration";
import { useSidebarDataOpenRuntime } from "@/composables/useSidebarDataOpenRuntime";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { isSourceKind, supportsSqlServerSourceSearch } from "@/lib/database/sqlServerSourceSearch";
import type { ColumnInfo, DatabaseSearchScope, DatabaseSourceKind, TableInfoTab } from "@/types/database";

export type NavigationTarget = {
  connectionId: string;
  database: string;
  catalog?: string;
  schema?: string;
  tableName: string;
  tableType?: string;
  comment?: string | null;
  columnName?: string;
  whereInput?: string;
  /**
   * Drill-back capture: the live sort/order the source tab had when the jump
   * left it (manual `orderByInput` + structured sort-builder sibling). Consumed
   * by openTableTarget only when replaying a restore point.
   */
  orderByInput?: string;
  /** Drill-back capture: the structured (sort builder) part of the captured sort. */
  structuredOrderByInput?: string;
  /** Drill-back capture: the page the source tab was on (limit/offset of its live result). */
  page?: { limit?: number; offset?: number };
  searchScope?: DatabaseSearchScope;
  sourceKind?: DatabaseSourceKind;
};

export interface NavigationOpenOptions {
  // Called once the selected tab has its target identity, before loading data.
  onOpened?: (tabId: string) => void;
  // Guards selection only; background loading uses the tab execution generation.
  isCurrent?: () => boolean;
}

function openMongoCollectionTarget(target: NavigationTarget, reuseMode: DataTabReuseMode) {
  const connectionStore = useConnectionStore();
  const queryStore = useQueryStore();
  connectionStore.activeConnectionId = target.connectionId;
  const tabTitle = `${target.database}.${target.tableName}`;
  const sameCollectionTab = reuseMode === "always-new" ? undefined : queryStore.tabs.find((tab) => tab.mode === "mongo" && tab.connectionId === target.connectionId && tab.database === target.database && tab.sql === target.tableName);
  const activeTab = queryStore.tabs.find((tab) => tab.id === queryStore.activeTabId);
  const reusableActiveTab = reuseMode === "active-tab" && !sameCollectionTab && canReuseActiveMongoTab(activeTab, target) ? activeTab : undefined;
  const reusableTab = sameCollectionTab ?? reusableActiveTab;
  const tabId = reusableTab?.id ?? queryStore.createTab(target.connectionId, target.database, tabTitle, "mongo", undefined, undefined, undefined, { forceNew: true });
  if (reusableTab) {
    queryStore.switchTab(tabId);
    reusableTab.title = tabTitle;
  }
  queryStore.updateSql(tabId, target.tableName);
  queryStore.setTableMeta(tabId, {
    database: target.database,
    tableName: target.tableName,
    tableType: target.tableType || "TABLE",
    columns: [],
    primaryKeys: [],
  });
  return tabId;
}

async function openTableTarget(target: NavigationTarget, options: NavigationOpenOptions & { tableInfoTab?: TableInfoTab; reuseTabId?: string; drillBack?: boolean; restore?: boolean; drillBackView?: ForeignKeyDrillBackView } = {}) {
  const connectionStore = useConnectionStore();
  const queryStore = useQueryStore();
  const settingsStore = useSettingsStore();

  if (options.isCurrent?.() === false) return;

  connectionStore.activeConnectionId = target.connectionId;
  const config = connectionStore.getConfig(target.connectionId);
  if (config?.db_type === "mongodb") {
    const tabId = openMongoCollectionTarget(target, settingsStore.editorSettings.dataTabReuseMode);
    options.onOpened?.(tabId);
    return;
  }
  const tableSchema = connectionObjectTreeNodeSchema(config, target.database, target.schema);
  // 返回（restore）重放跳转前捕获的真实状态：保存的表默认条件当时已被
  // whereInput/orderByInput/page 覆盖或取代，再加载只会把过期默认值带回来。
  const savedQuery = !options.restore && target.whereInput === undefined ? loadTableDataQueryDefaults({ ...target, schema: tableSchema }) : undefined;
  const savedOrderBy = settingsStore.editorSettings.dataGridOrderByVisible === false ? undefined : savedQuery?.orderBy;
  const whereInput = target.whereInput ?? savedQuery?.whereInput;
  const pageLimit = tableOpenPageLimit(settingsStore.editorSettings.tableOpenPageSize, { connectionId: target.connectionId, database: target.database, catalog: target.catalog, schema: tableSchema, tableName: target.tableName });
  const restoredOrderBy = options.restore ? combineDataGridOrderByInputs(target.orderByInput, target.structuredOrderByInput) || undefined : undefined;
  const restoredPage = options.restore ? target.page : undefined;
  const restoredPageLimit = restoredPage?.limit ?? pageLimit;
  const restoredPageOffset = restoredPage?.offset ?? 0;
  const tabTitle = target.catalog ? `${target.catalog}.${tableSchema || target.database}.${target.tableName}` : tableSchema ? `${tableSchema}.${target.tableName}` : target.tableName;
  if (config?.db_type === "qdrant" || config?.db_type === "milvus" || config?.db_type === "weaviate" || config?.db_type === "chromadb") {
    await connectionStore.ensureConnected(target.connectionId);
    if (options.isCurrent?.() === false) return;
    const tabId = queryStore.createTab(target.connectionId, target.database || "default", tabTitle, "vector");
    queryStore.updateSql(tabId, target.tableName);
    options.onOpened?.(tabId);
    return;
  }
  // 同面板外键跳转：请求复用当前 data tab（正在执行/固定/未保存编辑等不安全
  // 状态由 canReuseActiveDataTab 拒绝，回退到原新建 tab 流程）
  const reuseTab = options.reuseTabId ? queryStore.tabs.find((tab) => tab.id === options.reuseTabId) : undefined;
  const canReuse = !!reuseTab && canReuseActiveDataTab(reuseTab, { connectionId: target.connectionId, database: target.database, schema: tableSchema, catalog: target.catalog, tableName: target.tableName });
  // 外键跳转记录返回点——仅在真正复用当前 tab 时（回退新建 tab 的
  // 场景旧内容仍在原 tab，返回交给全局 Alt+← 标签历史）；必须在下方改写
  // tab 目标之前捕获跳转前状态（含用户过滤条件）
  let pushedDrillBackEntry: ReturnType<typeof pushForeignKeyDrillBack> | undefined;
  if (options.drillBack && canReuse && reuseTab) {
    const restoreTarget = foreignKeyDrillTableTargetFromTab(reuseTab);
    if (restoreTarget) {
      pushedDrillBackEntry = pushForeignKeyDrillBack(reuseTab.id, {
        restore: { kind: "tableTarget", target: restoreTarget },
        view: options.drillBackView,
        arrivedAt: { connectionId: target.connectionId, database: target.database, catalog: target.catalog, schema: tableSchema, tableName: target.tableName },
        label: reuseTab.tableMeta?.tableName ?? reuseTab.title,
      });
    }
  }
  const tabId = canReuse ? reuseTab!.id : queryStore.createTab(target.connectionId, target.database, tabTitle, "data", tableSchema, undefined, undefined, { forceNew: true });
  const targetTab = queryStore.tabs.find((tab) => tab.id === tabId);
  if (targetTab) {
    if (canReuse) {
      queryStore.switchTab(tabId);
      // 复用即换目标：同步清掉旧表的派生状态（同 openData 的
      // resetReusedDataTabState，另清 queryWriteTargets/queryDisplaySourceColumns/
      // resultColumnComments——外键跳转也可能发生在 query 风格元数据状态上）
      targetTab.title = tabTitle;
      targetTab.schema = tableSchema;
      targetTab.catalog = target.catalog ?? undefined;
      targetTab.whereInput = target.whereInput ?? undefined;
      targetTab.orderByInput = undefined;
      targetTab.structuredOrderByInput = undefined;
      targetTab.previewSql = undefined;
      targetTab.resultSortColumn = undefined;
      targetTab.resultSortColumnIndex = undefined;
      targetTab.resultSortDirection = undefined;
      targetTab.resultSortMode = undefined;
      targetTab.resultLocalSortOriginalRows = undefined;
      targetTab.resultLocalSortOriginalLargeValueCells = undefined;
      targetTab.resultLocalSortOriginalMongoDocuments = undefined;
      targetTab.resultLocalSortOriginalMongoCopyDocuments = undefined;
      targetTab.resultSortedSql = undefined;
      targetTab.resultPageSql = undefined;
      targetTab.resultPageLimit = undefined;
      targetTab.resultPageOffset = undefined;
      targetTab.resultTotalRowCount = undefined;
      targetTab.resultTotalRowCountLoading = undefined;
      targetTab.queryAnalysis = undefined;
      targetTab.querySourceColumns = undefined;
      targetTab.queryEditabilityReason = undefined;
      targetTab.queryWriteTargets = undefined;
      targetTab.queryDisplaySourceColumns = undefined;
      targetTab.resultColumnComments = undefined;
      // 旧表结果立即下线（与 openData 复用路径一致），避免新查询执行期间
      // 网格仍显示旧表数据
      targetTab.result = undefined;
      targetTab.results = undefined;
    }
    targetTab.tableInfoTab = options.tableInfoTab;
    targetTab.tableComment = target.comment;
  }
  // Stamp the new table identity synchronously so SQL rebuilds (refresh,
  // filters, row count) never read a stale tableMeta from a reused tab or
  // fall back to parsing the schema-qualified tab title (issue #3613).
  queryStore.setTableMeta(tabId, {
    schema: tableSchema,
    catalog: target.catalog,
    database: target.database,
    tableName: target.tableName,
    tableType: target.tableType ?? "TABLE",
    columns: [],
    primaryKeys: [],
  });
  // 占位身份的行标识未知：真实元数据落地（下方 getColumns 成功后的 setTableMeta）
  // 前编辑/保存保持禁用，防止数据查询先返回时整行 WHERE 保存路径短暂可用（#3727）
  if (targetTab) targetTab.tableMetaPending = true;
  // 立即作废旧执行代次：旧导航在途的 executeTabSql 结果按 executionId 比对
  // 落地，仅置 isExecuting 不会替换 executionId，旧结果仍可能写入本 tab。
  // preparationId 同时参与 isCurrentTarget：用户在准备期点击停止会清掉
  // executionId，后续异步返回后不得再启动查询（同 refreshPreparationId 模式）
  const preparationId = uuid();
  queryStore.setExecutingWithId(tabId, preparationId);
  // 侧边栏 openData 可能接管同一 tab：每次异步返回后必须校验（1）本次
  // 导航仍是该 tab 的最新代次，（2）tab 未被其他流程改指别的
  // 目标，（3）准备期 executionId 未被停止/接管清除。否则旧请求晚返回会用
  // A 的元数据覆盖新目标 B 的占位并解除 pending，造成结果属于 B、写入目标
  // 却是 A 的错位
  const navigationToken = beginDataTabNavigation(tabId);
  const isCurrentTarget = () =>
    isCurrentDataTabNavigation(tabId, navigationToken) &&
    canApplyDataTabMetadata(
      queryStore.tabs.find((tab) => tab.id === tabId),
      {
        connectionId: target.connectionId,
        database: target.database,
        schema: tableSchema,
        catalog: target.catalog,
        tableName: target.tableName,
      },
    );
  // 仅首次 executeTabSql 前有效：executeTabSql 会替换 executionId、完成后清空，
  // 之后的落地点（元数据/fallback）回到 isCurrentTarget 判定。
  // isCancelling 必须同查：停止请求先同步置 isCancelling，等 cancelQuery 返回
  // 才清 executionId——这个窗口内准备流程不得启动查询
  const isPreparationCurrent = () => {
    const currentTab = queryStore.tabs.find((tab) => tab.id === tabId);
    return isCurrentTarget() && currentTab?.executionId === preparationId && !currentTab.isCancelling;
  };
  // 区分外层 catch 的判定：准备期（首次 executeTabSql 前）reject 用
  // isPreparationCurrent——停止/接管后的迟到错误不得写入；首次执行之后
  // preparationId 正常失效，回到 isCurrentTarget，真实错误仍要展示
  let firstExecuteStarted = false;
  options.onOpened?.(tabId);

  try {
    await connectionStore.ensureConnected(target.connectionId);
    if (!isPreparationCurrent()) return;
    if (!config) throw new Error("Connection config not found");
    const metadataGenerationAtStart = connectionStore.metadataGenerationFor(target.connectionId, target.database);
    const isCurrentGeneration = () => connectionStore.metadataGenerationFor(target.connectionId, target.database) === metadataGenerationAtStart;
    const effectiveDbType = effectiveDatabaseTypeForConnection(config);
    const identifierQuote = connectionStore.connectionIdentifierQuote?.(target.connectionId);
    const querySchema = metadataSchemaForConnection(config, target.database, tableSchema);
    const targetTableType = target.tableType ?? "TABLE";
    if (config.db_type === "neo4j") {
      const columns = await api.getColumns(target.connectionId, target.database, querySchema, target.tableName);
      const primaryKeys = editableRowIdentifierColumns(effectiveDbType, columns, undefined, targetTableType);
      const defaultSort = resolveTableDefaultSort(settingsStore.editorSettings, effectiveDbType, physicalTablePrimaryKeys(columns), identifierQuote);
      const sql = await buildTableSelectSql({
        databaseType: effectiveDbType,
        driverProfile: config.driver_profile,
        serverVersion: connectionStore.getConfig(target.connectionId)?.database_info?.productVersion,
        identifierQuote,
        schema: tableSchema,
        catalog: target.catalog,
        database: target.database,
        tableName: target.tableName,
        includeDatabaseName: settingsStore.editorSettings.generateSqlIncludeDatabaseName,
        guardUnboundedScan: true,
        tableType: targetTableType,
        columns: columns.map((column) => column.name),
        primaryKeys,
        orderBy: savedOrderBy ?? defaultSort.orderBy,
        whereInput,
        limit: pageLimit,
      });
      if (!isPreparationCurrent() || !isCurrentGeneration()) return;
      queryStore.updateSql(tabId, sql);
      queryStore.setTableMeta(tabId, {
        catalog: target.catalog,
        database: target.database,
        schema: tableSchema,
        tableName: target.tableName,
        tableType: targetTableType,
        columns,
        primaryKeys,
      });
      firstExecuteStarted = true;
      if (targetTab) {
        if (savedQuery?.whereInput) targetTab.whereInput = savedQuery.whereInput;
        targetTab.orderByInput = savedOrderBy ?? defaultSort.orderBy;
      }
      await queryStore.executeTabSql(tabId, sql, { pagination: { limit: pageLimit, offset: 0 } });
      // 保存的默认筛选/排序随首查失败（列被删/改名，schema 漂移）：镜像 #12647
      // 的降级契约——清掉过期默认值并不带它们重试一次，表仍能打开
      if (savedQuery && isCurrentTarget() && shouldRetryWithoutTableDataQueryDefaults(savedQuery, queryStore.tabs.find((tab) => tab.id === tabId)?.result)) {
        removeTableDataQueryDefaults({ ...target, schema: tableSchema });
        const plainSql = await buildTableSelectSql({
          databaseType: effectiveDbType,
          driverProfile: config.driver_profile,
          serverVersion: connectionStore.getConfig(target.connectionId)?.database_info?.productVersion,
          identifierQuote,
          schema: tableSchema,
          catalog: target.catalog,
          database: target.database,
          tableName: target.tableName,
          includeDatabaseName: settingsStore.editorSettings.generateSqlIncludeDatabaseName,
          guardUnboundedScan: true,
          tableType: targetTableType,
          columns: columns.map((column) => column.name),
          primaryKeys,
          orderBy: defaultSort.orderBy,
          limit: pageLimit,
        });
        if (!isPreparationCurrent() || !isCurrentGeneration()) return;
        queryStore.updateSql(tabId, plainSql);
        if (targetTab) {
          targetTab.whereInput = undefined;
          targetTab.orderByInput = defaultSort.orderBy;
        }
        await queryStore.executeTabSql(tabId, plainSql, { pagination: { limit: pageLimit, offset: 0 } });
      }
      if (!savedOrderBy && isCurrentTarget() && targetTab) applyTableDefaultSortResult(targetTab, defaultSort, queryStore.sortTabResultLocally);
      return;
    }
    const metadataRequest = {
      connectionId: target.connectionId,
      database: target.database,
      schema: querySchema,
      tableName: target.tableName,
      tableType: targetTableType,
      databaseType: effectiveDbType ?? config.db_type,
      driverProfile: config.driver_profile || config.db_type,
      catalog: target.catalog,
    };
    let eagerMetadata: TableMetadataLoadResult | undefined;
    let pendingMetadata: Promise<TableMetadataLoadResult> | undefined;
    let firstPage: TablePreviewMetadata | undefined;
    const sortMode = settingsStore.editorSettings.tableOpenSortMode ?? "none";
    const sharedMysqlRead = canShareMysqlTableRead(config, effectiveDbType, targetTab, targetTableType, sortMode, whereInput, savedOrderBy);
    if (requiresEagerTableMetadataForDataOpen(effectiveDbType) || sortMode !== "none") {
      try {
        const preview = sharedMysqlRead || canPreviewOracleTable(config, effectiveDbType, targetTableType, sortMode, whereInput, savedQuery?.orderBy) ? createTablePreview(effectiveDbType, () => isPreparationCurrent() && isCurrentGeneration()) : undefined;
        const loading = loadTableMetadata({ ...metadataRequest, onColumnsReady: preview?.onColumnsReady });
        const ready = preview ? await Promise.race([loading, preview.ready]) : await loading;
        if ("metadata" in ready) eagerMetadata = ready;
        else {
          firstPage = ready;
          pendingMetadata = loading;
        }
      } catch (error) {
        // Metadata is needed for optional default sorting, but it must not
        // prevent the data preview from opening. The later metadata refresh
        // keeps the tab pending for edits and can retry independently.
        console.warn("[DBX] unable to preload table metadata for default sort", error);
      }
    }
    const eagerColumns = firstPage?.columns ?? eagerMetadata?.metadata.columns ?? [];
    const eagerPrimaryKeys = firstPage?.primaryKeys ?? eagerMetadata?.metadata.primaryKeys ?? [];
    const locatorTableKey = rowIdLocatorTableKey(target.connectionId, target.database, tableSchema, target.catalog, target.tableName);
    const eagerTableType = effectiveDbType === "postgres" ? (eagerMetadata?.metadata.tableType ?? targetTableType) : targetTableType;
    const eagerIncludeRowId = Boolean(eagerMetadata) && shouldIncludeSyntheticRowId(effectiveDbType, eagerPrimaryKeys, eagerTableType, eagerMetadata?.metadata.accessMethod) && !rowIdLocatorUnsupported(target.connectionId, locatorTableKey) && !postgresTupleLocatorUnsupportedEngine(config);
    const defaultSort = resolveTableDefaultSort(settingsStore.editorSettings, effectiveDbType, physicalTablePrimaryKeys(eagerColumns, eagerMetadata?.metadata.indexes, effectiveDbType), identifierQuote);
    const tableSelectSqlOptions = {
      databaseType: effectiveDbType,
      driverProfile: config.driver_profile,
      serverVersion: connectionStore.getConfig(target.connectionId)?.database_info?.productVersion,
      identifierQuote,
      schema: tableSchema,
      catalog: target.catalog,
      database: target.database,
      tableName: target.tableName,
      includeDatabaseName: settingsStore.editorSettings.generateSqlIncludeDatabaseName,
      tableType: eagerTableType,
      columns: eagerColumns.map((column) => column.name),
      primaryKeys: eagerPrimaryKeys,
      includeRowId: eagerIncludeRowId,
      orderBy: restoredOrderBy ?? savedOrderBy ?? defaultSort.orderBy,
      ...tableDataLargeValuePreviewOptions(effectiveDbType, eagerColumns, eagerPrimaryKeys, restoredPageLimit, config.db_type === "jdbc"),
      whereInput,
      limit: restoredPageLimit,
    };
    const sql = await buildTableSelectSql(tableSelectSqlOptions);
    if (sharedMysqlRead) await connectionStore.pendingConnectionWarmup(target.connectionId, { database: target.database, catalog: target.catalog });
    if (!isPreparationCurrent() || !isCurrentGeneration()) return;
    queryStore.updateSql(tabId, sql);
    if (!firstPage)
      queryStore.setTableMeta(
        tabId,
        {
          schema: tableSchema,
          catalog: target.catalog,
          database: target.database,
          tableName: target.tableName,
          tableType: targetTableType,
          columns: eagerColumns,
          primaryKeys: eagerPrimaryKeys,
        },
        { rowIdentityPending: effectiveDbType === "mysql" && eagerMetadata?.metadata.rowIdentityResolved === false && !eagerPrimaryKeys.length },
      );
    firstExecuteStarted = true;
    // 取消计数快照：isCancelling 是瞬态的（取消失败/查询先完成会被清掉），
    // 比对计数才能跨越 executeTabSql 生命周期识别"执行期间用户请求过停止"
    const cancelCountBeforeExecute = queryStore.tabs.find((tab) => tab.id === tabId)?.cancelRequestCount ?? 0;
    if (targetTab) {
      if (savedQuery?.whereInput) targetTab.whereInput = savedQuery.whereInput;
      // 返回重放：手输/结构化排序按捕获原样分别回填（SQL 用 combined），不
      // 混入保存的表默认排序；普通打开则走默认值/保存值，并清掉复用残留
      if (options.restore) {
        targetTab.orderByInput = target.orderByInput || undefined;
        targetTab.structuredOrderByInput = target.structuredOrderByInput || undefined;
      } else {
        targetTab.orderByInput = savedOrderBy ?? defaultSort.orderBy;
      }
    }
    await queryStore.executeTabSql(tabId, sql, { pagination: { limit: restoredPageLimit, offset: restoredPageOffset }, sharedMysqlRead, ...(firstPage ? { tablePreviewMetadata: firstPage } : {}) });
    if (!isCurrentTarget()) return;
    // 首次查询被停止/失败（executeTabSql 以 Error 结果表达，不抛出）时，
    // 后续不得自动启动第二次查询（synthetic row-id/TDengine 重查）——用户
    // 停止了查询，流程不能替他再跑一次；元数据落地不受影响
    const tabAfterFirstExecute = queryStore.tabs.find((tab) => tab.id === tabId);
    const firstResult = tabAfterFirstExecute?.result;
    const cancelRequestedDuringExecute = (tabAfterFirstExecute?.cancelRequestCount ?? 0) > cancelCountBeforeExecute;
    const firstQueryFailed = cancelRequestedDuringExecute || tabAfterFirstExecute?.isCancelling === true || (firstResult !== undefined && isQueryExecutionErrorResult(firstResult));
    if (!savedOrderBy && !restoredOrderBy && !firstQueryFailed && targetTab) applyTableDefaultSortResult(targetTab, defaultSort, queryStore.sortTabResultLocally);
    // 引擎拒绝合成行定位器（Hologres 等无系统列的 PG 兼容引擎拒 tableoid/
    // ctid/xmin，#12647）：首查 SQL 带 __DBX_ROWID 而失败时，去掉定位器重试
    // 一次，表仍可打开（只读）；成功后记住该连接，后续打开直接跳过定位器。
    // 与侧边栏打开/数据页签刷新路径同一降级契约；用户主动停止不重试。
    if (!cancelRequestedDuringExecute && tabAfterFirstExecute?.isCancelling !== true && shouldRetryWithoutRowIdLocator(sql, firstResult)) {
      const fallbackSql = await buildTableSelectSql({ ...tableSelectSqlOptions, includeRowId: false });
      if (!isCurrentTarget() || !isCurrentGeneration()) return;
      queryStore.updateSql(tabId, fallbackSql);
      await queryStore.executeTabSql(tabId, fallbackSql, { pagination: { limit: restoredPageLimit, offset: restoredPageOffset } });
      if (!isCurrentTarget()) return;
      const retryTab = queryStore.tabs.find((tab) => tab.id === tabId);
      if (shouldKeepRowIdLocatorDisabled(retryTab?.result)) markRowIdLocatorUnsupportedForError(target.connectionId, locatorTableKey, queryResultErrorText(firstResult));
    }
    // 保存的默认筛选/排序随首查执行失败（列被删/改名，schema 漂移）：镜像
    // #12647 的降级契约——清掉过期默认值并不带它们重试一次，表仍能打开；
    // 用户主动停止不重试（与上方行定位器降级同一取消判定）。
    if (!cancelRequestedDuringExecute && tabAfterFirstExecute?.isCancelling !== true && shouldRetryWithoutTableDataQueryDefaults(savedQuery, firstResult)) {
      removeTableDataQueryDefaults({ ...target, schema: tableSchema });
      const plainSql = await buildTableSelectSql({ ...tableSelectSqlOptions, whereInput: undefined, orderBy: defaultSort.orderBy });
      if (!isCurrentTarget() || !isCurrentGeneration()) return;
      queryStore.updateSql(tabId, plainSql);
      if (targetTab) {
        targetTab.whereInput = undefined;
        targetTab.orderByInput = defaultSort.orderBy;
      }
      await queryStore.executeTabSql(tabId, plainSql, { pagination: { limit: pageLimit, offset: 0 } });
    }
    // executeTabSql surfaces query failures as an "Error" result instead of throwing.
    // A snapshot-less lake table fails the data preview above but its metadata still
    // reads fine — retry with LIMIT 0 so the user sees the table structure (columns +
    // empty grid) rather than a cryptic server error. The flag also skips the
    // synthetic-row-id re-query below, which is another data read that would fail
    // the same way on a snapshot-less table.
    const fellBackToLimitZero = isNoSnapshotErrorResult(queryStore.tabs.find((tab) => tab.id === tabId)?.result);
    if (fellBackToLimitZero) {
      const emptySql = await buildTableSelectSql({
        databaseType: effectiveDbType,
        driverProfile: config.driver_profile,
        serverVersion: connectionStore.getConfig(target.connectionId)?.database_info?.productVersion,
        identifierQuote,
        schema: tableSchema,
        catalog: target.catalog,
        database: target.database,
        tableName: target.tableName,
        includeDatabaseName: settingsStore.editorSettings.generateSqlIncludeDatabaseName,
        guardUnboundedScan: true,
        tableType: targetTableType,
        whereInput,
        limit: 0,
      });
      if (!isCurrentTarget()) return;
      queryStore.updateSql(tabId, emptySql);
      await queryStore.executeTabSql(tabId, emptySql, { pagination: { limit: pageLimit, offset: 0 } });
      if (!isCurrentTarget()) return;
    }
    try {
      // 复用共享表元数据缓存（30s TTL + in-flight 去重）
      const { metadata } = await (pendingMetadata ?? loadTableMetadata(metadataRequest));
      const columns = metadata.columns;
      const primaryKeys = metadata.primaryKeys;
      // 异步窗口内 tab 可能已被复用为其他目标：旧请求的元数据不得落地、
      // 不得解除新目标的 pending
      if (!isCurrentTarget() || !isCurrentGeneration()) return;
      const resolvedTableType = effectiveDbType === "postgres" ? (metadata.tableType ?? targetTableType) : targetTableType;
      const useRowId = shouldIncludeSyntheticRowId(effectiveDbType, primaryKeys, resolvedTableType, metadata.accessMethod) && !rowIdLocatorUnsupported(target.connectionId, locatorTableKey) && !postgresTupleLocatorUnsupportedEngine(connectionStore.getConfig(target.connectionId));
      queryStore.setTableMeta(
        tabId,
        {
          schema: tableSchema,
          catalog: target.catalog,
          database: target.database,
          tableName: target.tableName,
          tableType: resolvedTableType,
          columns,
          primaryKeys,
          ...(metadata.accessMethod ? { accessMethod: metadata.accessMethod } : {}),
        },
        { rowIdentityPending: effectiveDbType === "mysql" && metadata.rowIdentityResolved === false && !primaryKeys.length },
      );
      if (!fellBackToLimitZero && !firstQueryFailed && ((useRowId && !eagerIncludeRowId) || config.db_type === "tdengine")) {
        const postMetaSqlOptions = {
          databaseType: effectiveDbType,
          driverProfile: config.driver_profile,
          serverVersion: connectionStore.getConfig(target.connectionId)?.database_info?.productVersion,
          identifierQuote,
          schema: tableSchema,
          catalog: target.catalog,
          database: target.database,
          tableName: target.tableName,
          includeDatabaseName: settingsStore.editorSettings.generateSqlIncludeDatabaseName,
          guardUnboundedScan: true,
          tableType: resolvedTableType,
          whereInput,
          primaryKeys,
          columns: columns.map((column) => column.name),
          ...tableDataLargeValuePreviewOptions(effectiveDbType, columns, primaryKeys, restoredPageLimit, config.db_type === "jdbc"),
          includeRowId: useRowId,
          orderBy: restoredOrderBy ?? savedOrderBy ?? defaultSort.orderBy,
          limit: restoredPageLimit,
        };
        const newSql = await buildTableSelectSql(postMetaSqlOptions);
        if (!isCurrentTarget() || !isCurrentGeneration()) return;
        const cancelCountBeforeSecondExecute = queryStore.tabs.find((tab) => tab.id === tabId)?.cancelRequestCount ?? 0;
        queryStore.updateSql(tabId, newSql);
        await queryStore.executeTabSql(tabId, newSql, { pagination: { limit: restoredPageLimit, offset: restoredPageOffset } });
        if (!isCurrentTarget()) return;
        const tabAfterSecondExecute = queryStore.tabs.find((tab) => tab.id === tabId);
        const secondResult = tabAfterSecondExecute?.result;
        const cancelRequestedDuringSecondExecute = (tabAfterSecondExecute?.cancelRequestCount ?? 0) > cancelCountBeforeSecondExecute;
        if (!cancelRequestedDuringSecondExecute && tabAfterSecondExecute?.isCancelling !== true && shouldRetryWithoutRowIdLocator(newSql, secondResult)) {
          const fallbackSql = await buildTableSelectSql({ ...postMetaSqlOptions, includeRowId: false });
          if (!isCurrentTarget() || !isCurrentGeneration()) return;
          queryStore.updateSql(tabId, fallbackSql);
          await queryStore.executeTabSql(tabId, fallbackSql, { pagination: { limit: restoredPageLimit, offset: restoredPageOffset } });
          if (!isCurrentTarget()) return;
          const retryTab = queryStore.tabs.find((tab) => tab.id === tabId);
          if (shouldKeepRowIdLocatorDisabled(retryTab?.result)) markRowIdLocatorUnsupportedForError(target.connectionId, locatorTableKey, queryResultErrorText(secondResult));
        }
        const finalTab = queryStore.tabs.find((tab) => tab.id === tabId);
        const secondQueryFailed = cancelRequestedDuringSecondExecute || finalTab?.isCancelling === true || (finalTab?.result !== undefined && isQueryExecutionErrorResult(finalTab.result));
        if (!savedOrderBy && !restoredOrderBy && !secondQueryFailed && isCurrentTarget() && targetTab) applyTableDefaultSortResult(targetTab, defaultSort, queryStore.sortTabResultLocally);
      }
    } catch (reason) {
      console.error("[DBX] ERROR fetching table metadata:", reason);
    }
  } catch (e: any) {
    // 跳转在首查落地前就失败（连接/配置/SQL 构建抛错）：tab 从未到达新表，
    // 撤回返回点——它会被落地标记永久隐藏成死条目（review #3）。
    // 首查已启动的失败走 Error 结果路径，tab 已改指新表，条目仍然成立。
    if (pushedDrillBackEntry && !firstExecuteStarted && reuseTab) removeForeignKeyDrillBackEntry(reuseTab.id, pushedDrillBackEntry);
    if (firstExecuteStarted ? !isCurrentTarget() : !isPreparationCurrent()) return;
    queryStore.setErrorResult(tabId, e);
  } finally {
    endDataTabNavigation(tabId, navigationToken);
  }
}

export function useNavigationTargets(dialogs: { showFieldLineageDialog: { value: boolean }; showDatabaseSearchDialog: { value: boolean }; showDiagramDialog: { value: boolean } }) {
  const connectionStore = useConnectionStore();
  const queryStore = useQueryStore();
  const settingsStore = useSettingsStore();
  const { openData } = useSidebarDataOpenRuntime();

  async function openObjectBrowserTableTarget(target: NavigationTarget, options: NavigationOpenOptions = {}) {
    if (options.isCurrent?.() === false) return;
    if (connectionStore.getConfig(target.connectionId)?.db_type === "mongodb") {
      const tabId = openMongoCollectionTarget(target, settingsStore.editorSettings.dataTabReuseMode);
      options.onOpened?.(tabId);
      return;
    }
    if (settingsStore.editorSettings.dataTabReuseMode === "always-new") {
      await openTableTarget(target, options);
      return;
    }
    connectionStore.activeConnectionId = target.connectionId;
    const normalizedTableType = target.tableType?.trim().toUpperCase().replaceAll(" ", "_");
    const nodeType = normalizedTableType === "VIEW" ? "view" : normalizedTableType === "MATERIALIZED_VIEW" ? "materialized_view" : "table";
    await openData(
      {
        id: uuid(),
        label: target.tableName,
        type: nodeType,
        connectionId: target.connectionId,
        database: target.database,
        schema: target.schema,
        catalog: target.catalog,
        tableType: target.tableType,
        comment: target.comment,
      },
      undefined,
      "default",
      { reuseMode: settingsStore.editorSettings.dataTabReuseMode, ...options },
    );
  }

  /**
   * 当前显示结果的执行目标（同 useDataGridActions.activeQueryTargetOptions）：
   * 就地跳转/返回都沿用该结果所在库的上下文，跨库目标则由跳转 SQL 的库名
   * 限定表达。无活动 result run（未开启结果页签等场景）时为空对象。
   */
  function activeQueryTargetOptions(tabId: string): { executionTarget?: MultiDbExecutionTarget; targetContext?: SqlExecutionTargetContext } {
    const executionTarget = queryStore.activeResultExecutionTarget(tabId);
    if (!executionTarget) return {};
    const connection = connectionStore.getConfig(executionTarget.connectionId);
    const capabilities = sqlExecutionTargetCapabilities(connection);
    return capabilities ? { executionTarget, targetContext: capabilities.provider.toExecutionContext(executionTarget, connection!) } : { executionTarget };
  }

  /**
   * 同面板外键跳转（query tab）：在查询 tab 的结果面板内执行被引用表的
   * SELECT。绝不写 tab.sql/setTableMeta——编辑器 SQL 保持原样，Ctrl+Enter
   * 重跑即回到原结果；执行后 analyzeQueryMetadataInBackground 会按被执行
   * SQL 重新标记 tableMeta，跳转结果自身可继续跳转/编辑。调用形态对齐
   * onReloadData 的 query 分支（useDataGridActions.ts）。
   */
  async function executeTableTargetInQueryTab(target: NavigationTarget, options: { tabId: string; drillBack?: boolean; drillBackView?: ForeignKeyDrillBackView }) {
    const findTab = () => queryStore.tabs.find((item) => item.id === options.tabId);
    const tab = findTab();
    if (!tab || tab.mode !== "query") return;
    connectionStore.activeConnectionId = target.connectionId;
    // 跳转改写结果面板前捕获当前显示结果的 SQL 与分页——作废/取消在途
    // 执行可能让新结果落地，必须先取。多结果 tab 的组 SQL 留在 resultBaseSql，
    // 显示结果的身份在其 result.sourceStatement：捕获与后续条目匹配都用
    // resultSqlForGrid（tabPresentation.ts 的规范口径），单/多结果一致
    const previousDisplayedSql = options.drillBack ? resultSqlForGrid(tab) : undefined;
    const previousPage = options.drillBack && (tab.resultPageLimit != null || tab.resultPageOffset != null) ? { limit: tab.resultPageLimit, offset: tab.resultPageOffset } : undefined;
    if (tab.isExecuting && tab.executionId) {
      await queryStore.cancelTabExecution(tab.id);
      const afterCancel = findTab();
      if (!afterCancel || afterCancel.mode !== "query") return;
    }
    const config = connectionStore.getConfig(target.connectionId);
    // 跳转 SQL 与面板 SQL 不同库时必须限定库名（MySQL 等库树层级把跨库外键的
    // 目标库放在 ref_schema——不限定会打到当前库的同名表或报表不存在）；执行
    // 目标沿用当前显示结果的执行目标（与 onReloadData 的 activeQueryTargetOptions
    // 同一来源），跳转与返回都在该结果所在库的上下文里执行
    const executionTargetOptions = activeQueryTargetOptions(options.tabId);
    const executionDatabase = executionTargetOptions.executionTarget?.database ?? tab.database ?? "";
    const crossDatabase = !!target.database && !!executionDatabase && target.database !== executionDatabase;
    const preparationId = uuid();
    // 立即作废在途执行代次：旧结果按 executionId 比对后不得再落地
    queryStore.setExecutingWithId(options.tabId, preparationId);
    const navigationAlive = () => {
      const current = findTab();
      return !!current && current.mode === "query" && current.executionId === preparationId && !current.isCancelling;
    };
    let pushedDrillBackEntry: ReturnType<typeof pushForeignKeyDrillBack> | undefined;
    try {
      await connectionStore.ensureConnected(target.connectionId);
      if (!navigationAlive()) return;
      if (!config) throw new Error("Connection config not found");
      const tableSchema = connectionObjectTreeNodeSchema(config, target.database, target.schema);
      const effectiveDbType = effectiveDatabaseTypeForConnection(config);
      const identifierQuote = connectionStore.connectionIdentifierQuote?.(target.connectionId);
      const querySchema = metadataSchemaForConnection(config, target.database, tableSchema);
      const targetTableType = target.tableType ?? "TABLE";
      const pageLimit = tableOpenPageLimit(settingsStore.editorSettings.tableOpenPageSize);
      const metadataGenerationAtStart = connectionStore.metadataGenerationFor(target.connectionId, target.database);
      // 元数据尽力而为：失败仍执行 SELECT *（列信息仅影响 SQL 形态与预览选项）
      let columns: ColumnInfo[] = [];
      let primaryKeys: string[] = [];
      try {
        const { metadata } = await loadTableMetadata({
          connectionId: target.connectionId,
          database: target.database,
          schema: querySchema,
          tableName: target.tableName,
          tableType: targetTableType,
          databaseType: effectiveDbType ?? config.db_type,
          driverProfile: config.driver_profile || config.db_type,
          catalog: target.catalog,
        });
        columns = metadata.columns;
        primaryKeys = metadata.primaryKeys;
      } catch (reason) {
        console.error("[DBX] ERROR fetching table metadata for in-pane navigation:", reason);
      }
      if (!navigationAlive() || connectionStore.metadataGenerationFor(target.connectionId, target.database) !== metadataGenerationAtStart) return;
      const sql = await buildTableSelectSql({
        databaseType: effectiveDbType,
        driverProfile: config.driver_profile,
        identifierQuote,
        schema: tableSchema,
        catalog: target.catalog,
        database: target.database,
        tableName: target.tableName,
        includeDatabaseName: settingsStore.editorSettings.generateSqlIncludeDatabaseName || crossDatabase,
        tableType: targetTableType,
        columns: columns.map((column) => column.name),
        primaryKeys,
        // 不注入大值预览 marker 列（__DBX_LARGE_VALUE_BYTES_*）：服务端只对
        // table-data 执行剥离 marker，query tab 会把它显示成幽灵列；且排序
        // /刷新按 resultBaseSql 重跑，传执行标志也无法持久。单行父表查找
        // 不需要多行分页的预览预算。
        whereInput: target.whereInput,
        limit: pageLimit,
      });
      if (!navigationAlive()) return;
      // 记录返回点——重跑 previousDisplayedSql（回到跳转前的页）即回到跳转前结果
      if (options.drillBack && previousDisplayedSql) {
        pushedDrillBackEntry = pushForeignKeyDrillBack(options.tabId, { restore: { kind: "queryResult", sql: previousDisplayedSql, page: previousPage }, view: options.drillBackView, arrivedSql: sql, label: target.tableName });
      }
      const produced = await runResultsExecutionInQueryTab(options.tabId, sql, undefined, executionTargetOptions);
      // executeTabSql 不抛出：查询失败以 Error 结果表达——此时结果面板已被
      // 改写（上一结果已消失，返回点是唯一回头路），落地即成立，错误结果也
      // 算落地。只有从未落地（stale/被接管/取消恢复），或落地后的面板身份
      // 永远匹配不上该条目（组内替换的错误结果不携带语句身份）时才撤回，
      // 避免留下挡住整条栈的隐藏死条目。
      if (pushedDrillBackEntry) {
        const currentTab = findTab();
        if (!produced || !currentTab || !foreignKeyDrillBackEntryMatchesTab(pushedDrillBackEntry, currentTab)) {
          removeForeignKeyDrillBackEntry(options.tabId, pushedDrillBackEntry);
        }
      }
    } catch (e: any) {
      // 连接失败等抛错路径同样改写结果面板（setErrorResult），上一结果已消
      // 失，返回点必须成立且要能被"返回"找到：错误结果不携带语句身份，落地
      // 面板的身份退回 resultBaseSql 链——把条目的匹配键对齐它；SQL 尚未
      // 构建（连接配置缺失/构建失败）时在这里补压返回点。
      if (navigationAlive()) {
        queryStore.setErrorResult(options.tabId, e);
        const currentTab = findTab();
        const paneSql = currentTab ? resultSqlForGrid(currentTab) : undefined;
        if (options.drillBack && previousDisplayedSql && paneSql) {
          if (pushedDrillBackEntry) {
            pushedDrillBackEntry.arrivedSql = paneSql;
          } else {
            pushedDrillBackEntry = pushForeignKeyDrillBack(options.tabId, { restore: { kind: "queryResult", sql: previousDisplayedSql, page: previousPage }, view: options.drillBackView, arrivedSql: paneSql, label: target.tableName });
          }
        } else if (pushedDrillBackEntry) {
          removeForeignKeyDrillBackEntry(options.tabId, pushedDrillBackEntry);
        }
      } else if (pushedDrillBackEntry) {
        // 跳转已被其它导航接管：面板不属于本次跳转，条目永远匹配不上
        removeForeignKeyDrillBackEntry(options.tabId, pushedDrillBackEntry);
      }
    }
  }

  /**
   * 结果面板执行的公共尾巴：以 sql 为新 resultBaseSql 重跑（multi-result 组内替换，保持当前活动结果位）。
   * 返回 executeTabSql 的 producedResult——false 表示结果从未落地（stale/取消恢复）。
   */
  async function runResultsExecutionInQueryTab(tabId: string, sql: string, pagination?: { limit?: number; offset?: number }, executionTargetOptions?: { executionTarget?: MultiDbExecutionTarget; targetContext?: SqlExecutionTargetContext }): Promise<boolean> {
    const multiResult = (queryStore.tabs.find((item) => item.id === tabId)?.results?.length ?? 0) > 1;
    return (
      (await queryStore.executeTabSql(tabId, sql, {
        // 沿用当前显示结果的执行目标（同 onReloadData 的 activeQueryTargetOptions）：
        // 就地重跑必须发生在被显示结果所在库的上下文里，跳转与返回两侧一致
        ...(executionTargetOptions ?? activeQueryTargetOptions(tabId)),
        resultBaseSql: sql,
        resultSortedSql: undefined,
        preserveResultDuringExecution: true,
        ...(pagination ? { pagination: { limit: pagination.limit ?? 100, offset: pagination.offset ?? 0 } } : {}),
        ...(multiResult ? { replaceActiveResultInGroup: true, preserveActiveResultIndex: true } : {}),
      })) === true
    );
  }

  /**
   * 外键跳转返回（query tab）——在结果面板内重跑跳转前的 SQL（含捕获的页
   * limit/offset），编辑器 SQL 依旧不动；作废/取消在途执行等语义与
   * executeTableTargetInQueryTab 一致。
   */
  async function executeSqlInQueryTabResults(tabId: string, sql: string, options: { pagination?: { limit?: number; offset?: number } } = {}) {
    const findTab = () => queryStore.tabs.find((item) => item.id === tabId);
    let tab = findTab();
    if (!tab || tab.mode !== "query") return;
    connectionStore.activeConnectionId = tab.connectionId;
    if (tab.isExecuting && tab.executionId) {
      await queryStore.cancelTabExecution(tabId);
      tab = findTab();
      if (!tab || tab.mode !== "query") return;
    }
    const preparationId = uuid();
    queryStore.setExecutingWithId(tabId, preparationId);
    const navigationAlive = () => {
      const current = findTab();
      return !!current && current.mode === "query" && current.executionId === preparationId && !current.isCancelling;
    };
    try {
      await connectionStore.ensureConnected(tab.connectionId);
      if (!navigationAlive()) return;
      await runResultsExecutionInQueryTab(tabId, sql, options.pagination);
    } catch (e: any) {
      if (navigationAlive()) queryStore.setErrorResult(tabId, e);
    }
  }

  async function openLineageTarget(target: NavigationTarget) {
    dialogs.showFieldLineageDialog.value = false;
    await openTableTarget(target);
  }

  async function openDatabaseSearchTarget(target: NavigationTarget) {
    dialogs.showDatabaseSearchDialog.value = false;
    if (target.searchScope === "source") {
      const config = connectionStore.getConfig(target.connectionId);
      if (!target.schema || !target.tableName || !isSourceKind(target.sourceKind) || !supportsSqlServerSourceSearch(config?.db_type, config?.driver_profile)) return;
      queryStore.openObjectSourceTabPending({
        connectionId: target.connectionId,
        database: target.database,
        schema: target.schema,
        title: `Source - ${target.schema}.${target.tableName}`,
        initialEditing: false,
        request: { name: target.tableName, objectType: target.sourceKind },
      });
      return;
    }
    if (target.searchScope === "structure" && target.tableName) {
      const normalizedTableType = target.tableType?.trim().toUpperCase().replaceAll(" ", "_");
      const tableType = normalizedTableType === "MATERIALIZED_VIEW" ? "materialized_view" : isViewTableType(normalizedTableType) ? "view" : "table";
      queryStore.openTableStructure(target.connectionId, target.database, target.schema, target.tableName, "columns", target.columnName ? { kind: "column", name: target.columnName } : undefined, target.catalog, tableType);
      return;
    }
    await openTableTarget(target);
  }

  async function openDiagramTarget(target: NavigationTarget) {
    dialogs.showDiagramDialog.value = false;
    await openTableTarget(target);
  }

  async function onStructureEditorSaved(
    reloadData: () => Promise<void>,
    toast: (msg: string, duration?: number) => void,
    context: { connectionId: string; database: string; schema?: string; catalog?: string; tableName: string; exactIdentity?: boolean },
    commentChanged?: boolean,
    createdTable = false,
  ) {
    if (!context.tableName) {
      try {
        await connectionStore.refreshObjectListTreeNode(context.connectionId, context.database, context.schema || undefined);
      } catch {}
      return;
    }
    if (commentChanged || createdTable) {
      try {
        await connectionStore.refreshObjectListTreeNode(context.connectionId, context.database, context.schema || undefined);
      } catch {}
    }
    connectionStore.invalidateCompletionTableCache(context.connectionId, context.database, context.tableName, context.schema, context.catalog);
    if (context.exactIdentity) queryStore.invalidateTableStructure(context.connectionId, context.database, context.schema, context.tableName, true, context.catalog);
    else queryStore.invalidateTableStructure(context.connectionId, context.database, context.schema, context.tableName);
    // 结构已变更：无论是否有打开的 data tab 都必须作废共享元数据缓存，否则
    // 其它 loadTableMetadata 消费者最长 30 秒拿到旧列。不带 schema/catalog
    // 维度（宁可多废，schema 形态在各消费点可能不同）
    invalidateTableMetadataCache({ connectionId: context.connectionId, database: context.database, tableName: context.tableName, ...(context.exactIdentity ? { schema: context.schema } : {}) });
    try {
      await connectionStore.refreshTableColumnsTree(context.connectionId, context.database, context.tableName, context.schema, context.catalog);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), 5000);
    }
    const matchingDataTabs = queryStore.tabs.filter((tab) => tab.mode === "data" && tab.connectionId === context.connectionId && tab.database === context.database && tab.tableMeta?.tableName === context.tableName && (tab.schema || tab.tableMeta.schema || "") === (context.schema || ""));
    // 同一 catalog 只强制加载一次，结果分发给全部匹配 tab
    const loadedByCatalog = new Map<string, { columns: ColumnInfo[]; primaryKeys: string[] }>();
    for (const tab of matchingDataTabs) {
      try {
        const connection = connectionStore.getConfig(tab.connectionId);
        // 捕获不可变目标身份：await 期间 tab 可能被导航复用改指其他表，
        // 共享缓存结果落地前仍必须复核，不能解除新目标的 pending
        const capturedMeta = tab.tableMeta!;
        const capturedSchema = tab.schema || capturedMeta.schema;
        const capturedTarget = { connectionId: tab.connectionId, database: tab.database, schema: capturedSchema, catalog: capturedMeta.catalog, tableName: capturedMeta.tableName };
        const metadataGenerationAtStart = connectionStore.metadataGenerationFor(tab.connectionId, tab.database);
        const metadataSchema = metadataSchemaForConnection(connection, tab.database, capturedSchema);
        // 分组含 tableType：主键计算依赖它，不同 tableType 不能共享加载结果
        const catalogKey = `${capturedMeta.catalog ?? ""}\u0000${capturedMeta.tableType ?? ""}`;
        let metadata = loadedByCatalog.get(catalogKey);
        if (!metadata) {
          metadata = (
            await loadTableMetadata({
              connectionId: tab.connectionId,
              database: tab.database,
              schema: metadataSchema,
              tableName: capturedMeta.tableName,
              tableType: capturedMeta.tableType,
              databaseType: effectiveDatabaseTypeForConnection(connection) ?? connection?.db_type ?? "",
              driverProfile: connection?.driver_profile || connection?.db_type,
              catalog: capturedMeta.catalog,
              force: true,
            })
          ).metadata;
          loadedByCatalog.set(catalogKey, metadata);
        }
        const currentTab = queryStore.tabs.find((item) => item.id === tab.id);
        if (connectionStore.metadataGenerationFor(tab.connectionId, tab.database) !== metadataGenerationAtStart) continue;
        if (!canApplyDataTabMetadata(currentTab, capturedTarget)) continue;
        queryStore.setTableMeta(tab.id, {
          ...capturedMeta,
          schema: capturedSchema,
          columns: metadata.columns,
          primaryKeys: metadata.primaryKeys,
        });
        if (tab.id === queryStore.activeTabId) await reloadData();
      } catch (e: any) {
        toast(e?.message || String(e), 5000);
      }
    }
  }

  return { openLineageTarget, openDatabaseSearchTarget, openDiagramTarget, openObjectBrowserTableTarget, onStructureEditorSaved, openTableTarget, executeTableTargetInQueryTab, executeSqlInQueryTabResults };
}
