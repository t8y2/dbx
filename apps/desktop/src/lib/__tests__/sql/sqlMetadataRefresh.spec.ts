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

  it("targets the MySQL database for database-qualified and unqualified DDL", () => {
    expect(sqlMetadataRefreshTarget("ALTER TABLE db2.users ADD COLUMN email varchar(255)", { databaseType: "mysql", database: "app" })).toEqual({ scope: "database", database: "db2" });
    expect(sqlMetadataRefreshTarget("ALTER TABLE `db2`.`users` DROP COLUMN email", { databaseType: "mysql", database: "app" })).toEqual({ scope: "database", database: "db2" });
    expect(sqlMetadataRefreshTarget("ALTER TABLE users ADD COLUMN email varchar(255)", { databaseType: "mysql", database: "app", schema: "app" })).toEqual({ scope: "database", database: "app" });
    expect(sqlMetadataRefreshTarget("CREATE INDEX idx_email ON db2.users (email)", { databaseType: "mysql", database: "app" })).toEqual({ scope: "database", database: "db2" });
  });

  it("follows USE statements for later unqualified MySQL DDL", () => {
    expect(sqlMetadataRefreshTarget("USE db2; ALTER TABLE users ADD COLUMN email varchar(255)", { databaseType: "mysql", database: "app" })).toEqual({ scope: "database", database: "db2" });
    expect(sqlMetadataRefreshTarget("USE `db-2`; CREATE TABLE users (id int)", { databaseType: "mysql", database: "app" })).toEqual({ scope: "database", database: "db-2" });
  });

  it("handles quoted MySQL identifiers with escapes, semicolons, and hash characters", () => {
    expect(sqlMetadataRefreshTarget("ALTER TABLE `db-2`.`users` ADD COLUMN email varchar(255)", { databaseType: "mysql", database: "app" })).toEqual({ scope: "database", database: "db-2" });
    expect(sqlMetadataRefreshTarget("ALTER TABLE `a``b`.`users` ADD COLUMN email varchar(255)", { databaseType: "mysql", database: "app" })).toEqual({ scope: "database", database: "a`b" });
    expect(sqlMetadataRefreshTarget("ALTER TABLE `a#b`.`users` ADD COLUMN email varchar(255)", { databaseType: "mysql", database: "app" })).toEqual({ scope: "database", database: "a#b" });
    expect(sqlMetadataRefreshTarget("ALTER TABLE `a;b`.`users` ADD COLUMN email varchar(255)", { databaseType: "mysql", database: "app" })).toEqual({ scope: "database", database: "a;b" });
    expect(sqlMetadataRefreshTarget("USE `a``b`; ALTER TABLE users ADD COLUMN email varchar(255)", { databaseType: "mysql", database: "app" })).toEqual({ scope: "database", database: "a`b" });
  });

  it("handles MySQL backslash-escaped strings and ignores RENAME TO text in comments", () => {
    expect(sqlMetadataRefreshTarget("ALTER TABLE db1.users COMMENT = 'it\\'s ready'; ALTER TABLE db2.orders ADD COLUMN total INT", { databaseType: "mysql", database: "db1" })).toEqual({ scope: "connection" });
    expect(sqlMetadataRefreshTarget("ALTER TABLE db1.users COMMENT = 'rename to db2.users'", { databaseType: "mysql", database: "db1" })).toEqual({ scope: "database", database: "db1" });
  });

  it("keeps cross-database RENAME targets when quoted identifiers contain apostrophes", () => {
    expect(sqlMetadataRefreshTarget("ALTER TABLE db1.`customer's_orders` RENAME TO db2.orders", { databaseType: "mysql", database: "db1" })).toEqual({ scope: "connection" });
    expect(sqlMetadataRefreshTarget(`ALTER TABLE db1."a'b" RENAME TO db2.orders`, { databaseType: "mysql", database: "db1" })).toEqual({ scope: "connection" });
  });

  it("collects every database touched by a single multi-object MySQL DDL statement", () => {
    expect(sqlMetadataRefreshTarget("ALTER TABLE db1.users RENAME TO db2.users", { databaseType: "mysql", database: "db1" })).toEqual({ scope: "connection" });
    expect(sqlMetadataRefreshTarget("RENAME TABLE db1.users TO db2.users, db3.orders TO db4.orders", { databaseType: "mysql", database: "db1" })).toEqual({ scope: "connection" });
    expect(sqlMetadataRefreshTarget("DROP TABLE IF EXISTS db1.users, db2.orders", { databaseType: "mysql", database: "db1" })).toEqual({ scope: "connection" });
    expect(sqlMetadataRefreshTarget("DROP TABLE db1.users, archive_users", { databaseType: "mysql", database: "db1" })).toEqual({ scope: "database", database: "db1" });
    expect(sqlMetadataRefreshTarget("DROP TABLE db1.users, archive_users", { databaseType: "mysql", database: "db2" })).toEqual({ scope: "connection" });
    expect(sqlMetadataRefreshTarget("ALTER TABLE users RENAME COLUMN old_name TO new_name", { databaseType: "mysql", database: "app" })).toEqual({ scope: "database", database: "app" });
  });

  it("falls back to connection refresh when one batch targets several databases", () => {
    expect(sqlMetadataRefreshTarget("ALTER TABLE db2.users ADD COLUMN email varchar(255); ALTER TABLE db3.orders ADD COLUMN total int", { databaseType: "mysql", database: "app" })).toEqual({ scope: "connection" });
  });

  it("treats MySQL CREATE SCHEMA as database-level DDL", () => {
    expect(sqlMetadataRefreshTarget("CREATE SCHEMA `app-db`", { databaseType: "mysql", database: "app" })).toEqual({ scope: "connection" });
  });

  it("keeps schema and database.schema semantics for qualified dialects", () => {
    expect(sqlMetadataRefreshTarget("ALTER TABLE public.users ADD COLUMN email text", { databaseType: "postgres", database: "app", schema: "public" })).toEqual({ scope: "database", database: "app", schema: "public" });
    expect(sqlMetadataRefreshTarget("ALTER TABLE audit.events ADD COLUMN id int", { databaseType: "postgres", database: "app", schema: "public" })).toEqual({ scope: "database", database: "app", schema: "audit" });
    expect(sqlMetadataRefreshTarget("ALTER TABLE db2.dbo.users ADD COLUMN email nvarchar(50)", { databaseType: "sqlserver", database: "app", schema: "dbo" })).toEqual({ scope: "database", database: "db2", schema: "dbo" });
    expect(sqlMetadataRefreshTarget("ALTER TABLE sales.orders ADD COLUMN note varchar(50)", { databaseType: "sqlserver", database: "app", schema: "dbo" })).toEqual({ scope: "database", database: "app", schema: "sales" });
  });

  it("refreshes the whole database for several schemas in one database", () => {
    expect(sqlMetadataRefreshTarget("CREATE TABLE public.users (id int); CREATE TABLE audit.events (id int)", { databaseType: "postgres", database: "app", schema: "public" })).toEqual({ scope: "database", database: "app" });
  });

  it("does not refresh metadata for MySQL temporary table DDL", () => {
    expect(sqlMetadataRefreshTarget("CREATE TEMPORARY TABLE scratch (id int)", { databaseType: "mysql", database: "app" })).toEqual({ scope: "none" });
  });

  it("tracks USE for later statements on database.schema dialects", () => {
    const context = { databaseType: "sqlserver" as const, database: "app", schema: "dbo" };
    expect(sqlMetadataRefreshTarget("USE inventory; ALTER TABLE dbo.products ADD qty int;", context)).toEqual({ scope: "database", database: "inventory", schema: "dbo" });
    expect(sqlMetadataRefreshTarget("USE [inventory]; ALTER TABLE [dbo].[products] ADD qty int;", context)).toEqual({ scope: "database", database: "inventory", schema: "dbo" });
    expect(sqlMetadataRefreshTarget("USE inventory; ALTER TABLE products ADD qty int;", context)).toEqual({ scope: "database", database: "inventory" });
    expect(sqlMetadataRefreshTarget("USE inventory; ALTER TABLE other.dbo.products ADD qty int;", context)).toEqual({ scope: "database", database: "other", schema: "dbo" });
    expect(sqlMetadataRefreshTarget("USE inventory;", context)).toEqual({ scope: "none" });
    expect(sqlMetadataRefreshTarget("USE inventory; ALTER TABLE dbo.products ADD qty int; ALTER TABLE sales.orders ADD total int;", context)).toEqual({ scope: "database", database: "inventory" });
  });

  it("tracks semicolon-less USE batches on SQL Server", () => {
    const context = { databaseType: "sqlserver" as const, database: "app", schema: "dbo" };
    expect(sqlMetadataRefreshTarget("USE inventory\nALTER TABLE dbo.products ADD qty int", context)).toEqual({ scope: "database", database: "inventory", schema: "dbo" });
    expect(sqlMetadataRefreshTarget("USE inventory\nSET NOCOUNT ON\nALTER TABLE dbo.products ADD qty int", context)).toEqual({ scope: "database", database: "inventory", schema: "dbo" });
    expect(sqlMetadataRefreshTarget("USE inventory\nSELECT 1\nALTER TABLE dbo.products ADD qty int", context)).toEqual({ scope: "database", database: "inventory", schema: "dbo" });
    expect(sqlMetadataRefreshTarget("USE inventory ALTER TABLE dbo.products ADD qty int", context)).toEqual({ scope: "database", database: "inventory", schema: "dbo" });
    expect(sqlMetadataRefreshTarget("USE inventory\nALTER TABLE products ADD qty int", context)).toEqual({ scope: "database", database: "inventory" });
    expect(sqlMetadataRefreshTarget("USE inventory\nCREATE TABLE dbo.t (id int)", context)).toEqual({ scope: "database", database: "inventory", schema: "dbo" });
    expect(sqlMetadataRefreshTarget("USE inventory; CREATE TABLE dbo.t (id int); ALTER TABLE sales.orders ADD total int;", context)).toEqual({ scope: "database", database: "inventory" });
  });

  it("supports USE DATABASE for database-qualified dialects", () => {
    expect(sqlMetadataRefreshTarget("USE DATABASE analytics; CREATE TABLE analytics.public.events (id int)", { databaseType: "snowflake", database: "app", schema: "public" })).toEqual({
      scope: "database",
      database: "analytics",
      schema: "public",
    });
  });

  it.each([
    ["SELECT 'DROP DATABASE legacy'", "postgres"],
    ["SELECT 'CREATE DATABASE legacy'", "mysql"],
    ["SELECT 'ALTER TABLE users ADD COLUMN email varchar(255)'", "mysql"],
    ["SELECT 'USE db2; ALTER TABLE users ADD COLUMN email varchar(255)'", "mysql"],
    ["SELECT $$DROP DATABASE legacy$$", "postgres"],
    ["SELECT 1 /* DROP DATABASE legacy */", "postgres"],
    ["SELECT 'DROP DATABASE legacy' AS note", "sqlserver"],
    ["EXEC('DROP DATABASE legacy')", "sqlserver"],
  ])("ignores DDL text in strings and comments: %s (%s)", (sql, databaseType) => {
    expect(sqlMetadataRefreshTarget(sql, { databaseType: databaseType as never, database: "app", schema: "public" })).toEqual({ scope: "none" });
  });

  it("keeps object-scoped refreshes when a DDL statement has DDL text in a string", () => {
    expect(sqlMetadataRefreshTarget("ALTER TABLE users ADD COLUMN note varchar(50) DEFAULT 'DROP DATABASE legacy'", { databaseType: "mysql", database: "app" })).toEqual({
      scope: "database",
      database: "app",
    });
    expect(sqlMetadataRefreshTarget("CREATE TABLE dbo.t (note nvarchar(50) DEFAULT 'DROP DATABASE legacy')", { databaseType: "sqlserver", database: "app", schema: "dbo" })).toEqual({
      scope: "database",
      database: "app",
      schema: "dbo",
    });
  });

  it("tracks USE across semicolon-less batches and multiple statements", () => {
    const context = { databaseType: "sqlserver" as const, database: "app", schema: "dbo" };
    expect(sqlMetadataRefreshTarget("SELECT 1\nUSE inventory\nALTER TABLE dbo.products ADD qty int;", context)).toEqual({ scope: "database", database: "inventory", schema: "dbo" });
    expect(sqlMetadataRefreshTarget("USE inventory\nUSE sales\nALTER TABLE dbo.products ADD qty int;", context)).toEqual({ scope: "database", database: "sales", schema: "dbo" });
    expect(sqlMetadataRefreshTarget("USE inventory\nALTER TABLE dbo.products ADD qty int\nALTER TABLE sales.orders ADD total int", context)).toEqual({ scope: "database", database: "inventory" });
    expect(sqlMetadataRefreshTarget("USE inventory; ALTER TABLE products ADD qty int; ALTER TABLE sales.orders ADD total int;", context)).toEqual({ scope: "database", database: "inventory" });
  });

  it("does not treat USE words in ordinary statements as database switches", () => {
    const context = { databaseType: "sqlserver" as const, database: "app", schema: "dbo" };
    expect(sqlMetadataRefreshTarget("SELECT use FROM t; ALTER TABLE dbo.products ADD qty int;", context)).toEqual({ scope: "database", database: "app", schema: "dbo" });
    expect(sqlMetadataRefreshTarget("SELECT 1\nuse inventory\nFROM t", context)).toEqual({ scope: "none" });
  });

  it("ignores PostgreSQL escape strings and nested block comments containing DDL text", () => {
    const context = { databaseType: "postgres" as const, database: "app", schema: "public" };
    expect(sqlMetadataRefreshTarget("SELECT E'it\\'s DROP DATABASE legacy'", context)).toEqual({ scope: "none" });
    expect(sqlMetadataRefreshTarget("SELECT 1 /* outer /* inner */ DROP DATABASE legacy */", context)).toEqual({ scope: "none" });
  });

  it("treats MySQL RENAME AS/TO to another database as a connection-wide refresh", () => {
    expect(sqlMetadataRefreshTarget("ALTER TABLE app.users RENAME AS db2.users", { databaseType: "mysql", database: "app" })).toEqual({ scope: "connection" });
    expect(sqlMetadataRefreshTarget("ALTER TABLE app.users RENAME TO db2.users", { databaseType: "mysql", database: "app" })).toEqual({ scope: "connection" });
    expect(sqlMetadataRefreshTarget("ALTER TABLE app.users RENAME COLUMN old_name TO new_name", { databaseType: "mysql", database: "app" })).toEqual({ scope: "database", database: "app" });
  });

  it("uses the ON table as the target of DROP INDEX on MySQL", () => {
    expect(sqlMetadataRefreshTarget("DROP INDEX idx ON db2.users", { databaseType: "mysql", database: "app" })).toEqual({ scope: "database", database: "db2" });
    expect(sqlMetadataRefreshTarget('ALTER TABLE app.users COMMENT = "rename to db3.foo"', { databaseType: "mysql", database: "app" })).toEqual({ scope: "database", database: "app" });
  });

  it("recognizes USE after leading block comments and accepts dialect-valid database names", () => {
    const sqlserver = { databaseType: "sqlserver" as const, database: "app", schema: "dbo" };
    expect(sqlMetadataRefreshTarget("SELECT 1\n/* switch */ USE inventory\nALTER TABLE dbo.products ADD qty int", sqlserver)).toEqual({ scope: "database", database: "inventory", schema: "dbo" });
    expect(sqlMetadataRefreshTarget("USE warehouse;\nALTER TABLE products ADD qty int;", { databaseType: "mysql", database: "app" })).toEqual({ scope: "database", database: "warehouse" });
    expect(sqlMetadataRefreshTarget("USE catalog; ALTER TABLE products ADD qty int", { databaseType: "mysql", database: "app" })).toEqual({ scope: "database", database: "catalog" });
    expect(sqlMetadataRefreshTarget("USE WAREHOUSE wh; ALTER TABLE analytics.public.events ADD id int", { databaseType: "snowflake", database: "app", schema: "public" })).toEqual({
      scope: "database",
      database: "analytics",
      schema: "public",
    });
  });

  it("records the database active at each schema DDL statement", () => {
    const context = { databaseType: "sqlserver" as const, database: "app", schema: "dbo" };
    expect(sqlMetadataRefreshTarget("USE inventory;\nDROP SCHEMA sales;\nUSE app;", context)).toEqual({ scope: "database", database: "inventory" });
    expect(sqlMetadataRefreshTarget("DROP SCHEMA sales;\nUSE inventory;\nALTER TABLE dbo.products ADD qty int;", context)).toEqual({ scope: "connection" });
    expect(sqlMetadataRefreshTarget("USE inventory;\nDROP SCHEMA sales;\nALTER TABLE dbo.products ADD qty int;", context)).toEqual({ scope: "database", database: "inventory" });
  });

  it("filters temporary targets individually in SQL Server DROP TABLE lists", () => {
    const context = { databaseType: "sqlserver" as const, database: "app", schema: "dbo" };
    expect(sqlMetadataRefreshTarget("DROP TABLE #scratch, sales.orders;", context)).toEqual({ scope: "database", database: "app", schema: "sales" });
    expect(sqlMetadataRefreshTarget("DROP TABLE [#scratch], sales.orders;", context)).toEqual({ scope: "database", database: "app", schema: "sales" });
    expect(sqlMetadataRefreshTarget("DROP TABLE sales.orders, #scratch;", context)).toEqual({ scope: "database", database: "app", schema: "sales" });
    expect(sqlMetadataRefreshTarget("DROP TABLE #scratch, #scratch2;", context)).toEqual({ scope: "none" });
  });

  it("does not treat MySQL hash comments as SQL Server temporary targets", () => {
    expect(sqlMetadataRefreshTarget("ALTER TABLE #note\n db2.users ADD qty int;", { databaseType: "mysql", database: "app" })).toEqual({ scope: "database", database: "db2" });
    expect(sqlMetadataRefreshTarget("ALTER TABLE # note\n db2.users ADD qty int;", { databaseType: "mysql", database: "app" })).toEqual({ scope: "database", database: "db2" });
  });

  it("skips ALTER TABLE subclauses when scanning for additional DDL statements", () => {
    expect(sqlMetadataRefreshTarget("ALTER TABLE db2.users DROP INDEX ix", { databaseType: "mysql", database: "app" })).toEqual({ scope: "database", database: "db2" });
    expect(sqlMetadataRefreshTarget("ALTER TABLE db2.users RENAME INDEX ix TO ix2", { databaseType: "mysql", database: "app" })).toEqual({ scope: "database", database: "db2" });
    expect(sqlMetadataRefreshTarget("ALTER TABLE app.t ADD col INT, DROP INDEX ix, RENAME AS db3.t;", { databaseType: "mysql", database: "app" })).toEqual({ scope: "connection" });
  });

  it("follows MySQL dash-comment arithmetic and PostgreSQL ALTER TABLE ONLY", () => {
    expect(sqlMetadataRefreshTarget("SELECT 1--2; ALTER TABLE db2.users ADD x int;", { databaseType: "mysql", database: "app" })).toEqual({ scope: "database", database: "db2" });
    expect(sqlMetadataRefreshTarget("ALTER TABLE ONLY sales.orders ADD qty int;", { databaseType: "postgres", database: "app", schema: "dbo" })).toEqual({
      scope: "database",
      database: "app",
      schema: "sales",
    });
  });

  it("recognizes semicolon-less SQL Server USE batches and DBCC", () => {
    const context = { databaseType: "sqlserver" as const, database: "app", schema: "dbo" };
    expect(sqlMetadataRefreshTarget("SELECT 1 USE inventory ALTER TABLE dbo.products ADD qty int", context)).toEqual({ scope: "database", database: "inventory", schema: "dbo" });
    expect(sqlMetadataRefreshTarget("USE inventory USE sales ALTER TABLE dbo.products ADD qty int", context)).toEqual({ scope: "database", database: "sales", schema: "dbo" });
    expect(sqlMetadataRefreshTarget("USE inventory\nDBCC CHECKIDENT ('dbo.products', NORESEED)\nALTER TABLE dbo.products ADD qty int", context)).toEqual({
      scope: "database",
      database: "inventory",
      schema: "dbo",
    });
  });

  it("accepts non-reserved MySQL database names in USE", () => {
    for (const name of ["merge", "offset", "full", "warehouse", "catalog"]) {
      expect(sqlMetadataRefreshTarget(`USE ${name};\nALTER TABLE t ADD x int;`, { databaseType: "mysql", database: "app" }), name).toEqual({ scope: "database", database: name });
    }
  });

  it("keeps standalone SQL Server index DDL after ALTER TABLE", () => {
    const context = { databaseType: "sqlserver" as const, database: "app", schema: "dbo" };
    expect(sqlMetadataRefreshTarget("ALTER TABLE #stage ADD qty int\nALTER INDEX ix ON sales.orders DISABLE", context)).toEqual({ scope: "database", database: "app", schema: "sales" });
    expect(sqlMetadataRefreshTarget("ALTER TABLE dbo.t ADD qty int\nALTER INDEX ix ON sales.orders REBUILD", context)).toEqual({ scope: "database", database: "app" });
    expect(sqlMetadataRefreshTarget("ALTER TABLE #stage ADD qty int CREATE INDEX ix ON sales.orders(id)", context)).toEqual({ scope: "database", database: "app", schema: "sales" });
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
