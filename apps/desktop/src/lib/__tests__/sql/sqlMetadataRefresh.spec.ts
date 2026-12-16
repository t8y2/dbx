import { describe, expect, it } from "vitest";
import { createIndexTable, sqlMetadataRefreshTarget } from "@/lib/sql/sqlMetadataRefresh";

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
