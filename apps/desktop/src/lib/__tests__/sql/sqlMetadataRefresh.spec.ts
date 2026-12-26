import { describe, expect, it } from "vitest";
import { createIndexTable, sqlMetadataRefreshTarget, sqlOnCommitDropTableNames, sqlTableDdlInvalidationNames, sqlTransactionEndKind } from "@/lib/sql/sqlMetadataRefresh";

describe("sqlMetadataRefreshTarget", () => {
  it.each([
    ["CREATE DEFINER=`app user`@`localhost` PROCEDURE app.p() SELECT 1;", "app"],
    ["CREATE DEFINER='app user' @ 'localhost' FUNCTION app.f() RETURNS INT RETURN 1;", "app"],
    ["CREATE DEFINER=CURRENT_USER() PROCEDURE app.p() SELECT 1;", "app"],
    ["CREATE OR ALTER PROC sales.p AS SELECT 1;", "sales"],
    ['CREATE OR REPLACE EDITIONABLE FUNCTION "OWNER"."F" RETURN NUMBER AS BEGIN RETURN 1; END;', "OWNER"],
    ["RECREATE PROCEDURE P AS BEGIN END;", "public"],
    ["CREATE OR ALTER PROCEDURE P AS BEGIN END;", "public"],
  ])("refreshes the routine namespace after saving %s", (sql, schema) => {
    expect(sqlMetadataRefreshTarget(sql, "public")).toEqual({ scope: "database", schema });
  });

  it.each(["CREATE TEMP TABLE session_rows (id int)", "CREATE GLOBAL TEMPORARY TABLE session_rows (id int)", "DROP TABLE #temp_list", "DROP TABLE IF EXISTS ##global_temp", "ALTER TABLE [#temp_list] ADD note nvarchar(50)"])(
    "does not refresh persistent metadata for temporary table DDL: %s",
    (sql) => {
      expect(sqlMetadataRefreshTarget(sql, "dbo")).toEqual({ scope: "none" });
    },
  );

  it("still refreshes the active schema for persistent table DDL", () => {
    expect(sqlMetadataRefreshTarget("DROP TABLE orders", "dbo")).toEqual({ scope: "database", schema: "dbo" });
  });

  it("does not treat MySQL hash comments as metadata changes", () => {
    expect(sqlMetadataRefreshTarget("SELECT 1; # DROP TABLE orders", "app")).toEqual({ scope: "none" });
  });

  it("refreshes persistent DDL while ignoring temporary statements in the same batch", () => {
    expect(sqlMetadataRefreshTarget("CREATE TABLE #stage (id int); ALTER TABLE sales.orders ADD note varchar(50)", "dbo")).toEqual({ scope: "database", schema: "sales" });
  });

  it("extracts schema from CREATE INDEX variants", () => {
    expect(sqlMetadataRefreshTarget("CREATE NONCLUSTERED INDEX ix_orders ON [sales].[orders] ([created_at])", "dbo")).toEqual({ scope: "database", schema: "sales" });
    expect(sqlMetadataRefreshTarget("CREATE FULLTEXT INDEX `ft_body` ON `blog`.`posts` (`body`)", "default")).toEqual({ scope: "database", schema: "blog" });
  });
});

describe("sqlTableDdlInvalidationNames", () => {
  it("extracts temporary table names for completion cache invalidation", () => {
    expect(sqlTableDdlInvalidationNames("CREATE TEMPORARY TABLE tmp_live (id int);")).toEqual(["tmp_live"]);
    expect(sqlTableDdlInvalidationNames("DROP TABLE #stage; ALTER TABLE ##global_stage ADD note int;")).toEqual(["#stage", "##global_stage"]);
    expect(sqlTableDdlInvalidationNames("CREATE TEMP TABLE tmp_pg (id int); DROP TABLE tmp_pg;")).toEqual(["tmp_pg"]);
  });

  it("keeps dots inside quoted table names when invalidating completion caches", () => {
    expect(sqlTableDdlInvalidationNames('DROP TABLE "tmp.stage";')).toEqual(["tmp.stage"]);
    expect(sqlTableDdlInvalidationNames("DROP TABLE `tmp.stage`;")).toEqual(["tmp.stage"]);
    expect(sqlTableDdlInvalidationNames("DROP TABLE [tmp.stage];")).toEqual(["tmp.stage"]);
    expect(sqlTableDdlInvalidationNames('DROP TABLE "sales"."tmp.stage";')).toEqual(["tmp.stage"]);
  });

  it("does not treat an incomplete schema qualifier as a table name", () => {
    expect(sqlTableDdlInvalidationNames("DROP TABLE schema.")).toEqual([]);
    expect(sqlTableDdlInvalidationNames('DROP TABLE "schema".')).toEqual([]);
    expect(sqlTableDdlInvalidationNames('DROP TABLE "schema."')).toEqual(["schema."]);
  });

  it("extracts PostgreSQL ON COMMIT DROP temp tables and transaction endings", () => {
    expect(sqlOnCommitDropTableNames("CREATE TEMP TABLE events (id int) ON COMMIT DROP;")).toEqual(["events"]);
    expect(sqlOnCommitDropTableNames("CREATE TEMPORARY TABLE keep_rows (id int) ON COMMIT DELETE ROWS;")).toEqual([]);
    expect(sqlOnCommitDropTableNames('CREATE TEMP TABLE "tmp.stage" (id int) ON COMMIT DROP;')).toEqual(["tmp.stage"]);
    expect(sqlTransactionEndKind("BEGIN; CREATE TEMP TABLE events (id int) ON COMMIT DROP;")).toBeUndefined();
    expect(sqlTransactionEndKind("COMMIT;")).toBe("commit");
    expect(sqlTransactionEndKind("ROLLBACK;")).toBe("rollback");
    expect(sqlTransactionEndKind("ROLLBACK TO SAVEPOINT s1;")).toBeUndefined();
  });
});

describe("createIndexTable", () => {
  it("parses PostgreSQL CONCURRENTLY, ONLY, and USING clauses", () => {
    expect(createIndexTable('CREATE UNIQUE INDEX CONCURRENTLY idx_u ON ONLY "Sales"."Users" USING btree (created_at)', "postgres")).toEqual([
      { name: "Sales", quoted: true },
      { name: "Users", quoted: true },
    ]);
  });

  it("parses SQLite schema-qualified index names", () => {
    expect(createIndexTable('CREATE INDEX IF NOT EXISTS "main".idx_t ON events (created_at)', "sqlite")).toEqual([
      { name: "main", quoted: true },
      { name: "events", quoted: false },
    ]);
  });

  it("parses 3-part catalog/database/table index targets and ignores non-index SQL", () => {
    expect(createIndexTable("CREATE INDEX idx_c ON cat1.db1.events (id)", "mysql")).toEqual([
      { name: "cat1", quoted: false },
      { name: "db1", quoted: false },
      { name: "events", quoted: false },
    ]);
    expect(createIndexTable("SELECT * FROM events", "postgres")).toBeUndefined();
  });
});
