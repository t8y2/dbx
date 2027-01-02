import type { ShallowRef } from "vue";
import type { useConnectionStore } from "@/stores/connectionStore";
import type { useQueryStore } from "@/stores/queryStore";
import type { useSettingsStore } from "@/stores/settingsStore";
import type { TableInfoTab, TableStructureEditorTarget, TreeNode } from "@/types/database";
import { findNodePathByIdentity } from "@/lib/sidebar/sidebarSearchTree";
import { allDatabasesExportSourceForNode, databaseExportSourceForNode, sidebarSameSchemaStructureTargets } from "@/lib/sidebar/sidebarExportRuntime";
import { schemaDiffRoutineKey } from "@/lib/schema/schemaDiffRoutine";
import { schemaIndexIsSameOwner, schemaIndexNodeIdentity } from "@/lib/table/schemaIndexNavigation";
import { supportsSchemaIndexManagement } from "@/lib/database/databaseObjectCapabilities";
import { effectiveDatabaseTypeForConnection } from "@/lib/database/jdbcDialect";
import { connectionIsEffectivelyReadOnly } from "@/lib/database/readOnlyWriteAccess";
import { hasTableStructureDatabaseContext } from "@/lib/table/tableStructureCapabilities";

interface SidebarTreeToolRuntimeOptions {
  activeNode: ShallowRef<TreeNode>;
  connectionStore: ReturnType<typeof useConnectionStore>;
  queryStore: ReturnType<typeof useQueryStore>;
  settingsStore: ReturnType<typeof useSettingsStore>;
  tableChildObjectName: (node: TreeNode) => string;
  acceptedSelectionIds?: () => readonly string[] | null;
}

export function useSidebarTreeToolRuntime(options: SidebarTreeToolRuntimeOptions) {
  const { activeNode, connectionStore, queryStore, settingsStore } = options;

  function openTransfer() {
    if (!activeNode.value.connectionId) return;
    connectionStore.transferSource = {
      connectionId: activeNode.value.connectionId,
      database: activeNode.value.database ?? "",
      catalog: activeNode.value.catalog,
    };
  }

  function openSchemaDiff(options?: { selectedRoutines?: string[]; preferredResultTab?: "tables" | "routines" }) {
    if (!activeNode.value.connectionId) return;
    connectionStore.schemaDiffSource = {
      connectionId: activeNode.value.connectionId,
      database: activeNode.value.database ?? "",
      schema: activeNode.value.schema,
      selectedRoutines: options?.selectedRoutines,
      preferredResultTab: options?.preferredResultTab,
    };
  }

  function openSchemaDiffForRoutine() {
    const node = activeNode.value;
    if (!node.connectionId || (node.type !== "procedure" && node.type !== "function")) return;
    openSchemaDiff({
      selectedRoutines: [schemaDiffRoutineKey(node.objectName || node.label, node.signature ?? "")],
      preferredResultTab: "routines",
    });
  }

  function openDataCompare() {
    if (!activeNode.value.connectionId) return;
    connectionStore.dataCompareSource = {
      connectionId: activeNode.value.connectionId,
      database: activeNode.value.database ?? "",
      schema: activeNode.value.schema,
      tableName: activeNode.value.type === "table" ? activeNode.value.label : undefined,
    };
  }

  function openSqlFileExecution() {
    if (!activeNode.value.connectionId) return;
    connectionStore.sqlFileSource = {
      connectionId: activeNode.value.connectionId,
      database: activeNode.value.database ?? "",
      ...(activeNode.value.schema ? { schema: activeNode.value.schema } : {}),
    };
  }

  function selectedSameSchemaStructureTargets() {
    return sidebarSameSchemaStructureTargets(activeNode.value, connectionStore.treeNodes, options.acceptedSelectionIds?.() ?? connectionStore.selectedTreeNodeIds);
  }

  function openDiagram() {
    const node = activeNode.value;
    if (!node.connectionId || !node.database) return;
    const tables = selectedSameSchemaStructureTargets().filter((target) => target.type === "table");
    const tableNames = tables.length > 1 ? tables.map((target) => target.label) : undefined;
    connectionStore.diagramSource = {
      connectionId: node.connectionId,
      database: node.database,
      catalog: node.catalog,
      schema: node.schema,
      tableName: tableNames?.length ? tableNames[0] : node.type === "table" ? node.label : undefined,
      tableNames,
    };
  }

  function openDocs() {
    const node = activeNode.value;
    if (!node.connectionId || !node.database) return;
    connectionStore.docsSource = {
      connectionId: node.connectionId,
      database: node.database,
      // A database node has no schema, and an absent schema is what tells the
      // collector to document every schema in the database.
      schema: node.schema,
    };
  }

  function openDataDictionary() {
    const node = activeNode.value;
    if (!node.connectionId || !node.database) return;
    if (node.type === "table" || node.type === "view" || node.type === "materialized_view") {
      const targets = selectedSameSchemaStructureTargets().filter((target) => target.type === "table" || target.type === "view" || target.type === "materialized_view");
      const tableNames = targets.length > 1 ? targets.map((target) => target.label) : [node.label];
      connectionStore.dataDictionarySource = {
        connectionId: node.connectionId,
        database: node.database,
        schema: node.schema,
        tableNames,
      };
      return;
    }
    connectionStore.dataDictionarySource = {
      connectionId: node.connectionId,
      database: node.database,
      // A database node has no schema, so the collector documents every schema.
      schema: node.type === "schema" ? node.schema : undefined,
    };
  }

  function openDatabaseSearch() {
    const node = activeNode.value;
    if (!node.connectionId || !node.database) return;
    queryStore.openDatabaseSearch(node.connectionId, node.database, node.type === "schema" ? node.schema : undefined);
  }

  function openDatabaseExport() {
    const node = activeNode.value;
    const tables = selectedSameSchemaStructureTargets().filter((target) => target.type === "table");
    if (tables.length > 1 && node.connectionId && node.database) {
      connectionStore.databaseExportSource = {
        connectionId: node.connectionId,
        database: node.database,
        schema: node.schema,
        tableNames: tables.map((target) => target.label),
      };
      return;
    }
    connectionStore.databaseExportSource = databaseExportSourceForNode(node);
  }

  function openAllDatabasesExport() {
    connectionStore.databaseExportSource = allDatabasesExportSourceForNode(activeNode.value);
  }

  function openScheduledBackups() {
    settingsStore.requestSettingsNavigation("backups");
  }

  function openTableImport() {
    const node = activeNode.value;
    if (!node.connectionId || !node.database) return;
    connectionStore.tableImportSource = {
      connectionId: node.connectionId,
      database: node.database,
      schema: node.schema,
      tableName: node.type === "table" ? node.label : undefined,
    };
  }

  function openMongoImport() {
    const node = activeNode.value;
    if (!node.connectionId || !node.database || node.type !== "mongo-collection") return;
    connectionStore.mongoImportSource = {
      connectionId: node.connectionId,
      database: node.database,
      collection: node.label,
    };
  }

  function openMongoDatabaseDump(mode: "dump" | "restore") {
    const node = activeNode.value;
    if (node.type !== "mongo-db" || !node.connectionId || !node.database) return;
    connectionStore.mongoDatabaseDumpSource = { connectionId: node.connectionId, database: node.database, mode };
  }

  function openDamengDump(mode: "export" | "import") {
    const node = activeNode.value;
    if ((node.type !== "database" && node.type !== "schema") || !node.connectionId || !node.database) return;
    // For Dameng (single-database, schema-aware) the schema node's database
    // field carries the schema name; plain database nodes use it directly.
    const schema = node.type === "schema" && node.schema ? node.schema : node.database;
    connectionStore.damengDumpSource = { connectionId: node.connectionId, database: schema, mode };
  }

  function openOracleDatapump(mode: "export" | "import") {
    const node = activeNode.value;
    if ((node.type !== "database" && node.type !== "schema") || !node.connectionId || !node.database) return;
    // Oracle：选中的 schema（库节点则是当前连接用户）作为数据泵
    // 对话框里导出 schema 的默认值。
    const schema = node.type === "schema" && node.schema ? node.schema : node.database;
    connectionStore.oracleDatapumpSource = { connectionId: node.connectionId, database: schema, mode };
  }

  function openStructureEditor() {
    const node = activeNode.value;
    if (!node.connectionId || !hasTableStructureDatabaseContext(connectionStore.getConfig(node.connectionId)?.db_type, node.database, node.schema)) return;
    if (node.type === "index" && node.objectScope === "schema") {
      const target = schemaIndexNodeIdentity(node);
      const config = connectionStore.getConfig(node.connectionId);
      if (!target || !config || !supportsSchemaIndexManagement(effectiveDatabaseTypeForConnection(config))) return;
      if (schemaIndexIsSameOwner(target) && !connectionIsEffectivelyReadOnly(config)) {
        queryStore.openTableStructure(node.connectionId, node.database, target.parentSchema, target.parentName, "indexes", { kind: "index", name: target.name, owner: target.schema }, node.catalog, "table", true);
      } else {
        queryStore.openObjectBrowser(node.connectionId, node.database, target.schema, node.catalog, undefined, false, "indexes", undefined, { view: target });
      }
      return;
    }
    const { connectionId, database, schema, catalog } = node;
    const tableName = node.type === "table" ? node.label : node.tableName;
    if (!tableName) return;
    const parentType =
      node.type === "table"
        ? node.type
        : (node.parentType ??
          findNodePathByIdentity(connectionStore.treeNodes, node.id, { connectionId, database, schema, catalog, nodeType: node.type })?.find(
            (parent) => (parent.type === "table" || parent.type === "view" || parent.type === "materialized_view") && parent.connectionId === connectionId && parent.database === database && parent.schema === schema && parent.catalog === catalog && parent.label === tableName,
          )?.type);
    const tableType = parentType === "table" || parentType === "view" || parentType === "materialized_view" ? parentType : undefined;
    function open(initialTab?: TableInfoTab, target?: TableStructureEditorTarget) {
      const id = queryStore.openTableStructure(connectionId, database, schema, tableName, initialTab, target, catalog, tableType);
      // 复用同名结构页时，旧标签的类型不能代替本次入口确认的父对象类型。
      const tab = queryStore.tabs.find((item) => item.id === id);
      if (tab && (tableType || tab.structureTableType === "table")) tab.structureTableType = tableType;
    }
    if (node.type === "table") {
      open();
      return;
    }
    if (node.type === "constraint") {
      open("constraints");
      return;
    }
    if (node.type === "column") {
      const columnName = options.tableChildObjectName(node).trim();
      if (!columnName) return;
      open("columns", { kind: "column", name: columnName });
      return;
    }
    if (node.type === "index") {
      const indexName = options.tableChildObjectName(node).trim();
      if (!indexName) return;
      open("indexes", { kind: "index", name: indexName });
      return;
    }
    if (node.type === "partition" || node.type === "subpartition") {
      open("partitions");
    }
  }

  function openFieldLineage() {
    const node = activeNode.value;
    const column = node.type === "column" && node.meta && "name" in node.meta ? node.meta.name : node.label;
    if (node.type !== "column" || !node.connectionId || !node.database || !node.tableName || !column) return;
    connectionStore.fieldLineageSource = {
      connectionId: node.connectionId,
      databaseType: connectionStore.getConfig(node.connectionId)?.db_type,
      database: node.database,
      schema: node.schema,
      tableName: node.tableName,
      columnName: column,
    };
  }

  return {
    openAllDatabasesExport,
    openDamengDump,
    openOracleDatapump,
    openDataCompare,
    openDatabaseExport,
    openDatabaseSearch,
    openDataDictionary,
    openDiagram,
    openDocs,
    openFieldLineage,
    openMongoImport,
    openMongoDatabaseDump,
    openScheduledBackups,
    openSchemaDiff,
    openSchemaDiffForRoutine,
    openSqlFileExecution,
    openStructureEditor,
    openTableImport,
    openTransfer,
  };
}
