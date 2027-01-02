import { readGaussTableInfo } from "@/lib/database/gaussdbTableInfo";
import { canReadTableOwner } from "@/lib/database/databaseFeatureSupport";
import { computed, getCurrentScope, onScopeDispose, ref, watch, type ComputedRef, type Ref } from "vue";
import * as api from "@/lib/backend/api";
import { isSchemaAware } from "@/lib/database/databaseCapabilities";
import { applyDdlDatabaseQualifier, omitDdlIdentifierQuotes } from "@/lib/sql/ddlDisplay";
import { supportsDdlSchemaPreference } from "@/lib/sql/ddlSchema";
import { sqlFormatDialectForDbType } from "@/lib/sql/sqlFormatter";
import { loadObjectDdl, type ObjectDdlRequest } from "@/lib/metadata/objectDdlCache";
import type { DdlTextPreferences } from "@/lib/sql/ddlTextPreferences";
import { tableReads } from "@/lib/metadata/tableMetadataReads";
import { loadObjectMetadataFacet } from "@/lib/metadata/objectMetadataCache";
import { tableObjectSourceKind } from "@/lib/table/tableObjectSourceKind";
import { columnIndexMetadataRequestCurrent, columnIndexTableIdentity } from "@/lib/dataGrid/dataGridColumnIndexIcon";
import { foreignKeyMetadataRequestCurrent, foreignKeyTableIdentity } from "@/lib/dataGrid/dataGridForeignKeyNavigation";
import { refreshLoadedMongoIndexes } from "@/lib/mongo/mongoIndexMetadata";
import type { ColumnInfo, ConstraintInfo, DatabaseType, ForeignKeyInfo, IndexInfo, PgTablePartitioning, TriggerInfo } from "@/types/database";
import { useConnectionStore } from "@/stores/connectionStore";
import { quoteFoldingDatabaseTypeForConnection } from "@/lib/database/jdbcDialect";

type SettingsStore = ReturnType<typeof import("@/stores/settingsStore").useSettingsStore>;
type ConnectionStore = ReturnType<typeof useConnectionStore>;

interface TableMetadataProps {
  connectionId?: string;
  database?: string;
  schema?: string;
  context?: "results" | "table-data";
  tableInfoTab?: string;
  autoShowTableInfo?: boolean;
  tableMeta?: {
    catalog?: string;
    database?: string;
    schema?: string;
    tableName: string;
    tableType?: string;
    columns: ColumnInfo[];
    primaryKeys: string[];
  };
}

interface TableMetadataState {
  ddlContent: Ref<string>;
  ddlLoading: Ref<boolean>;
  tableInfoColumns: Ref<ColumnInfo[]>;
  tableInfoColumnsLoading: Ref<boolean>;
  tableOwner: Ref<string | null>;
  tableOwnerLoading: Ref<boolean>;
  tableOwnerError: Ref<string>;
  indexes: Ref<IndexInfo[]>;
  indexesLoaded: Ref<boolean>;
  indexesLoading: Ref<boolean>;
  indexesError: Ref<string>;
  foreignKeys: Ref<ForeignKeyInfo[]>;
  foreignKeysLoaded: Ref<boolean>;
  foreignKeysLoading: Ref<boolean>;
  foreignKeysError: Ref<string>;
  triggers: Ref<TriggerInfo[]>;
  triggersLoaded: Ref<boolean>;
  triggersLoading: Ref<boolean>;
  triggersError: Ref<string>;
  constraints: Ref<ConstraintInfo[]>;
  constraintsLoaded: Ref<boolean>;
  constraintsLoading: Ref<boolean>;
  constraintsError: Ref<string>;
  partitioning: Ref<PgTablePartitioning | null>;
  partitioningLoaded: Ref<boolean>;
  partitioningLoading: Ref<boolean>;
  partitioningError: Ref<string>;
  partitioningRequestGeneration: Ref<number>;
  tableInfoColumnsRequestGeneration: Ref<number>;
  tableOwnerRequestGeneration: Ref<number>;
  indexesRequestGeneration: Ref<number>;
  foreignKeysRequestGeneration: Ref<number>;
  constraintsRequestGeneration: Ref<number>;
}

export interface DataGridTableMetadataLoaderOptions {
  props: TableMetadataProps;
  state: TableMetadataState;
  settingsStore: SettingsStore;
  connectionStore: ConnectionStore;
  resolvedDatabaseType: ComputedRef<DatabaseType | undefined>;
  canShowTableIndexes: ComputedRef<boolean>;
  showTableInfo: Ref<boolean>;
  /** The grid's own DDL switches; without them the editor settings decide. */
  ddlPreferences?: Ref<DdlTextPreferences>;
  toast: (message: string, duration?: number) => void;
  formatBackendError: (error: unknown) => string;
  toastMongoIndexRefreshError: (message: string) => void;
}

export function useDataGridTableMetadataLoaders(options: DataGridTableMetadataLoaderOptions) {
  const { props, state } = options;

  const defaultSchema = () => {
    if (isSchemaAware(options.resolvedDatabaseType.value)) {
      return props.tableMeta?.schema || props.schema || "";
    }
    return props.tableMeta?.schema || props.schema || props.database || "";
  };

  const currentTableIdentity = (kind: "columns" | "owner" | "indexes" | "foreignKeys" | "constraints") =>
    kind === "foreignKeys"
      ? foreignKeyTableIdentity({
          connectionId: props.connectionId,
          database: props.database,
          catalog: props.tableMeta?.catalog,
          schema: defaultSchema(),
          tableName: props.tableMeta?.tableName,
        })
      : columnIndexTableIdentity({
          connectionId: props.connectionId,
          database: props.database,
          catalog: props.tableMeta?.catalog,
          schema: defaultSchema(),
          tableName: props.tableMeta?.tableName,
        });

  const tableRequest = () => {
    if (!props.connectionId || !props.tableMeta) return undefined;
    return {
      connectionId: props.connectionId,
      queryTimeoutSecs: options.connectionStore.getConfig(props.connectionId)?.query_timeout_secs,
      database: props.database || "",
      schema: defaultSchema(),
      tableName: props.tableMeta.tableName,
      catalog: props.tableMeta.catalog,
      objectType: tableObjectSourceKind(props.tableMeta.tableType),
    };
  };

  const currentIndexTableIdentity = computed(() => currentTableIdentity("indexes"));
  const currentForeignKeyTableIdentity = computed(() => currentTableIdentity("foreignKeys"));
  const currentConstraintTableIdentity = computed(() => currentTableIdentity("constraints"));

  // #16698: the page owns its DDL switches, so the request and its cache key
  // follow them instead of the shared editor settings.
  const separateDdlIndexes = computed(() => options.ddlPreferences?.value.separateDdlIndexes ?? options.settingsStore.editorSettings.separateDdlIndexes);

  let ddlRequestGeneration = 0;
  const ddlError = ref("");
  watch(
    [
      () => props.connectionId,
      () => props.database,
      () => props.schema,
      () => props.tableMeta?.database,
      () => props.tableMeta?.schema,
      () => props.tableMeta?.catalog,
      () => props.tableMeta?.tableName,
      () => props.tableMeta?.tableType,
      options.resolvedDatabaseType,
      () => (options.resolvedDatabaseType.value === "oracle" || options.resolvedDatabaseType.value === "oceanbase-oracle") && separateDdlIndexes.value,
    ],
    () => {
      ddlRequestGeneration++;
      state.ddlContent.value = "";
      state.ddlLoading.value = false;
      ddlError.value = "";
    },
    { flush: "sync" },
  );
  if (getCurrentScope())
    onScopeDispose(() => {
      ddlRequestGeneration++;
    });

  // The properties drawer has no cache preference; reopening it must reflect external schema changes.
  async function fetchDdl(force = true) {
    const request: ObjectDdlRequest | undefined = tableRequest();
    if (!request) return;
    // Query execution and source-table metadata can belong to different
    // databases (for example SQL Server three-part table references).
    request.database = props.tableMeta?.database || request.database;
    request.schema = defaultSchema();
    const requestGeneration = ++ddlRequestGeneration;
    const databaseType = options.resolvedDatabaseType.value;
    if (databaseType === "oracle" || databaseType === "oceanbase-oracle") request.separateIndexes = separateDdlIndexes.value;
    const includeDatabaseName = options.settingsStore.editorSettings.generateSqlIncludeDatabaseName;
    const quoteIdentifiers = options.settingsStore.editorSettings.generateSqlQuoteIdentifiers;
    const sourceDatabase = props.tableMeta?.database;
    options.showTableInfo.value = true;
    state.ddlLoading.value = true;
    ddlError.value = "";
    try {
      const { ddl } = await loadObjectDdl(request, { force });
      if (requestGeneration !== ddlRequestGeneration) return;
      const formatDialect = sqlFormatDialectForDbType(databaseType);
      // Kingbase compatibility modes fold identifiers like their mode dialect;
      // removing optional quotes must follow that folding, not the raw type (#17260).
      const quoteFoldingDialect = quoteIdentifiers ? formatDialect : sqlFormatDialectForDbType(quoteFoldingDatabaseTypeForConnection(options.connectionStore.getConfig(props.connectionId ?? "")) ?? databaseType);
      const keepSchema = supportsDdlSchemaPreference(databaseType) ? true : includeDatabaseName;
      const explicitSchema = props.tableMeta?.schema || props.schema || undefined;
      const unqualified = applyDdlDatabaseQualifier(ddl, formatDialect, databaseType, keepSchema, sourceDatabase, request.catalog, explicitSchema, quoteIdentifiers, options.connectionStore.connectionIdentifierQuote?.(request.connectionId));
      state.ddlContent.value = quoteIdentifiers ? unqualified : omitDdlIdentifierQuotes(unqualified, quoteFoldingDialect);
    } catch (error: any) {
      if (requestGeneration !== ddlRequestGeneration) return;
      ddlError.value = String(error?.message || error);
      state.ddlContent.value = `-- Error: ${error}`;
    } finally {
      if (requestGeneration === ddlRequestGeneration) state.ddlLoading.value = false;
    }
  }

  async function fetchTableInfoColumns(force = false) {
    const request = tableRequest();
    if (!request) return;
    const requestGeneration = ++state.tableInfoColumnsRequestGeneration.value;
    state.tableInfoColumnsLoading.value = true;
    try {
      const { value: columns } = await loadObjectMetadataFacet(request, "columns", () => api.getColumns(request.connectionId, request.database, request.schema, request.tableName, request.catalog), { force });
      if (requestGeneration !== state.tableInfoColumnsRequestGeneration.value) return;
      state.tableInfoColumns.value = columns;
    } catch (error) {
      if (requestGeneration !== state.tableInfoColumnsRequestGeneration.value) return;
      options.toast(options.formatBackendError(error), 5000);
    } finally {
      if (requestGeneration === state.tableInfoColumnsRequestGeneration.value) state.tableInfoColumnsLoading.value = false;
    }
  }

  async function fetchTableOwner(force = false) {
    if (!props.connectionId || !props.database || !props.tableMeta?.schema || !props.tableMeta.tableName || !canReadTableOwner(options.resolvedDatabaseType.value, options.connectionStore.getConfig(props.connectionId))) return;
    const request = tableRequest();
    if (!request) return;
    const gauss = options.resolvedDatabaseType.value === "gaussdb";
    const requestGeneration = ++state.tableOwnerRequestGeneration.value;
    state.tableOwnerLoading.value = true;
    state.tableOwnerError.value = "";
    try {
      const result = await loadObjectMetadataFacet(request, "owner", async () => (gauss ? (await readGaussTableInfo(request.connectionId, request.database, request.schema, request.tableName)).owner : api.getTableOwner(request.connectionId, request.database, request.schema, request.tableName)), {
        force,
      });
      if (requestGeneration !== state.tableOwnerRequestGeneration.value) return;
      state.tableOwner.value = result.value;
    } catch (error: any) {
      if (requestGeneration !== state.tableOwnerRequestGeneration.value) return;
      state.tableOwner.value = null;
      state.tableOwnerError.value = error?.message || String(error);
    } finally {
      if (requestGeneration === state.tableOwnerRequestGeneration.value) state.tableOwnerLoading.value = false;
    }
  }

  async function fetchIndexes() {
    const request = tableRequest();
    const requestIdentity = currentTableIdentity("indexes");
    if (!request || !requestIdentity || !options.canShowTableIndexes.value || state.indexesLoaded.value || state.indexesLoading.value) return;
    const requestGeneration = ++state.indexesRequestGeneration.value;
    // PostgreSQL 首屏预览时表头和开表流程共用尚未完成的索引请求。
    const source = options.resolvedDatabaseType.value === "postgres" && props.context === "table-data" ? tableReads : api;
    await runMetadataRequest({
      loading: state.indexesLoading,
      error: state.indexesError,
      requestGeneration,
      currentGeneration: () => state.indexesRequestGeneration.value,
      isCurrent: () =>
        columnIndexMetadataRequestCurrent({
          requestGeneration,
          currentGeneration: state.indexesRequestGeneration.value,
          requestIdentity,
          currentIdentity: currentTableIdentity("indexes"),
        }),
      load: () => source.listIndexes(request.connectionId, request.database, request.schema, request.tableName, request.catalog),
      onSuccess: (value) => {
        state.indexes.value = value;
        state.indexesLoaded.value = true;
      },
    });
  }

  async function reloadIndexes() {
    state.indexesLoaded.value = false;
    await fetchIndexes();
  }

  async function refreshMongoIndexMetadataAfterMutation() {
    await reloadIndexes();
    const connectionId = props.connectionId;
    const database = props.database;
    const collection = props.tableMeta?.tableName;
    if (!connectionId || !database || !collection) return;
    try {
      await refreshLoadedMongoIndexes(options.connectionStore, { connectionId, database, collection });
    } catch (error: any) {
      options.toastMongoIndexRefreshError(String(error?.message || error));
    }
  }

  async function fetchForeignKeys() {
    const request = tableRequest();
    const requestIdentity = currentTableIdentity("foreignKeys");
    if (!request || !requestIdentity || state.foreignKeysLoaded.value || state.foreignKeysLoading.value) return;
    const requestGeneration = ++state.foreignKeysRequestGeneration.value;
    await runMetadataRequest({
      loading: state.foreignKeysLoading,
      error: state.foreignKeysError,
      requestGeneration,
      currentGeneration: () => state.foreignKeysRequestGeneration.value,
      isCurrent: () =>
        foreignKeyMetadataRequestCurrent({
          requestGeneration,
          currentGeneration: state.foreignKeysRequestGeneration.value,
          requestIdentity,
          currentIdentity: currentTableIdentity("foreignKeys"),
        }),
      load: () => api.listForeignKeys(request.connectionId, request.database, request.schema, request.tableName, request.catalog),
      onSuccess: (value) => {
        state.foreignKeys.value = value;
        state.foreignKeysLoaded.value = true;
      },
    });
  }

  async function fetchTriggers() {
    const request = tableRequest();
    if (!request || state.triggersLoaded.value || state.triggersLoading.value) return;
    state.triggersLoading.value = true;
    state.triggersError.value = "";
    try {
      state.triggers.value = await api.listTriggers(request.connectionId, request.database, request.schema, request.tableName, request.catalog);
      state.triggersLoaded.value = true;
    } catch (error: any) {
      state.triggersError.value = String(error?.message || error);
    } finally {
      state.triggersLoading.value = false;
    }
  }

  async function fetchPartitions(force = false) {
    const request = tableRequest();
    if (!request || state.partitioningLoading.value) return;
    if (state.partitioningLoaded.value && !force) return;
    const requestGeneration = ++state.partitioningRequestGeneration.value;
    state.partitioningLoading.value = true;
    state.partitioningError.value = "";
    try {
      const value = await api.getTablePartitioning(request.connectionId, request.database, request.schema, request.tableName);
      if (requestGeneration !== state.partitioningRequestGeneration.value) return;
      state.partitioning.value = value;
      state.partitioningLoaded.value = true;
    } catch (error: any) {
      if (requestGeneration !== state.partitioningRequestGeneration.value) return;
      state.partitioningError.value = String(error?.message || error);
    } finally {
      if (requestGeneration === state.partitioningRequestGeneration.value) state.partitioningLoading.value = false;
    }
  }

  async function fetchConstraints() {
    const request = tableRequest();
    const requestIdentity = currentTableIdentity("constraints");
    if (!request || !requestIdentity || state.constraintsLoaded.value || state.constraintsLoading.value) return;
    const requestGeneration = ++state.constraintsRequestGeneration.value;
    await runMetadataRequest({
      loading: state.constraintsLoading,
      error: state.constraintsError,
      requestGeneration,
      currentGeneration: () => state.constraintsRequestGeneration.value,
      isCurrent: () =>
        columnIndexMetadataRequestCurrent({
          requestGeneration,
          currentGeneration: state.constraintsRequestGeneration.value,
          requestIdentity,
          currentIdentity: currentTableIdentity("constraints"),
        }),
      load: () => api.listConstraints(request.connectionId, request.database, request.schema, request.tableName, request.catalog),
      onSuccess: (value) => {
        state.constraints.value = value;
        state.constraintsLoaded.value = true;
      },
    });
  }

  return {
    ddlError,
    currentIndexTableIdentity,
    currentForeignKeyTableIdentity,
    currentConstraintTableIdentity,
    fetchDdl,
    fetchTableInfoColumns,
    fetchTableOwner,
    fetchIndexes,
    reloadIndexes,
    refreshMongoIndexMetadataAfterMutation,
    fetchForeignKeys,
    fetchTriggers,
    fetchConstraints,
    fetchPartitions,
  };
}

interface MetadataRequest<T> {
  loading: Ref<boolean>;
  error: Ref<string>;
  requestGeneration: number;
  currentGeneration: () => number;
  isCurrent: () => boolean;
  load: () => Promise<T>;
  onSuccess: (value: T) => void;
}

async function runMetadataRequest<T>(request: MetadataRequest<T>) {
  request.loading.value = true;
  request.error.value = "";
  try {
    const value = await request.load();
    if (!request.isCurrent()) return;
    request.onSuccess(value);
  } catch (error: any) {
    if (request.isCurrent()) request.error.value = String(error?.message || error);
  } finally {
    if (request.isCurrent() && request.currentGeneration() === request.requestGeneration) request.loading.value = false;
  }
}
