import type { DatabaseType, TableInfoTab } from "@/types/database";

export interface TableMetadataCapabilities {
  columns: boolean;
  indexes: boolean;
  foreignKeys: boolean;
  constraints: boolean;
  triggers: boolean;
  partitions: boolean;
  /** Doris (and later StarRocks) partition/bucket layout tab. */
  layout: boolean;
  ddl: boolean;
}

const defaultCapabilities: TableMetadataCapabilities = {
  columns: true,
  indexes: true,
  foreignKeys: true,
  // Structured constraint metadata (list_constraints) is only enabled for
  // drivers that implement it (PostgreSQL natively; Oracle/OceanBase/Xugu via agents);
  // leave it off by default so every other dialect doesn't grow a permanently
  // empty tab.
  constraints: false,
  triggers: true,
  // Partition metadata is only enabled for dialects with catalog readers;
  // other dialects leave the tab hidden.
  partitions: false,
  layout: false,
  ddl: true,
};

const capabilityByType: Partial<Record<DatabaseType, Partial<TableMetadataCapabilities>>> = {
  oracle: {
    constraints: true,
    partitions: true,
  },
  "oceanbase-oracle": {
    constraints: true,
    partitions: true,
  },
  // KingbaseES V9 shares PostgreSQL's declarative partition catalog and DDL.
  kingbase: {
    constraints: true,
    partitions: true,
  },
  doris: {
    layout: true,
  },
  vastbase: {
    constraints: true,
  },
  opengauss: {
    constraints: true,
    // openGauss keeps partitions in pg_partition, read by the GaussDB branch.
    partitions: true,
  },
  gaussdb: {
    // GaussDB/openGauss record partitioning in pg_partition instead of the
    // PostgreSQL declarative catalogs; the driver maps it into the same tree.
    partitions: true,
  },
  // PostgreSQL reports full pg_constraint metadata (PK/FK/UNIQUE/CHECK/
  // EXCLUDE/NOT NULL) through list_constraints.
  postgres: {
    constraints: true,
    partitions: true,
  },
  // GoldenDB exposes MySQL-compatible information_schema.PARTITIONS metadata.
  goldendb: {
    partitions: true,
  },
  // Dameng DM8 exposes horizontal partition and subpartition metadata via ALL_PART_TABLES / ALL_TAB_PARTITIONS.
  dameng: {
    partitions: true,
  },
  // SQL Server reports PK/UNIQUE/FOREIGN KEY/CHECK/DEFAULT constraints from the
  // sys.* catalog views through list_constraints.
  sqlserver: {
    constraints: true,
  },
  mongodb: {
    columns: false,
    foreignKeys: false,
    triggers: false,
    ddl: false,
  },
  clickhouse: {
    foreignKeys: false,
    triggers: false,
  },
  manticoresearch: {
    foreignKeys: false,
    triggers: false,
  },
  elasticsearch: {
    indexes: false,
    foreignKeys: false,
    triggers: false,
    ddl: false,
  },
  easysearch: {
    indexes: false,
    foreignKeys: false,
    triggers: false,
    ddl: false,
  },
  meilisearch: {
    indexes: false,
    foreignKeys: false,
    triggers: false,
    ddl: false,
  },
  solr: {
    indexes: false,
    foreignKeys: false,
    triggers: false,
    ddl: false,
  },
  couchdb: {
    indexes: false,
    foreignKeys: false,
    triggers: false,
    ddl: false,
  },
  cosmosdb: {
    indexes: false,
    foreignKeys: false,
    triggers: false,
    ddl: false,
  },
  // A Salesforce object only has describe metadata: the driver lists fields, and
  // there is no index, foreign key, trigger or DDL surface behind an SObject, so
  // those structure tabs would render permanently empty.
  salesforce: {
    indexes: false,
    foreignKeys: false,
    triggers: false,
    ddl: false,
  },
  hbase: {
    indexes: false,
    foreignKeys: false,
    triggers: false,
    ddl: false,
  },
  qdrant: {
    indexes: false,
    foreignKeys: false,
    triggers: false,
    ddl: false,
  },
  milvus: {
    indexes: false,
    foreignKeys: false,
    triggers: false,
    ddl: false,
  },
  weaviate: {
    indexes: false,
    foreignKeys: false,
    triggers: false,
    ddl: false,
  },
  chromadb: {
    indexes: false,
    foreignKeys: false,
    triggers: false,
    ddl: false,
  },
  influxdb3: {
    indexes: false,
    foreignKeys: false,
    triggers: false,
    ddl: false,
  },
  influxdb: {
    indexes: false,
    foreignKeys: false,
    triggers: false,
    ddl: false,
  },
  victoriametrics: {
    indexes: false,
    foreignKeys: false,
    triggers: false,
    ddl: false,
  },
  questdb: {
    indexes: true,
    foreignKeys: false,
    triggers: false,
  },
};

export function getTableMetadataCapabilities(dbType?: DatabaseType, context?: { connectionType?: DatabaseType; exactIdentity?: boolean }): TableMetadataCapabilities {
  const capabilities = { ...defaultCapabilities, ...(dbType ? capabilityByType[dbType] : undefined) };
  // Exact JDBC currently implements columns, indexes and DDL only. Do not offer
  // metadata tabs whose requests cannot preserve the selected raw identity.
  if (context?.exactIdentity && context.connectionType === "jdbc") {
    return { ...capabilities, foreignKeys: false, constraints: false, triggers: false, partitions: false, layout: false };
  }
  return capabilities;
}

export function firstStructureMetadataTab(capabilities: TableMetadataCapabilities, isCreateMode: boolean): TableInfoTab {
  // Structure editing should open on an editable metadata page; DDL remains a
  // read-only fallback for databases that do not expose editable metadata.
  if (capabilities.columns) return "columns";
  if (capabilities.indexes) return "indexes";
  if (capabilities.foreignKeys) return "foreignKeys";
  if (capabilities.constraints) return "constraints";
  if (capabilities.triggers) return "triggers";
  if (!isCreateMode && capabilities.ddl) return "ddl";
  return "columns";
}

export function isStructureMetadataTabSupported(tab: TableInfoTab, capabilities: TableMetadataCapabilities, isCreateMode: boolean): boolean {
  return (
    (tab === "columns" && capabilities.columns) ||
    (tab === "indexes" && capabilities.indexes) ||
    (tab === "foreignKeys" && capabilities.foreignKeys) ||
    (tab === "constraints" && capabilities.constraints) ||
    (tab === "triggers" && capabilities.triggers) ||
    (tab === "partitions" && capabilities.partitions) ||
    (tab === "layout" && capabilities.layout && !isCreateMode) ||
    (tab === "ddl" && capabilities.ddl && !isCreateMode)
  );
}
