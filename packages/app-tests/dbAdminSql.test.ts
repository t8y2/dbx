import { strict as assert } from "node:assert";
import { test } from "vitest";

import {
  buildGetSchemaCommentSql,
  buildRenamePostgresSchemaSql,
  buildSetSchemaCommentSql,
  isProtectedPostgresSchemaForRename,
  isValidPostgresSchemaRenameName,
  supportsDropDatabaseCloseConnections,
  supportsPostgresSchemaRename,
  supportsSchemaComment,
} from "../../apps/desktop/src/lib/database/dbAdminSql.ts";

test("postgres schema comment SQL quotes identifiers and literals", () => {
  assert.equal(supportsSchemaComment("postgres"), true);
  assert.equal(supportsSchemaComment("mysql"), false);
  assert.equal(buildSetSchemaCommentSql({ databaseType: "postgres", name: 'tenant"one', comment: "Owner's area" }), `COMMENT ON SCHEMA "tenant""one" IS 'Owner''s area';`);
});

test("postgres schema comment SQL clears blank comments", () => {
  assert.equal(buildSetSchemaCommentSql({ databaseType: "postgres", name: "analytics", comment: "  " }), `COMMENT ON SCHEMA "analytics" IS NULL;`);
});

test("postgres schema comment lookup uses pg_namespace description join", () => {
  const sql = buildGetSchemaCommentSql({ databaseType: "postgres", name: "tenant's schema" });

  assert.match(sql, /FROM pg_catalog\.pg_namespace n/);
  assert.match(sql, /pg_catalog\.pg_description d/);
  assert.match(sql, /d\.classoid = 'pg_namespace'::regclass/);
  assert.match(sql, /WHERE n\.nspname = 'tenant''s schema';/);
});

test("drop-database session eviction is offered for SQL Server only", () => {
  // SQL Server answers DROP DATABASE with Msg 3702 while any other session is connected, so the
  // danger dialog offers the eviction switch there and nowhere else.
  assert.equal(supportsDropDatabaseCloseConnections("sqlserver"), true);
  for (const databaseType of ["mysql", "postgres", "gaussdb", "oracle", "mongodb"] as const) {
    assert.equal(supportsDropDatabaseCloseConnections(databaseType), false, databaseType);
  }
  assert.equal(supportsDropDatabaseCloseConnections(undefined), false);
});

test("PG-family schema rename gates dialects, protects system schemas, and honors identifier quotes", () => {
  for (const connection of [
    { db_type: "postgres" as const },
    { db_type: "postgres" as const, driver_profile: "cloudberry" },
    { db_type: "postgres" as const, driver_profile: "cockroachdb" },
    { db_type: "kingbase" as const },
    { db_type: "highgo" as const },
    { db_type: "opengauss" as const },
    { db_type: "gaussdb" as const },
    { db_type: "vastbase" as const },
    { db_type: "uxdb" as const },
    { db_type: "redshift" as const },
    { db_type: "kwdb" as const },
    { db_type: "gbase8c" as const },
  ]) {
    assert.equal(supportsPostgresSchemaRename(connection), true, JSON.stringify(connection));
  }
  for (const connection of [{ db_type: "mysql" as const }, { db_type: "oracle" as const }, { db_type: "dameng" as const }, { db_type: "sqlserver" as const }]) {
    assert.equal(supportsPostgresSchemaRename(connection), false, JSON.stringify(connection));
  }
  assert.equal(isProtectedPostgresSchemaForRename({ db_type: "kingbase" }, "sys_catalog"), true);
  assert.equal(isProtectedPostgresSchemaForRename({ db_type: "opengauss" }, "dbe_perf"), true);
  assert.equal(isProtectedPostgresSchemaForRename({ db_type: "redshift" }, "pg_internal"), true);
  assert.equal(isProtectedPostgresSchemaForRename({ db_type: "postgres", driver_profile: "cockroachdb" }, "public"), true);
  assert.equal(isProtectedPostgresSchemaForRename({ db_type: "postgres" }, "public"), false);
  assert.equal(isValidPostgresSchemaRenameName("pg_bad"), false);
  assert.equal(isValidPostgresSchemaRenameName("app_v2"), true);
  assert.equal(buildRenamePostgresSchemaSql("old_s", "new_s"), 'ALTER SCHEMA "old_s" RENAME TO "new_s";');
  assert.equal(buildRenamePostgresSchemaSql("old_s", "new_s", "`"), "ALTER SCHEMA `old_s` RENAME TO `new_s`;");
});
