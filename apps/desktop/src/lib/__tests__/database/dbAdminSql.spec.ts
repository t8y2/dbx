import { beforeEach, describe, expect, it, vi } from "vitest";
import { BackendErrorException } from "@/lib/backend/errorUtils";

const apiMock = vi.hoisted(() => ({
  getColumns: vi.fn(),
  getTableComment: vi.fn(),
  listIndexes: vi.fn(),
  listForeignKeys: vi.fn(),
  listTriggers: vi.fn(),
  listConstraints: vi.fn(),
  executeQuery: vi.fn(),
  buildCreateTableSql: vi.fn(),
  buildDuplicateTableStructureSql: vi.fn(),
  buildMysqlAutoIncrementSql: vi.fn(),
  buildVacuumTableSql: vi.fn(),
}));

vi.mock("@/lib/backend/api", () => apiMock);

import {
  buildDuplicateTableStructurePlan,
  buildMysqlTableMaintenanceSql,
  buildRenamePostgresSchemaSql,
  buildVacuumTableSql,
  buildMysqlAutoIncrementSql,
  collectDuplicateTableColumnComments,
  damengDropSchemaExecutionSchema,
  damengDuplicateTableCreateOptions,
  duplicateTableStructureRequiresScript,
  isProtectedPostgresSchemaForRename,
  isValidPostgresSchemaRenameName,
  oracleDuplicateTableCreateOptions,
  sqlServerClonePrimaryKeyConstraintName,
  SQLSERVER_IDENTIFIER_MAX_LENGTH,
  summarizeMysqlTableMaintenanceResult,
  supportsMysqlAutoIncrement,
  supportsMysqlTableMaintenance,
  supportsPostgresSchemaRename,
  tableAdminSqlOptionsForRow,
  truncateTableStatement,
} from "@/lib/database/dbAdminSql";

beforeEach(() => {
  vi.resetAllMocks();
});

/**
 * #14717 review: the Object Browser must hand `foreignTable: true` to the drop
 * builder, or PostgreSQL answers `DROP TABLE` with "is not a table". The flag has
 * to survive separately from `row.type`, which the row normalizer folds into
 * "TABLE" for a foreign table.
 */
describe("Object Browser table admin SQL options", () => {
  it("marks a foreign-table row so the drop uses DROP FOREIGN TABLE", () => {
    const options = tableAdminSqlOptionsForRow({
      row: { name: "vmes_bfl_last", schema: "de_dd", foreignTable: true },
      databaseType: "postgres",
      schema: "de_dd",
      identifierQuote: '"',
    });

    expect(options.foreignTable).toBe(true);
    expect(options.tableName).toBe("vmes_bfl_last");
    expect(options.databaseType).toBe("postgres");
  });

  it("leaves an ordinary table without the foreign flag", () => {
    const options = tableAdminSqlOptionsForRow({
      row: { name: "orders", schema: "public" },
      databaseType: "postgres",
      schema: "public",
    });

    expect(options.foreignTable).toBeUndefined();
    expect(options.cascade).toBeUndefined();
  });

  it("keeps cascade independent from the foreign flag", () => {
    const options = tableAdminSqlOptionsForRow({
      row: { name: "remote", schema: "public", foreignTable: true },
      databaseType: "postgres",
      cascade: true,
    });

    expect(options).toMatchObject({ foreignTable: true, cascade: true });
  });
});

/**
 * #14717 review: the Object Browser must hand `foreignTable: true` to the drop
 * builder, or PostgreSQL answers `DROP TABLE` with "is not a table". The flag has
 * to survive separately from `row.type`, which the row normalizer folds into
 * "TABLE" for a foreign table.
 */
describe("Object Browser table admin SQL options", () => {
  it("marks a foreign-table row so the drop uses DROP FOREIGN TABLE", () => {
    const options = tableAdminSqlOptionsForRow({
      row: { name: "vmes_bfl_last", schema: "de_dd", foreignTable: true },
      databaseType: "postgres",
      schema: "de_dd",
      identifierQuote: '"',
    });

    expect(options.foreignTable).toBe(true);
    expect(options.tableName).toBe("vmes_bfl_last");
    expect(options.databaseType).toBe("postgres");
  });

  it("leaves an ordinary table without the foreign flag", () => {
    const options = tableAdminSqlOptionsForRow({
      row: { name: "orders", schema: "public" },
      databaseType: "postgres",
      schema: "public",
    });

    expect(options.foreignTable).toBeUndefined();
    expect(options.cascade).toBeUndefined();
  });

  it("keeps cascade independent from the foreign flag", () => {
    const options = tableAdminSqlOptionsForRow({
      row: { name: "remote", schema: "public", foreignTable: true },
      databaseType: "postgres",
      cascade: true,
    });

    expect(options).toMatchObject({ foreignTable: true, cascade: true });
  });
});

describe("MySQL AUTO_INCREMENT administration", () => {
  it("is available for supported MySQL-family connections", () => {
    for (const connection of [
      { db_type: "mysql", driver_profile: undefined },
      { db_type: "mysql", driver_profile: "" },
      { db_type: "mysql", driver_profile: " MySQL " },
      { db_type: "mysql", driver_profile: "mariadb" },
      { db_type: "mysql", driver_profile: "tidb" },
      { db_type: "mysql", driver_profile: "oceanbase" },
      { db_type: "mysql", driver_profile: "tdsql" },
      { db_type: "mysql", driver_profile: "polardb" },
      { db_type: "mysql", driver_profile: "greatsql" },
      { db_type: "mysql", driver_profile: "custom_mysql" },
      { db_type: "mysql", driver_profile: "dolt" },
      { db_type: "mysql", driver_profile: "goldendb" },
      { db_type: "goldendb", driver_profile: "goldendb" },
    ] as const) {
      expect(supportsMysqlAutoIncrement(connection as any), JSON.stringify(connection)).toBe(true);
    }

    for (const connection of [
      { db_type: "jdbc", driver_profile: "mysql" },
      { db_type: "mysql", driver_profile: "unknown" },
      { db_type: "doris", driver_profile: "doris" },
      { db_type: "mysql", driver_profile: "doris" },
      { db_type: "mysql", driver_profile: "selectdb" },
      { db_type: "mysql", driver_profile: "starrocks" },
      { db_type: "mysql", driver_profile: "manticoresearch" },
      { db_type: "doris", driver_profile: "selectdb" },
      { db_type: "starrocks", driver_profile: "starrocks" },
    ] as const) {
      expect(supportsMysqlAutoIncrement(connection as any), JSON.stringify(connection)).toBe(false);
    }
  });

  it("keeps the counter as a decimal string across the frontend boundary", async () => {
    apiMock.buildMysqlAutoIncrementSql.mockResolvedValue("ALTER TABLE `sales`.`events` AUTO_INCREMENT = 18446744073709551615;");

    await expect(
      buildMysqlAutoIncrementSql({
        databaseType: "mysql",
        driverProfile: "mysql",
        schema: "sales",
        tableName: "events",
        value: "18446744073709551615",
      }),
    ).resolves.toContain("18446744073709551615");
    expect(apiMock.buildMysqlAutoIncrementSql).toHaveBeenCalledWith(expect.objectContaining({ value: "18446744073709551615" }));
  });
});

describe("PostgreSQL-family VACUUM administration", () => {
  it("forwards independent FULL and ANALYZE options", async () => {
    apiMock.buildVacuumTableSql.mockResolvedValue('VACUUM FULL ANALYZE "public"."events";');

    await expect(
      buildVacuumTableSql({
        databaseType: "postgres",
        schema: "public",
        tableName: "events",
        full: true,
        analyze: true,
      }),
    ).resolves.toBe('VACUUM FULL ANALYZE "public"."events";');
    expect(apiMock.buildVacuumTableSql).toHaveBeenCalledWith({
      databaseType: "postgres",
      schema: "public",
      tableName: "events",
      full: true,
      analyze: true,
    });
  });
});

describe("collectDuplicateTableColumnComments", () => {
  it("preserves meaningful whitespace and excludes whitespace-only comments", () => {
    expect(
      collectDuplicateTableColumnComments([
        { name: "LEADING", comment: "  leading" },
        { name: "TRAILING", comment: "trailing  " },
        { name: "BOTH", comment: "  Owner's; display name  " },
        { name: "WHITESPACE_ONLY", comment: " \t\n" },
        { name: "EMPTY", comment: "" },
        { name: "NULL", comment: null },
      ]),
    ).toEqual([
      { name: "LEADING", comment: "  leading" },
      { name: "TRAILING", comment: "trailing  " },
      { name: "BOTH", comment: "  Owner's; display name  " },
    ]);
  });
});

describe("duplicateTableStructureRequiresScript", () => {
  it("detects generated table and column comment statements", () => {
    expect(duplicateTableStructureRequiresScript('CREATE TABLE "copy" (LIKE "source" INCLUDING ALL);\nCOMMENT ON TABLE "copy" IS \'orders\';')).toBe(true);
    expect(duplicateTableStructureRequiresScript('CREATE TABLE "copy" AS SELECT * FROM "source" WHERE 1=0;\nCOMMENT ON COLUMN "copy"."id" IS \'identifier\';')).toBe(true);
  });

  it("keeps single-statement structure copies on the query path", () => {
    expect(duplicateTableStructureRequiresScript('CREATE TABLE "copy" (LIKE "source" INCLUDING ALL);')).toBe(false);
  });
});

describe("oracleDuplicateTableCreateOptions", () => {
  it("preserves metadata while assigning non-conflicting dependent object names", () => {
    const options = oracleDuplicateTableCreateOptions({
      schema: "HR",
      targetName: "CUSTOMER_ORDERS_ARCHIVE_COPY",
      tableComment: "orders archive",
      columns: [
        {
          name: "ID",
          data_type: "NUMBER",
          is_nullable: false,
          column_default: "42",
          is_primary_key: true,
          comment: "identifier",
        },
      ] as any,
      indexes: [
        { name: "PK_CUSTOMER_ORDERS", columns: ["ID"], is_unique: true, is_primary: true },
        { name: "IDX_CUSTOMER_ORDERS_ID", columns: ["ID"], is_unique: false, is_primary: false },
      ] as any,
      foreignKeys: [{ name: "FK_CUSTOMER", column: "ID", ref_table: "CUSTOMERS", ref_column: "ID" }] as any,
      triggers: [{ name: "TRG_CUSTOMER_ORDERS", timing: "BEFORE EACH ROW", event: "INSERT", statement: "BEGIN NULL; END;" }] as any,
    });

    expect(options.tableName).toBe("CUSTOMER_ORDERS_ARCHIVE_COPY");
    expect(options.tableComment).toBe("orders archive");
    expect(options.columns[0]).toMatchObject({ name: "ID", defaultValue: "42", isPrimaryKey: true, comment: "identifier", original: undefined });
    expect(options.indexes).toHaveLength(1);
    expect(options.indexes[0]?.name).toMatch(/_IDX1$/);
    expect(options.indexes[0]?.name.length).toBeLessThanOrEqual(30);
    expect(options.foreignKeys?.[0]?.name).toMatch(/_FK1$/);
    expect(options.triggers?.[0]?.name).toMatch(/_TRG1$/);
    expect(options.foreignKeys?.[0]?.original).toBeUndefined();
    expect(options.triggers?.[0]?.original).toBeUndefined();
  });
});

describe("damengDuplicateTableCreateOptions", () => {
  it("preserves columns, comments, primary keys, and independent supported indexes", () => {
    const options = damengDuplicateTableCreateOptions({
      schema: "APP",
      targetName: "orders_copy",
      tableComment: "orders clone",
      columns: [
        {
          name: "ID",
          data_type: "INT",
          is_nullable: false,
          column_default: "42",
          is_primary_key: true,
          extra: "IDENTITY(10, 2)",
          comment: "identifier",
        },
        {
          name: "TENANT_ID",
          data_type: "INT",
          is_nullable: false,
          column_default: null,
          is_primary_key: false,
          extra: null,
          comment: null,
        },
        {
          name: "EMAIL",
          data_type: "VARCHAR(255)",
          is_nullable: true,
          column_default: "'unknown'",
          is_primary_key: false,
          extra: null,
          comment: "email address",
        },
      ] as any,
      indexes: [
        { name: "PK_ORDERS", columns: ["ID"], is_unique: true, is_primary: true, index_type: "NORMAL" },
        { name: "IDX_ORDERS_TENANT_EMAIL", columns: ["TENANT_ID", "EMAIL"], is_unique: false, is_primary: false, index_type: "NORMAL" },
        { name: "UX_ORDERS_EMAIL_TENANT", columns: ["EMAIL", "TENANT_ID"], is_unique: true, is_primary: false, index_type: "NORMAL" },
        { name: "BMX_ORDERS_TENANT", columns: ["TENANT_ID"], is_unique: false, is_primary: false, index_type: "BITMAP" },
        { name: "SYS_INNER_ORDERS", columns: ["ID"], is_unique: false, is_primary: false, index_type: "INNER CLUSTER INDEX" },
        { name: "IDX_ORDERS_DOMAIN", columns: ["EMAIL"], is_unique: false, is_primary: false, index_type: "DOMAIN" },
      ] as any,
    });

    expect(options).toMatchObject({ databaseType: "dameng", schema: "APP", tableName: "orders_copy", tableComment: "orders clone" });
    expect(options.columns).toHaveLength(3);
    expect(options.columns[0]).toMatchObject({
      name: "ID",
      defaultValue: "42",
      isNullable: false,
      isPrimaryKey: true,
      comment: "identifier",
      extra: { autoIncrement: true, identity: { seed: 10, increment: 2 } },
      original: undefined,
      originalPosition: undefined,
    });
    expect(options.columns[2]).toMatchObject({ name: "EMAIL", defaultValue: "'unknown'", isNullable: true, comment: "email address" });
    expect(options.indexes).toHaveLength(3);
    expect(options.indexes.map((index) => index.columns)).toEqual([["TENANT_ID", "EMAIL"], ["EMAIL", "TENANT_ID"], ["TENANT_ID"]]);
    expect(options.indexes.map((index) => index.isUnique)).toEqual([false, true, false]);
    expect(options.indexes.map((index) => index.indexType)).toEqual(["NORMAL", "NORMAL", "BITMAP"]);
    expect(options.indexes.map((index) => index.name)).toEqual(["ORDERS_COPY_IDX1", "ORDERS_COPY_IDX2", "ORDERS_COPY_IDX3"]);
    expect(options.indexes.every((index) => index.original === undefined && index.isPrimary === false)).toBe(true);
    expect(options.foreignKeys).toEqual([]);
    expect(options.triggers).toEqual([]);
  });

  it("keeps deterministic index names stable when unsupported metadata is interleaved", () => {
    const columns = [{ name: "ID", data_type: "INT", is_nullable: false, column_default: null, is_primary_key: false, extra: null }] as any;
    const supportedIndexes = [
      { name: "IDX_ONE", columns: ["ID"], is_unique: false, is_primary: false, index_type: "NORMAL" },
      { name: "IDX_TWO", columns: ["ID"], is_unique: true, is_primary: false, index_type: "BITMAP" },
    ] as any;
    const interleavedIndexes = [supportedIndexes[0], { name: "SYS_INNER", columns: ["ID"], is_unique: false, is_primary: false, index_type: "INTERNAL INDEX" }, { name: "IDX_DOMAIN", columns: ["ID"], is_unique: false, is_primary: false, index_type: "DOMAIN" }, supportedIndexes[1]] as any;

    const expected = damengDuplicateTableCreateOptions({ targetName: "ORDERS_COPY", columns, indexes: supportedIndexes });
    const actual = damengDuplicateTableCreateOptions({ targetName: "ORDERS_COPY", columns, indexes: interleavedIndexes });

    expect(actual.indexes.map((index) => index.name)).toEqual(expected.indexes.map((index) => index.name));
    expect(actual.indexes.map((index) => index.indexType)).toEqual(["NORMAL", "BITMAP"]);
  });

  it("generates bounded, distinct names for long, quoted, and mixed-case targets", () => {
    const targetName = `Order"Archive_${"副本".repeat(70)}_mixedCase`;
    const options = damengDuplicateTableCreateOptions({
      targetName,
      columns: [{ name: "ID", data_type: "INT", is_nullable: false, column_default: null, is_primary_key: false, extra: null }] as any,
      indexes: [
        { name: "IDX_ONE", columns: ["ID"], is_unique: false, is_primary: false, index_type: "NORMAL" },
        { name: "IDX_TWO", columns: ["ID"], is_unique: false, is_primary: false, index_type: null },
      ] as any,
    });

    expect(options.tableName).toBe(targetName);
    expect(options.indexes).toHaveLength(2);
    expect(new Set(options.indexes.map((index) => index.name)).size).toBe(2);
    expect(options.indexes.every((index) => Array.from(index.name).length <= 128)).toBe(true);
    expect(options.indexes[0]?.name).toMatch(/_IDX1$/);
    expect(options.indexes[1]?.name).toMatch(/_IDX2$/);
  });

  it("keeps a no-index clone as a structured empty-table definition", () => {
    const options = damengDuplicateTableCreateOptions({
      targetName: "EMPTY_COPY",
      tableComment: "empty clone",
      columns: [{ name: "ID", data_type: "INT", is_nullable: true, column_default: null, is_primary_key: false, extra: null, comment: "identifier" }] as any,
      indexes: [],
    });

    expect(options.columns[0]).toMatchObject({ name: "ID", comment: "identifier" });
    expect(options.indexes).toEqual([]);
    expect(options.tableComment).toBe("empty clone");
  });

  it.each(["data_source_copy", "DATA_SOURCE_COPY", "Data_Source_copy", 'data"source_copy', "数据源_副本"])("preserves the requested Dameng clone name %s", (targetName) => {
    const columns = [{ name: "ID", data_type: "INT", is_nullable: false, column_default: null, is_primary_key: false, extra: null }] as any;

    expect(damengDuplicateTableCreateOptions({ targetName, columns, indexes: [] }).tableName).toBe(targetName);
  });
});

describe("buildDuplicateTableStructurePlan", () => {
  it("refuses OceanBase structure cloning when source column metadata cannot be read", async () => {
    apiMock.getColumns.mockRejectedValueOnce(new Error("source columns inaccessible"));
    apiMock.buildDuplicateTableStructureSql.mockResolvedValue('CREATE TABLE "APP"."COPY" AS SELECT * FROM "APP"."SOURCE" WHERE 1=0;');
    await expect(buildDuplicateTableStructurePlan({ connectionId: "ob-clone", database: "APP", databaseType: "oceanbase-oracle", schema: "APP", sourceName: "SOURCE", targetName: "COPY" })).rejects.toThrow("source columns inaccessible");
    expect(apiMock.buildDuplicateTableStructureSql).not.toHaveBeenCalled();
  });

  it("does not list confirmed system NOT NULL constraints as OceanBase clone exclusions", async () => {
    apiMock.getColumns.mockResolvedValue([
      { name: "ID", data_type: "NUMBER", is_nullable: false, column_default: null, is_primary_key: true },
      { name: "CODE", data_type: "VARCHAR2", is_nullable: false, column_default: null, is_primary_key: false },
    ]);
    apiMock.listConstraints.mockResolvedValue([
      { name: "PK_ORDERS", constraint_type: "PRIMARY KEY", columns: ["ID"], definition: "", ref_columns: [], enabled: true, valid: true, deferrable: false, initially_deferred: false },
      { name: "SYS_C008648", constraint_type: "NOT NULL", columns: ["CODE"], definition: '"CODE" IS NOT NULL', ref_columns: [], enabled: true, valid: true, deferrable: false, initially_deferred: false },
      { name: "UQ_ORDERS_CODE", constraint_type: "UNIQUE", columns: ["CODE"], definition: "", ref_columns: [], enabled: true, valid: true, deferrable: false, initially_deferred: false },
    ]);
    apiMock.listIndexes.mockResolvedValue([]);
    apiMock.listTriggers.mockResolvedValue([]);
    apiMock.buildCreateTableSql.mockResolvedValue({ statements: ['CREATE TABLE "APP"."COPY" ("ID" NUMBER, "CODE" VARCHAR2(100) NOT NULL);'], warnings: [] });
    apiMock.executeQuery.mockImplementation(async (_connection: string, _database: string, sql: string) => {
      if (sql.includes("SYS.ALL_TAB_COMMENTS")) return { rows: [[null]], execution_error: false } as never;
      if (sql.includes("SYS.ALL_IND_COLUMNS")) return { rows: [], execution_error: false } as never;
      if (sql.includes("SYS.ALL_OBJECTS")) return { rows: [], execution_error: false } as never;
      if (sql.includes("SYS.ALL_TAB_COLS")) return { rows: [], execution_error: false } as never;
      if (sql.includes("SYS.ALL_CONSTRAINTS")) return { rows: [["UQ_ORDERS_CODE", "U", "UQ_ORDERS_CODE"]], execution_error: false } as never;
      if (sql.includes("SYS.ALL_TABLES")) return { rows: [["NO", "N"]], execution_error: false } as never;
      return { rows: [], execution_error: false } as never;
    });

    const plan = await buildDuplicateTableStructurePlan({ connectionId: "ob-clone", database: "APP", databaseType: "oceanbase-oracle", schema: "APP", sourceName: "ORDERS", targetName: "COPY" });
    const names = plan.oceanbaseClone?.exclusions.filter((item) => item.kind === "constraint").map((item) => item.name);
    expect(names).not.toContain("SYS_C008648");
    expect(names).toContain("UQ_ORDERS_CODE");
  });

  it("loads Oracle metadata through the list APIs and builds a script", async () => {
    const columns = [{ name: "ID", data_type: "NUMBER", is_nullable: false, column_default: "42", is_primary_key: true }];
    const indexes = [{ name: "IDX_ORDERS_ID", columns: ["ID"], is_unique: false, is_primary: false }];
    const foreignKeys = [{ name: "FK_ORDERS_CUSTOMER", column: "ID", ref_schema: "CRM", ref_table: "CUSTOMERS", ref_column: "ID", on_delete: "CASCADE" }];
    const triggers = [{ name: "TRG_ORDERS", timing: "BEFORE EACH ROW", event: "INSERT", statement: "BEGIN NULL; END;" }];
    apiMock.getColumns.mockResolvedValue(columns);
    apiMock.getTableComment.mockResolvedValue("orders");
    apiMock.listIndexes.mockResolvedValue(indexes);
    apiMock.listForeignKeys.mockResolvedValue(foreignKeys);
    apiMock.listTriggers.mockResolvedValue(triggers);
    apiMock.buildCreateTableSql.mockResolvedValue({ statements: ["CREATE TABLE ...;", "CREATE INDEX ...;"], warnings: [] });

    const plan = await buildDuplicateTableStructurePlan({
      connectionId: "oracle-1",
      database: "XEPDB1",
      databaseType: "oracle",
      schema: "HR",
      sourceName: "ORDERS",
      targetName: "ORDERS_COPY",
    });

    expect(apiMock.getColumns).toHaveBeenCalledWith("oracle-1", "XEPDB1", "HR", "ORDERS", undefined);
    expect(apiMock.getTableComment).toHaveBeenCalledWith("oracle-1", "XEPDB1", "HR", "ORDERS", undefined);
    expect(apiMock.listIndexes).toHaveBeenCalledWith("oracle-1", "XEPDB1", "HR", "ORDERS", undefined);
    expect(apiMock.listForeignKeys).toHaveBeenCalledWith("oracle-1", "XEPDB1", "HR", "ORDERS", undefined);
    expect(apiMock.listTriggers).toHaveBeenCalledWith("oracle-1", "XEPDB1", "HR", "ORDERS", undefined);
    expect(apiMock.buildCreateTableSql).toHaveBeenCalledWith(
      expect.objectContaining({
        databaseType: "oracle",
        schema: "HR",
        tableName: "ORDERS_COPY",
        tableComment: "orders",
      }),
    );
    expect(plan).toEqual({ sql: "CREATE TABLE ...;\nCREATE INDEX ...;", sourceColumns: columns, executeAsScript: true });
  });

  it("loads Dameng columns and indexes through the structured DDL builder", async () => {
    const columns = [{ name: "ID", data_type: "INT", is_nullable: false, column_default: null, is_primary_key: true }];
    const indexes = [{ name: "IDX_ORDERS_ID", columns: ["ID"], is_unique: false, is_primary: false, index_type: "NORMAL" }];
    apiMock.getColumns.mockResolvedValue(columns);
    apiMock.listIndexes.mockResolvedValue(indexes);
    apiMock.buildCreateTableSql.mockResolvedValue({ statements: ["CREATE TABLE ...;", "CREATE INDEX ...;"], warnings: [] });
    apiMock.buildDuplicateTableStructureSql.mockResolvedValue('CREATE TABLE "SYSDBA".ORDERS_COPY AS SELECT * FROM "SYSDBA"."ORDERS" WHERE 1=0;');

    const plan = await buildDuplicateTableStructurePlan({
      connectionId: "dameng-1",
      database: "DAMENG",
      databaseType: "dameng",
      schema: "SYSDBA",
      sourceName: "ORDERS",
      targetName: "orders_copy",
    });

    expect(apiMock.getColumns).toHaveBeenCalledWith("dameng-1", "DAMENG", "SYSDBA", "ORDERS", undefined);
    expect(apiMock.listIndexes).toHaveBeenCalledWith("dameng-1", "DAMENG", "SYSDBA", "ORDERS", undefined);
    expect(apiMock.buildCreateTableSql).toHaveBeenCalledWith(
      expect.objectContaining({
        databaseType: "dameng",
        schema: "SYSDBA",
        tableName: "orders_copy",
      }),
    );
    expect(apiMock.buildDuplicateTableStructureSql).not.toHaveBeenCalled();
    expect(plan).toEqual({ sql: "CREATE TABLE ...;\nCREATE INDEX ...;", sourceColumns: columns, executeAsScript: true });
  });

  it("fails before DDL generation when Dameng column metadata loading fails", async () => {
    apiMock.getColumns.mockRejectedValue(new Error("metadata unavailable"));
    apiMock.listIndexes.mockResolvedValue([]);

    await expect(
      buildDuplicateTableStructurePlan({
        connectionId: "dameng-1",
        database: "DAMENG",
        databaseType: "dameng",
        schema: "SYSDBA",
        sourceName: "SOURCE",
        targetName: "COPY",
      }),
    ).rejects.toThrow("metadata unavailable");

    expect(apiMock.buildCreateTableSql).not.toHaveBeenCalled();
    expect(apiMock.buildDuplicateTableStructureSql).not.toHaveBeenCalled();
  });

  it("fails before DDL generation when Dameng index metadata loading fails", async () => {
    apiMock.getColumns.mockResolvedValue([{ name: "ID", data_type: "INT", is_nullable: false, column_default: null, is_primary_key: false }]);
    apiMock.listIndexes.mockRejectedValue(new Error("index metadata unavailable"));

    await expect(
      buildDuplicateTableStructurePlan({
        connectionId: "dameng-1",
        database: "DAMENG",
        databaseType: "dameng",
        schema: "SYSDBA",
        sourceName: "SOURCE",
        targetName: "COPY",
      }),
    ).rejects.toThrow("index metadata unavailable");

    expect(apiMock.buildCreateTableSql).not.toHaveBeenCalled();
    expect(apiMock.buildDuplicateTableStructureSql).not.toHaveBeenCalled();
  });

  it("fails rather than execute partial Dameng DDL when generation warns", async () => {
    apiMock.getColumns.mockResolvedValue([{ name: "ID", data_type: "INT", is_nullable: false, column_default: null, is_primary_key: false }]);
    apiMock.listIndexes.mockResolvedValue([]);
    apiMock.buildCreateTableSql.mockResolvedValue({ statements: ["CREATE TABLE ...;"], warnings: ["unsupported metadata"] });

    await expect(
      buildDuplicateTableStructurePlan({
        connectionId: "dameng-1",
        database: "DAMENG",
        databaseType: "dameng",
        schema: "SYSDBA",
        sourceName: "SOURCE",
        targetName: "COPY",
      }),
    ).rejects.toThrow("unsupported metadata");

    expect(apiMock.buildDuplicateTableStructureSql).not.toHaveBeenCalled();
  });

  it("loads Vastbase source comments without rebuilding constraints or defaults", async () => {
    const columns = [
      { name: '备"注', comment: "  客户's;备注  ", data_type: "text", is_nullable: true, column_default: "'default'", is_primary_key: false },
      ...[null, "", " \t\n ", undefined].map((comment, index) => ({ name: `empty_${index}`, comment, data_type: "text", is_nullable: true, column_default: null, is_primary_key: false })),
    ];
    apiMock.getColumns.mockResolvedValue(columns);
    const sql = 'CREATE TABLE "copy" AS SELECT * FROM "source" WHERE 1=0;\nCOMMENT ON TABLE "copy" IS \'订单\';\nCOMMENT ON COLUMN "copy"."note" IS \'备注\';';
    apiMock.buildDuplicateTableStructureSql.mockResolvedValue(sql);

    const plan = await buildDuplicateTableStructurePlan({
      connectionId: "vastbase-1",
      database: "app",
      catalog: "catalog",
      databaseType: "vastbase",
      schema: '业"务',
      sourceName: '订"单',
      targetName: '订"单_副本',
      tableComment: "  客户's;订单  ",
      identifierQuote: '"',
    });

    expect(apiMock.getColumns).toHaveBeenCalledExactlyOnceWith("vastbase-1", "app", '业"务', '订"单', "catalog");
    expect(apiMock.buildDuplicateTableStructureSql).toHaveBeenCalledExactlyOnceWith({
      databaseType: "vastbase",
      schema: '业"务',
      sourceName: '订"单',
      targetName: '订"单_副本',
      tableComment: "  客户's;订单  ",
      columnComments: [{ name: '备"注', comment: "  客户's;备注  " }],
      identifierQuote: '"',
    });
    expect(plan).toEqual({ sql, sourceColumns: columns, executeAsScript: true });
    expect(apiMock.listIndexes).not.toHaveBeenCalled();
    expect(apiMock.buildCreateTableSql).not.toHaveBeenCalled();
    expect(apiMock.getTableComment).not.toHaveBeenCalled();
  });

  it.each([null, "", " \t\n "])("reuses Vastbase columns and keeps absent comments optional: %j", async (comment) => {
    const columns = [{ name: "note", comment, data_type: "text", is_nullable: true, column_default: null, is_primary_key: false }];
    const sql = 'CREATE TABLE "copy" AS SELECT * FROM "source" WHERE 1=0;';
    apiMock.buildDuplicateTableStructureSql.mockResolvedValue(sql);

    const plan = await buildDuplicateTableStructurePlan({ connectionId: "vastbase-1", database: "app", databaseType: "vastbase", sourceName: "source", targetName: "copy", tableComment: comment, sourceColumns: columns });

    expect(apiMock.getColumns).not.toHaveBeenCalled();
    expect(apiMock.buildDuplicateTableStructureSql).toHaveBeenCalledWith(expect.objectContaining({ tableComment: comment, columnComments: [] }));
    expect(plan).toEqual({ sql, sourceColumns: columns, executeAsScript: false });
  });

  it("does not silently clone Vastbase without comments when column metadata fails", async () => {
    const error = new Error("column metadata unavailable");
    apiMock.getColumns.mockRejectedValueOnce(error);

    await expect(buildDuplicateTableStructurePlan({ connectionId: "vastbase-1", database: "app", databaseType: "vastbase", sourceName: "source", targetName: "copy" })).rejects.toBe(error);
    expect(apiMock.getColumns).toHaveBeenCalledExactlyOnceWith("vastbase-1", "app", "", "source", undefined);
    expect(apiMock.buildDuplicateTableStructureSql).not.toHaveBeenCalled();
  });

  it.each(["oscar", "kingbase"] as const)("loads %s source column comments and keeps table and column comments in the clone plan", async (databaseType) => {
    const columns = [
      { name: "ID", comment: null, data_type: "int", is_nullable: false, column_default: null, is_primary_key: true },
      { name: "NAME", comment: "  用户's;姓名  ", data_type: "varchar(50)", is_nullable: true, column_default: null, is_primary_key: false },
      { name: "BLANK", comment: " \t\n ", data_type: "varchar(50)", is_nullable: true, column_default: null, is_primary_key: false },
    ];
    const sql = 'CREATE TABLE "SYSDBA"."USERS_COPY" AS SELECT * FROM "SYSDBA"."USERS" WHERE 1=0;\nCOMMENT ON TABLE "SYSDBA"."USERS_COPY" IS \'  用户\'\'s;表  \';\nCOMMENT ON COLUMN "SYSDBA"."USERS_COPY"."NAME" IS \'  用户\'\'s;姓名  \';';
    apiMock.getColumns.mockResolvedValue(columns);
    apiMock.buildDuplicateTableStructureSql.mockResolvedValue(sql);

    const plan = await buildDuplicateTableStructurePlan({
      connectionId: "connection-1",
      database: "osrdb",
      catalog: "catalog",
      databaseType,
      schema: "SYSDBA",
      sourceName: "USERS",
      targetName: "USERS_COPY",
      tableComment: "  用户's;表  ",
      identifierQuote: '"',
    });

    expect(apiMock.getColumns).toHaveBeenCalledExactlyOnceWith("connection-1", "osrdb", "SYSDBA", "USERS", "catalog");
    expect(apiMock.buildDuplicateTableStructureSql).toHaveBeenCalledExactlyOnceWith({
      databaseType,
      schema: "SYSDBA",
      sourceName: "USERS",
      targetName: "USERS_COPY",
      tableComment: "  用户's;表  ",
      columnComments: [{ name: "NAME", comment: "  用户's;姓名  " }],
      identifierQuote: '"',
    });
    expect(plan).toEqual({ sql, sourceColumns: columns, executeAsScript: true });
    expect(apiMock.listIndexes).not.toHaveBeenCalled();
    expect(apiMock.buildCreateTableSql).not.toHaveBeenCalled();
    expect(apiMock.getTableComment).not.toHaveBeenCalled();
  });

  it.each([null, "", " \t\n "])("reuses Oscar columns and keeps absent comments optional: %j", async (comment) => {
    const columns = [{ name: "note", comment, data_type: "text", is_nullable: true, column_default: null, is_primary_key: false }];
    const sql = 'CREATE TABLE "copy" AS SELECT * FROM "source" WHERE 1=0;';
    apiMock.buildDuplicateTableStructureSql.mockResolvedValue(sql);

    const plan = await buildDuplicateTableStructurePlan({
      connectionId: "oscar-1",
      database: "osrdb",
      databaseType: "oscar",
      sourceName: "source",
      targetName: "copy",
      tableComment: comment,
      sourceColumns: columns,
    });

    expect(apiMock.getColumns).not.toHaveBeenCalled();
    expect(apiMock.buildDuplicateTableStructureSql).toHaveBeenCalledWith(expect.objectContaining({ tableComment: comment, columnComments: [] }));
    expect(plan).toEqual({ sql, sourceColumns: columns, executeAsScript: false });
  });

  it("does not silently clone Oscar without comments when column metadata fails", async () => {
    const error = new Error("column metadata unavailable");
    apiMock.getColumns.mockRejectedValueOnce(error);

    await expect(buildDuplicateTableStructurePlan({ connectionId: "oscar-1", database: "osrdb", databaseType: "oscar", sourceName: "source", targetName: "copy" })).rejects.toBe(error);
    expect(apiMock.getColumns).toHaveBeenCalledExactlyOnceWith("oscar-1", "osrdb", "", "source", undefined);
    expect(apiMock.buildDuplicateTableStructureSql).not.toHaveBeenCalled();
  });

  const kingbaseClone = { connectionId: "kingbase-1", database: "app", databaseType: "kingbase", schema: "public", sourceName: "source", targetName: "copy" } as const;

  it.each([
    ["Web", new BackendErrorException("Agent RPC error (-1): KINGBASE_CATALOG_OID_UNAVAILABLE: kb: column c.oid does not exist")],
    ["desktop with an older agent", 'Agent RPC error (-1): kb: column "rel.oid" does not exist'],
  ])("clones Kingbase structure when the catalog OID is unavailable on %s", async (_transport, error) => {
    apiMock.getColumns.mockRejectedValueOnce(error);
    const sql = 'CREATE TABLE "copy" AS SELECT * FROM "source" WHERE 1=0;\nCOMMENT ON TABLE "copy" IS \'table note\';';
    apiMock.buildDuplicateTableStructureSql.mockResolvedValueOnce(sql);

    await expect(buildDuplicateTableStructurePlan({ ...kingbaseClone, tableComment: "table note" })).resolves.toEqual({ sql, sourceColumns: undefined, executeAsScript: true, commentMetadataIncomplete: true });
    expect(apiMock.buildDuplicateTableStructureSql).toHaveBeenCalledWith(expect.objectContaining({ tableComment: "table note", columnComments: [] }));
  });

  it.each(["Agent RPC error (-1): kb: permission denied for relation sys_class", "Agent RPC error (-1): kb: column a.attnum does not exist", "column query timed out"])("surfaces unrelated Kingbase column errors: %s", async (message) => {
    apiMock.getColumns.mockRejectedValueOnce(new Error(message));

    await expect(buildDuplicateTableStructurePlan({ ...kingbaseClone, tableComment: "table note" })).rejects.toThrow(message);
    expect(apiMock.buildDuplicateTableStructureSql).not.toHaveBeenCalled();
  });

  it("requires Kingbase column metadata to plan a clone with data", async () => {
    const error = new Error("Agent RPC error (-1): KINGBASE_CATALOG_OID_UNAVAILABLE: kb: column c.oid does not exist");
    apiMock.getColumns.mockRejectedValueOnce(error);

    await expect(buildDuplicateTableStructurePlan({ ...kingbaseClone, tableComment: "table note", copyData: true })).rejects.toBe(error);
    expect(apiMock.buildDuplicateTableStructureSql).not.toHaveBeenCalled();
  });

  it("rejects a Kingbase clone with no writable columns before building SQL", async () => {
    await expect(buildDuplicateTableStructurePlan({ ...kingbaseClone, tableComment: "table note", copyData: true, sourceColumns: [] })).rejects.toThrow("No writable columns");
    expect(apiMock.buildDuplicateTableStructureSql).not.toHaveBeenCalled();
  });

  it.each([
    [false, "Agent RPC error (-1): unknown method: get_table_comment"],
    [true, new BackendErrorException("unknown method: get_table_comment")],
  ] as const)("keeps planning a Kingbase clone with copyData=%s when the old agent lacks table comments", async (copyData, error) => {
    apiMock.getTableComment.mockRejectedValueOnce(error);
    const columns = [{ name: "note", comment: "column note", data_type: "text", is_nullable: true, column_default: null, is_primary_key: false }];
    const sql = "CREATE TABLE copy AS SELECT * FROM source WHERE 1=0;\nCOMMENT ON COLUMN copy.note IS 'column note';";
    apiMock.getColumns.mockResolvedValueOnce(columns);
    apiMock.buildDuplicateTableStructureSql.mockResolvedValueOnce(sql);

    await expect(buildDuplicateTableStructurePlan({ ...kingbaseClone, copyData })).resolves.toEqual({ sql, sourceColumns: columns, executeAsScript: true, commentMetadataIncomplete: true });
    expect(apiMock.buildDuplicateTableStructureSql).toHaveBeenCalledWith(expect.objectContaining({ tableComment: null, columnComments: [{ name: "note", comment: "column note" }] }));
  });

  it("clones only the structure when both Kingbase comment lookups are unavailable", async () => {
    apiMock.getTableComment.mockRejectedValueOnce("unknown method: get_table_comment");
    apiMock.getColumns.mockRejectedValueOnce("Agent RPC error (-1): kb: column c.oid does not exist");
    const sql = "CREATE TABLE copy AS SELECT * FROM source WHERE 1=0;";
    apiMock.buildDuplicateTableStructureSql.mockResolvedValueOnce(sql);

    await expect(buildDuplicateTableStructurePlan(kingbaseClone)).resolves.toEqual({ sql, sourceColumns: undefined, executeAsScript: false, commentMetadataIncomplete: true });
    expect(apiMock.buildDuplicateTableStructureSql).toHaveBeenCalledWith(expect.objectContaining({ tableComment: null, columnComments: [] }));
  });

  it.each(["Agent RPC error (-1): kb: permission denied for relation sys_class", "get_table_comment timed out", "Agent RPC error (-1): unknown method: get_columns"])("surfaces unrelated Kingbase table-comment errors: %s", async (message) => {
    const error = new Error(message);
    apiMock.getTableComment.mockRejectedValueOnce(error);

    await expect(buildDuplicateTableStructurePlan({ ...kingbaseClone, sourceColumns: [] })).rejects.toBe(error);
    expect(apiMock.buildDuplicateTableStructureSql).not.toHaveBeenCalled();
  });

  it("loads the Kingbase table comment when the source entry has none", async () => {
    apiMock.getTableComment.mockResolvedValue("table comment");
    const sql = "CREATE TABLE copy AS SELECT * FROM source WHERE 1=0;\nCOMMENT ON TABLE copy IS 'table comment';";
    apiMock.buildDuplicateTableStructureSql.mockResolvedValue(sql);

    const plan = await buildDuplicateTableStructurePlan({
      connectionId: "kingbase-1",
      database: "app",
      databaseType: "kingbase",
      schema: "public",
      sourceName: "source",
      targetName: "copy",
      sourceColumns: [],
    });

    expect(apiMock.getTableComment).toHaveBeenCalledExactlyOnceWith("kingbase-1", "app", "public", "source", undefined);
    expect(apiMock.getColumns).not.toHaveBeenCalled();
    expect(apiMock.buildDuplicateTableStructureSql).toHaveBeenCalledWith(expect.objectContaining({ tableComment: "table comment", columnComments: [] }));
    expect(plan).toEqual({ sql, sourceColumns: [], executeAsScript: true });
  });

  it.each(["postgres", "mysql", "highgo", undefined] as const)("keeps %s clones on the generic path", async (databaseType) => {
    apiMock.buildDuplicateTableStructureSql.mockResolvedValue('CREATE TABLE "copy" (LIKE "source" INCLUDING ALL);');

    const plan = await buildDuplicateTableStructurePlan({
      connectionId: "postgres-1",
      database: "app",
      databaseType,
      schema: "public",
      sourceName: "source",
      targetName: "copy",
    });

    expect(apiMock.buildDuplicateTableStructureSql).toHaveBeenCalledWith(expect.objectContaining({ databaseType, sourceName: "source", targetName: "copy", columnComments: [] }));
    expect(apiMock.getColumns).not.toHaveBeenCalled();
    expect(apiMock.listIndexes).not.toHaveBeenCalled();
    expect(apiMock.buildCreateTableSql).not.toHaveBeenCalled();
    expect(plan).toEqual({ sql: 'CREATE TABLE "copy" (LIKE "source" INCLUDING ALL);', sourceColumns: undefined, executeAsScript: false });
  });

  it("recreates the SQL Server primary key that SELECT INTO drops", async () => {
    apiMock.getColumns.mockResolvedValue([]);
    apiMock.getTableComment.mockResolvedValue(null);
    apiMock.listIndexes.mockResolvedValue([
      { name: "PK_ORDERS", columns: ["ID", "SEQ"], is_unique: true, is_primary: true },
      { name: "IDX_ORDERS_CUSTOMER", columns: ["CUSTOMER"], is_unique: false, is_primary: false },
    ]);
    apiMock.buildDuplicateTableStructureSql.mockResolvedValue("SELECT TOP 0 * INTO [dbo].[orders_copy] FROM [dbo].[orders];\nALTER TABLE [dbo].[orders_copy] ADD CONSTRAINT [PK_orders_copy] PRIMARY KEY ([ID], [SEQ]);");

    const plan = await buildDuplicateTableStructurePlan({
      connectionId: "mssql-1",
      database: "app",
      databaseType: "sqlserver",
      schema: "dbo",
      sourceName: "orders",
      targetName: "orders_copy",
    });

    expect(apiMock.listIndexes).toHaveBeenCalledWith("mssql-1", "app", "dbo", "orders", undefined);
    expect(apiMock.buildDuplicateTableStructureSql).toHaveBeenCalledWith(expect.objectContaining({ databaseType: "sqlserver", primaryKeyColumns: ["ID", "SEQ"], primaryKeyConstraintName: "PK_orders_copy" }));
    expect(plan.executeAsScript).toBe(true);
  });

  it("renames the SQL Server clone PK when it would collide with a source index", async () => {
    apiMock.getColumns.mockResolvedValue([]);
    apiMock.getTableComment.mockResolvedValue(null);
    apiMock.listIndexes.mockResolvedValue([
      { name: "PK_ORDERS", columns: ["ID"], is_unique: true, is_primary: true },
      { name: "PK_orders_copy", columns: ["FLAG"], is_unique: false, is_primary: false },
    ]);
    apiMock.buildDuplicateTableStructureSql.mockResolvedValue("");

    await buildDuplicateTableStructurePlan({
      connectionId: "mssql-1",
      database: "app",
      databaseType: "sqlserver",
      schema: "dbo",
      sourceName: "orders",
      targetName: "orders_copy",
    });

    expect(apiMock.buildDuplicateTableStructureSql).toHaveBeenCalledWith(expect.objectContaining({ primaryKeyConstraintName: "PK_orders_copy_2" }));
  });

  it("caps the SQL Server clone PK name at the 128-character identifier limit", () => {
    const indexes = [{ name: "IDX", columns: ["ID"], is_unique: false, is_primary: false }];
    const longTarget = `orders_${"x".repeat(200)}`;
    const name = sqlServerClonePrimaryKeyConstraintName(indexes, longTarget);

    expect(name.length).toBeLessThanOrEqual(SQLSERVER_IDENTIFIER_MAX_LENGTH);
    expect(name.startsWith("PK_orders_")).toBe(true);
  });

  it("keeps the dedup suffix within the identifier limit for long targets", () => {
    const longTarget = `orders_${"x".repeat(200)}`;
    const colliding = `PK_${longTarget}`.slice(0, SQLSERVER_IDENTIFIER_MAX_LENGTH);
    const indexes = [
      { name: "IDX", columns: ["ID"], is_unique: false, is_primary: false },
      { name: colliding, columns: ["FLAG"], is_unique: false, is_primary: false },
    ];

    const name = sqlServerClonePrimaryKeyConstraintName(indexes as never, longTarget);

    expect(name.length).toBeLessThanOrEqual(SQLSERVER_IDENTIFIER_MAX_LENGTH);
    expect(name.endsWith("_2")).toBe(true);
  });

  it("keeps primary-key-free SQL Server clones on a single statement", async () => {
    apiMock.getColumns.mockResolvedValue([]);
    apiMock.getTableComment.mockResolvedValue(null);
    apiMock.listIndexes.mockResolvedValue([{ name: "IDX_ORDERS_CUSTOMER", columns: ["CUSTOMER"], is_unique: false, is_primary: false }]);
    apiMock.buildDuplicateTableStructureSql.mockResolvedValue("SELECT TOP 0 * INTO [orders_copy] FROM [orders];");

    const plan = await buildDuplicateTableStructurePlan({
      connectionId: "mssql-1",
      database: "app",
      databaseType: "sqlserver",
      schema: undefined,
      sourceName: "orders",
      targetName: "orders_copy",
    });

    expect(apiMock.buildDuplicateTableStructureSql).toHaveBeenCalledWith(expect.objectContaining({ databaseType: "sqlserver", primaryKeyColumns: [] }));
    expect(plan).toEqual({ sql: "SELECT TOP 0 * INTO [orders_copy] FROM [orders];", sourceColumns: [], executeAsScript: false });
  });

  it("loads SQL Server table and column comments and runs a comment-only clone as a script", async () => {
    const columns = [
      { name: "value field", comment: "  字段 O'Brien;注释  ", data_type: "nvarchar", is_nullable: true, column_default: null, is_primary_key: false },
      { name: "id", comment: null, data_type: "int", is_nullable: false, column_default: null, is_primary_key: false },
    ];
    const sql = "SELECT TOP 0 * INTO [dbo].[copy] FROM [dbo].[source];\nEXEC sys.sp_addextendedproperty ...;";
    apiMock.getColumns.mockResolvedValue(columns);
    apiMock.getTableComment.mockResolvedValue("  表 O'Brien;注释  ");
    apiMock.listIndexes.mockResolvedValue([]);
    apiMock.buildDuplicateTableStructureSql.mockResolvedValue(sql);

    const plan = await buildDuplicateTableStructurePlan({ connectionId: "mssql-1", database: "app", catalog: "catalog", databaseType: "sqlserver", schema: "dbo", sourceName: "source", targetName: "copy" });

    expect(apiMock.getColumns).toHaveBeenCalledExactlyOnceWith("mssql-1", "app", "dbo", "source", "catalog");
    expect(apiMock.getTableComment).toHaveBeenCalledExactlyOnceWith("mssql-1", "app", "dbo", "source", "catalog");
    expect(apiMock.buildDuplicateTableStructureSql).toHaveBeenCalledWith(expect.objectContaining({ tableComment: "  表 O'Brien;注释  ", columnComments: [{ name: "value field", comment: "  字段 O'Brien;注释  " }], primaryKeyColumns: [] }));
    expect(plan).toEqual({ sql, sourceColumns: columns, executeAsScript: true });
  });

  it("reuses supplied SQL Server column and table comments for data-copy callers", async () => {
    const columns = [{ name: "id", comment: "编号", data_type: "int", is_nullable: false, column_default: null, is_primary_key: true }];
    apiMock.listIndexes.mockResolvedValue([{ name: "PK_source", columns: ["id"], is_unique: true, is_primary: true }]);
    apiMock.buildDuplicateTableStructureSql.mockResolvedValue("SELECT TOP 0 * INTO [copy] FROM [source];");
    const plan = await buildDuplicateTableStructurePlan({ connectionId: "mssql-1", database: "app", databaseType: "sqlserver", sourceName: "source", targetName: "copy", sourceColumns: columns, tableComment: "表注释" });
    expect(apiMock.getColumns).not.toHaveBeenCalled();
    expect(apiMock.getTableComment).not.toHaveBeenCalled();
    expect(apiMock.buildDuplicateTableStructureSql).toHaveBeenCalledWith(expect.objectContaining({ tableComment: "表注释", columnComments: [{ name: "id", comment: "编号" }], primaryKeyColumns: ["id"] }));
    expect(plan.sourceColumns).toBe(columns);
    expect(plan.executeAsScript).toBe(true);
  });

  it("does not create a SQL Server clone when column metadata cannot be loaded", async () => {
    apiMock.listIndexes.mockResolvedValue([]);
    apiMock.getColumns.mockResolvedValue([]);
    apiMock.getTableComment.mockResolvedValue(null);
    const error = new Error("comment metadata unavailable");
    apiMock.getColumns.mockRejectedValueOnce(error);
    await expect(buildDuplicateTableStructurePlan({ connectionId: "mssql-1", database: "app", databaseType: "sqlserver", sourceName: "source", targetName: "copy" })).rejects.toBe(error);
    expect(apiMock.buildDuplicateTableStructureSql).not.toHaveBeenCalled();
  });

  it("keeps SQL Server cloning available when optional table comment loading fails", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    apiMock.listIndexes.mockResolvedValue([]);
    apiMock.getColumns.mockResolvedValue([]);
    apiMock.getTableComment.mockRejectedValue(new Error("Table comment lookup is not available in the web backend"));
    apiMock.buildDuplicateTableStructureSql.mockResolvedValue("SELECT TOP 0 * INTO [copy] FROM [source];");

    const plan = await buildDuplicateTableStructurePlan({ connectionId: "mssql-web", database: "app", databaseType: "sqlserver", sourceName: "source", targetName: "copy" });

    expect(apiMock.buildDuplicateTableStructureSql).toHaveBeenCalledWith(expect.objectContaining({ tableComment: null, columnComments: [], primaryKeyColumns: [] }));
    expect(plan).toEqual({ sql: "SELECT TOP 0 * INTO [copy] FROM [source];", sourceColumns: [], executeAsScript: false });
    expect(warning).toHaveBeenCalledOnce();
    warning.mockRestore();
  });

  it("forwards the connection identifier quote so dual-dialect clones stay executable", async () => {
    // Cloud Spanner's PostgreSQL dialect quotes with double quotes while GoogleSQL uses backticks,
    // and only the connected agent knows which. Dropping the quote here would make the backend fall
    // back to the static per-type mapping and emit a syntax error for one of the two dialects.
    apiMock.buildDuplicateTableStructureSql.mockResolvedValue('CREATE TABLE "copy" AS SELECT * FROM "source" WHERE false;');

    await buildDuplicateTableStructurePlan({
      connectionId: "spanner-1",
      database: "projects/p/instances/i/databases/d",
      databaseType: "spanner",
      schema: "public",
      sourceName: "source",
      targetName: "copy",
      identifierQuote: '"',
    });

    expect(apiMock.buildDuplicateTableStructureSql).toHaveBeenCalledWith(expect.objectContaining({ identifierQuote: '"' }));
  });

  it("keeps Oracle cloning available when optional table comment loading fails", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const columns = [{ name: "ID", data_type: "NUMBER", is_nullable: false, column_default: null, is_primary_key: true }];
    apiMock.getTableComment.mockRejectedValue(new Error("not available"));
    apiMock.listIndexes.mockResolvedValue([]);
    apiMock.listForeignKeys.mockResolvedValue([]);
    apiMock.listTriggers.mockResolvedValue([]);
    apiMock.buildCreateTableSql.mockResolvedValue({ statements: ["CREATE TABLE ...;"], warnings: [] });

    const plan = await buildDuplicateTableStructurePlan({
      connectionId: "oracle-web",
      database: "XEPDB1",
      databaseType: "oracle",
      schema: "HR",
      sourceName: "ORDERS",
      targetName: "ORDERS_COPY",
      sourceColumns: columns as any,
    });

    expect(apiMock.buildCreateTableSql).toHaveBeenCalledWith(expect.objectContaining({ tableComment: undefined }));
    expect(plan.sql).toBe("CREATE TABLE ...;");
    expect(warning).toHaveBeenCalledOnce();
    warning.mockRestore();
  });
});

describe("damengDropSchemaExecutionSchema", () => {
  it("uses the login schema when dropping a different schema", () => {
    expect(damengDropSchemaExecutionSchema("APP", "TARGET")).toBe("APP");
  });

  it("fails closed when dropping the login schema", () => {
    expect(damengDropSchemaExecutionSchema("APP", "APP")).toBeNull();
  });

  it("fails closed when the username is missing", () => {
    expect(damengDropSchemaExecutionSchema(undefined, "TARGET")).toBeNull();
  });
});

describe("MySQL table maintenance", () => {
  it("offers the statements only to plain MySQL-family connections", () => {
    for (const connection of [{ db_type: "mysql" }, { db_type: "mysql", driver_profile: " MariaDB " }, { db_type: "mysql", driver_profile: "greatsql" }]) {
      expect(supportsMysqlTableMaintenance(connection as any), JSON.stringify(connection)).toBe(true);
    }
    for (const connection of [undefined, { db_type: "postgres" }, { db_type: "mysql", driver_profile: "tidb" }, { db_type: "mysql", driver_profile: "doris" }, { db_type: "doris" }]) {
      expect(supportsMysqlTableMaintenance(connection as any), JSON.stringify(connection)).toBe(false);
    }
  });

  it("builds one statement per operation and escapes backticks in the table name", () => {
    expect(buildMysqlTableMaintenanceSql("analyze", "orders")).toBe("ANALYZE TABLE `orders`");
    expect(buildMysqlTableMaintenanceSql("check", "orders")).toBe("CHECK TABLE `orders`");
    expect(buildMysqlTableMaintenanceSql("optimize", "orders")).toBe("OPTIMIZE TABLE `orders`");
    expect(buildMysqlTableMaintenanceSql("repair", "we`ird")).toBe("REPAIR TABLE `we``ird`");
  });

  it("adds Db2's required IMMEDIATE to generated truncate statements and leaves other engines unchanged", () => {
    expect(truncateTableStatement("db2", '"DB2INST1"."WORKFLOW_MATCH_LIST"')).toBe('TRUNCATE TABLE "DB2INST1"."WORKFLOW_MATCH_LIST" IMMEDIATE;');
    expect(truncateTableStatement("postgres", '"public"."events"')).toBe('TRUNCATE TABLE "public"."events";');
    expect(truncateTableStatement(undefined, "events")).toBe("TRUNCATE TABLE events;");
  });

  it("reports the final message, or the error text when the server answered with an error row", () => {
    const columns = ["Table", "Op", "Msg_type", "Msg_text"];
    expect(
      summarizeMysqlTableMaintenanceResult({
        columns,
        rows: [
          ["db.t", "optimize", "note", "Table does not support optimize, doing recreate + analyze instead"],
          ["db.t", "optimize", "status", "OK"],
        ],
      }),
    ).toEqual({ ok: true, message: "OK" });
    expect(summarizeMysqlTableMaintenanceResult({ columns, rows: [["db.t", "repair", "error", "The storage engine for the table doesn't support repair"]] })).toEqual({
      ok: false,
      message: "The storage engine for the table doesn't support repair",
    });
    expect(summarizeMysqlTableMaintenanceResult({ columns: [], rows: [] })).toEqual({ ok: true, message: "" });
  });
});

describe("PostgreSQL-family schema rename", () => {
  it("supports verified PostgreSQL-family database types, profiles, and inferred PG JDBC connections", () => {
    for (const connection of [
      { db_type: "postgres" },
      { db_type: "postgres", driver_profile: "postgres" },
      { db_type: "postgres", driver_profile: "custom_postgres" },
      { db_type: "postgres", driver_profile: "polardb-postgres" },
      { db_type: "postgres", driver_profile: "cloudberry" },
      { db_type: "postgres", driver_profile: "opentenbase" },
      { db_type: "postgres", driver_profile: "cockroachdb" },
      { db_type: "kingbase" },
      { db_type: "highgo" },
      { db_type: "opengauss" },
      { db_type: "gaussdb" },
      { db_type: "gaussdb", driver_profile: "gaussdb-m" },
      { db_type: "vastbase" },
      { db_type: "uxdb" },
      { db_type: "redshift" },
      { db_type: "kwdb" },
      { db_type: "gbase8c" },
      { db_type: "jdbc", connection_string: "jdbc:postgresql://localhost:5432/app" },
      { db_type: "jdbc", connection_string: "jdbc:opengauss://localhost:5432/app" },
      { db_type: "jdbc", connection_string: "jdbc:gaussdb://localhost:5432/app" },
    ] as const) {
      expect(supportsPostgresSchemaRename(connection as any), JSON.stringify(connection)).toBe(true);
    }

    for (const connection of [
      undefined,
      { db_type: "mysql" },
      { db_type: "oracle" },
      { db_type: "oceanbase-oracle" },
      { db_type: "dameng" },
      { db_type: "sqlserver" },
      { db_type: "sqlite" },
      { db_type: "duckdb" },
      { db_type: "snowflake" },
      { db_type: "yashandb" },
      { db_type: "postgres", driver_profile: "unknown-pg-fork" },
      { db_type: "jdbc", connection_string: "jdbc:oracle:thin:@localhost:1521:XE" },
      { db_type: "jdbc", connection_string: "jdbc:mysql://localhost:3306/app" },
      { db_type: "jdbc", connection_string: "jdbc:unknown://localhost/app" },
    ] as const) {
      expect(supportsPostgresSchemaRename(connection as any), JSON.stringify(connection)).toBe(false);
    }
  });

  it("protects dialect-specific system schemas while allowing user schemas", () => {
    expect(isProtectedPostgresSchemaForRename({ db_type: "postgres" }, "pg_catalog")).toBe(true);
    expect(isProtectedPostgresSchemaForRename({ db_type: "postgres" }, "information_schema")).toBe(true);
    expect(isProtectedPostgresSchemaForRename({ db_type: "postgres" }, "pg_temp_2")).toBe(true);
    expect(isProtectedPostgresSchemaForRename({ db_type: "postgres" }, "public")).toBe(false);
    expect(isProtectedPostgresSchemaForRename({ db_type: "postgres" }, "analytics")).toBe(false);
    expect(isProtectedPostgresSchemaForRename({ db_type: "kingbase" }, "sys_catalog")).toBe(true);
    expect(isProtectedPostgresSchemaForRename({ db_type: "kingbase" }, "sys_temp_1")).toBe(true);
    expect(isProtectedPostgresSchemaForRename({ db_type: "kingbase" }, "sales")).toBe(false);
    expect(isProtectedPostgresSchemaForRename({ db_type: "opengauss" }, "dbe_perf")).toBe(true);
    expect(isProtectedPostgresSchemaForRename({ db_type: "gaussdb" }, "cstore")).toBe(true);
    expect(isProtectedPostgresSchemaForRename({ db_type: "vastbase" }, "blockchain")).toBe(true);
    expect(isProtectedPostgresSchemaForRename({ db_type: "gbase8c" }, "dbe_sql_util")).toBe(true);
    expect(isProtectedPostgresSchemaForRename({ db_type: "redshift" }, "pg_internal")).toBe(true);
    expect(isProtectedPostgresSchemaForRename({ db_type: "redshift" }, "catalog_history")).toBe(true);
    expect(isProtectedPostgresSchemaForRename({ db_type: "uxdb" }, "pg_catalog")).toBe(true);
    expect(isProtectedPostgresSchemaForRename({ db_type: "postgres", driver_profile: "cockroachdb" }, "crdb_internal")).toBe(true);
    expect(isProtectedPostgresSchemaForRename({ db_type: "postgres", driver_profile: "cockroachdb" }, "pg_extension")).toBe(true);
    expect(isProtectedPostgresSchemaForRename({ db_type: "postgres", driver_profile: "cockroachdb" }, "public")).toBe(true);
    expect(isProtectedPostgresSchemaForRename({ db_type: "postgres", driver_profile: "cockroachdb" }, "app")).toBe(false);
    expect(isProtectedPostgresSchemaForRename({ db_type: "kwdb" }, "public")).toBe(true);
    expect(isProtectedPostgresSchemaForRename({ db_type: "kwdb" }, "crdb_internal")).toBe(true);
    expect(isProtectedPostgresSchemaForRename({ db_type: "kwdb" }, "app")).toBe(false);
  });

  it("validates schema names and quotes double-quote or backtick compatibility dialects", () => {
    expect(isValidPostgresSchemaRenameName("")).toBe(false);
    expect(isValidPostgresSchemaRenameName("pg_reserved")).toBe(false);
    expect(isValidPostgresSchemaRenameName("bad\0name")).toBe(false);
    expect(isValidPostgresSchemaRenameName("a".repeat(64))).toBe(false);
    expect(isValidPostgresSchemaRenameName("中".repeat(22))).toBe(false);
    expect(isValidPostgresSchemaRenameName("a".repeat(63))).toBe(true);
    expect(isValidPostgresSchemaRenameName("中".repeat(21))).toBe(true);

    expect(buildRenamePostgresSchemaSql('old"schema', 'new"schema')).toBe('ALTER SCHEMA "old""schema" RENAME TO "new""schema";');
    expect(buildRenamePostgresSchemaSql("old_schema", "new_schema", '"')).toBe('ALTER SCHEMA "old_schema" RENAME TO "new_schema";');
    expect(buildRenamePostgresSchemaSql("old`schema", "new`schema", "`")).toBe("ALTER SCHEMA `old``schema` RENAME TO `new``schema`;");
  });
});
