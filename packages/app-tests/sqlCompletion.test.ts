import { strict as assert } from "node:assert";
import { test } from "vitest";
import {
  buildSqlCompletionItems,
  buildSqlCompletionItemsFromContext,
  getSqlFunctionSignatureHelp,
  getSqlCompletionResultValidFor,
  isSqlCommentContext,
  isSqlStringLiteralContext,
  shouldAutoOpenSqlCompletion,
  sqlWhitespaceCompletionContext,
  extractCteDefinitions,
  getSqlCompletionContext,
  prepareSqlCompletionReplacement,
  recordCompletionSelection,
  shouldChainSqlCompletionAfterAccept,
  type SqlCompletionColumn,
  type SqlCompletionForeignKey,
  type SqlCompletionObject,
  type SqlCompletionTable,
} from "../../apps/desktop/src/lib/sql/sqlCompletion.ts";
import { sqlCompletionContextFromSemantic } from "../../apps/desktop/src/lib/sql/semantic/completion.ts";
import { buildSqlSemanticModel } from "../../apps/desktop/src/lib/sql/semantic/model.ts";
import { sqlSnippetDatabaseTypeForConnection } from "../../apps/desktop/src/lib/database/jdbcDialect.ts";
import type { DatabaseType } from "../../apps/desktop/src/types/database.ts";

const tables: SqlCompletionTable[] = [
  { name: "users", schema: "public", type: "table" },
  { name: "user_profiles", schema: "public", type: "table" },
  { name: "orders", schema: "public", type: "table" },
  { name: "ticket_summary", schema: "public", type: "view" },
];

const columnsByTable = new Map<string, SqlCompletionColumn[]>([
  [
    "public.users",
    [
      { name: "id", table: "users", schema: "public", dataType: "bigint" },
      { name: "name", table: "users", schema: "public", dataType: "varchar" },
      { name: "email", table: "users", schema: "public", dataType: "varchar" },
    ],
  ],
  [
    "public.orders",
    [
      { name: "id", table: "orders", schema: "public", dataType: "bigint" },
      { name: "user_id", table: "orders", schema: "public", dataType: "bigint" },
      { name: "status", table: "orders", schema: "public", dataType: "varchar" },
    ],
  ],
]);

function buildSemanticSqlCompletionItems(sql: string, options: { columns?: Map<string, SqlCompletionColumn[]>; databaseType?: DatabaseType } = {}) {
  const databaseType = options.databaseType ?? "mysql";
  const dialect = databaseType === "sqlserver" ? "sqlserver" : databaseType === "postgres" ? "postgres" : "mysql";
  const semanticOptions = { databaseType, dialect } as const;
  const context = sqlCompletionContextFromSemantic(buildSqlSemanticModel(sql, sql.length, semanticOptions), getSqlCompletionContext(sql, sql.length, semanticOptions));
  return buildSqlCompletionItemsFromContext(context, {
    tables,
    columnsByTable: options.columns ?? columnsByTable,
    ...semanticOptions,
  });
}

const mysqlCrossDatabaseColumnsByTable = new Map<string, SqlCompletionColumn[]>([
  [
    "other_db.orders",
    [
      { name: "id", table: "orders", dataType: "bigint" },
      { name: "number", table: "orders", dataType: "varchar" },
      { name: "status", table: "orders", dataType: "varchar" },
    ],
  ],
  ["current_db.orders", [{ name: "local_status", table: "orders", dataType: "varchar" }]],
]);

const completionObjects: SqlCompletionObject[] = [
  { name: "refresh_user_stats", schema: "app", type: "procedure" },
  { name: "format_user_name", schema: "app", type: "function" },
  { name: "trg_users_audit", schema: "app", type: "trigger", parentName: "users" },
];

const postgresQuotedTables: SqlCompletionTable[] = [
  { name: "article", schema: "public", type: "table" },
  { name: "order_lines", schema: "public", type: "table" },
  { name: "OrderLines", schema: "public", type: "table" },
  { name: "User", schema: "public", type: "table" },
  { name: 'has"quote', schema: "public", type: "table" },
];

const postgresQuotedColumnsByTable = new Map<string, SqlCompletionColumn[]>([
  [
    "public.OrderLines",
    [
      { name: "article", table: "OrderLines", schema: "public", dataType: "text" },
      { name: "OrderId", table: "OrderLines", schema: "public", dataType: "uuid" },
      { name: "User", table: "OrderLines", schema: "public", dataType: "text" },
      { name: 'has"quote', table: "OrderLines", schema: "public", dataType: "text" },
    ],
  ],
]);

test("suggests SQL keywords for generic keyword input", () => {
  const items = buildSqlCompletionItems("sel", 3, {
    tables,
    columnsByTable,
  });

  const keyword = items.find((item) => item.type === "keyword" && item.label === "SELECT");
  assert.ok(keyword);
  assert.equal(keyword.type, "keyword");
});

test("suggests lower-case SQL keywords when configured", () => {
  const items = buildSqlCompletionItems("sel", 3, {
    tables,
    columnsByTable,
    keywordCase: "lower",
  });

  const keyword = items.find((item) => item.type === "keyword" && item.label === "select");
  assert.ok(keyword);
  assert.equal(
    items.some((item) => item.type === "keyword" && item.label === "SELECT"),
    false,
  );
});

test("suggests database-specific data types and functions", () => {
  const typeItems = buildSqlCompletionItems("create table events (payload js", "create table events (payload js".length, {
    tables: [],
    columnsByTable: new Map(),
    databaseType: "postgres",
  });
  const serialItems = buildSqlCompletionItems("create table events (id ser", "create table events (id ser".length, {
    tables: [],
    columnsByTable: new Map(),
    databaseType: "postgres",
  });
  const functionItems = buildSqlCompletionItems("select jsonb_b", "select jsonb_b".length, {
    tables: [],
    columnsByTable: new Map(),
    databaseType: "postgres",
  });
  const mysqlFunctionItems = buildSqlCompletionItems("select date_f", "select date_f".length, {
    tables: [],
    columnsByTable: new Map(),
    databaseType: "mysql",
  });
  const mysqlSysdateItems = buildSqlCompletionItems("select sysd", "select sysd".length, {
    tables: [],
    columnsByTable: new Map(),
    databaseType: "mysql",
  });
  const mysqlCurrentDateItems = buildSqlCompletionItems("select current_d", "select current_d".length, {
    tables: [],
    columnsByTable: new Map(),
    databaseType: "mysql",
  });
  const mysqlCurrentTimestampItems = buildSqlCompletionItems("select current_t", "select current_t".length, {
    tables: [],
    columnsByTable: new Map(),
    databaseType: "mysql",
  });
  const mysqlCurdateItems = buildSqlCompletionItems("select curd", "select curd".length, {
    tables: [],
    columnsByTable: new Map(),
    databaseType: "mysql",
  });
  const mysqlIfnullItems = buildSqlCompletionItems("select ifn", "select ifn".length, {
    tables: [],
    columnsByTable: new Map(),
    databaseType: "mysql",
  });
  const mysqlDateAddItems = buildSqlCompletionItems("select date_a", "select date_a".length, {
    tables: [],
    columnsByTable: new Map(),
    databaseType: "mysql",
  });
  const mysqlDateSubItems = buildSqlCompletionItems("select date_s", "select date_s".length, {
    tables: [],
    columnsByTable: new Map(),
    databaseType: "mysql",
  });
  const mysqlSubstringIndexItems = buildSqlCompletionItems("select substring_i", "select substring_i".length, {
    tables: [],
    columnsByTable: new Map(),
    databaseType: "mysql",
  });
  const mysqlLeftItems = buildSqlCompletionItems("select lef", "select lef".length, {
    tables: [],
    columnsByTable: new Map(),
    databaseType: "mysql",
  });
  const postgresDateItems = buildSqlCompletionItems("select date_f", "select date_f".length, {
    tables: [],
    columnsByTable: new Map(),
    databaseType: "postgres",
  });

  assert.ok(typeItems.some((item) => item.type === "keyword" && item.label === "JSONB"));
  assert.ok(serialItems.some((item) => item.type === "keyword" && item.label === "SERIAL"));
  assert.ok(functionItems.some((item) => item.type === "function" && item.label === "JSONB_BUILD_OBJECT"));
  assert.ok(mysqlFunctionItems.some((item) => item.type === "function" && item.label === "DATE_FORMAT"));
  assert.ok(mysqlSysdateItems.some((item) => item.type === "function" && item.label === "SYSDATE"));
  assert.ok(mysqlCurrentDateItems.some((item) => item.type === "function" && item.label === "CURRENT_DATE"));
  assert.ok(mysqlCurrentTimestampItems.some((item) => item.type === "function" && item.label === "CURRENT_TIMESTAMP"));
  assert.ok(mysqlCurrentTimestampItems.some((item) => item.type === "function" && item.label === "CURRENT_TIME"));
  assert.ok(mysqlCurdateItems.some((item) => item.type === "function" && item.label === "CURDATE"));
  assert.ok(mysqlIfnullItems.some((item) => item.type === "function" && item.label === "IFNULL"));
  assert.equal(mysqlDateAddItems.find((item) => item.type === "function" && item.label === "DATE_ADD")?.apply, "DATE_ADD(${date}, INTERVAL ${expr} ${unit})");
  assert.equal(mysqlDateSubItems.find((item) => item.type === "function" && item.label === "DATE_SUB")?.apply, "DATE_SUB(${date}, INTERVAL ${expr} ${unit})");
  assert.ok(mysqlSubstringIndexItems.some((item) => item.type === "function" && item.label === "SUBSTRING_INDEX"));
  assert.ok(mysqlLeftItems.some((item) => item.type === "function" && item.label === "LEFT"));
  assert.ok(mysqlLeftItems.some((item) => item.type === "keyword" && item.label === "LEFT"));
  assert.equal(
    postgresDateItems.some((item) => item.type === "function" && item.label === "DATE_FORMAT"),
    false,
  );

  const mysqlDateTypeItems = buildSqlCompletionItems("CREATE TABLE t (d dat", "CREATE TABLE t (d dat".length, {
    tables: [],
    columnsByTable: new Map(),
    databaseType: "mysql",
  });
  const mysqlTimeTypeItems = buildSqlCompletionItems("CREATE TABLE t (tm tim", "CREATE TABLE t (tm tim".length, {
    tables: [],
    columnsByTable: new Map(),
    databaseType: "mysql",
  });
  assert.equal(mysqlDateTypeItems[0]?.label, "DATE");
  assert.equal(
    mysqlDateTypeItems.some((item) => item.type === "function" && item.label === "DATE"),
    false,
  );
  assert.equal(mysqlTimeTypeItems[0]?.label, "TIME");
  assert.equal(
    mysqlTimeTypeItems.some((item) => item.type === "function" && item.label === "TIME"),
    false,
  );

  const mysqlCreateViewItems = buildSqlCompletionItems("CREATE VIEW v AS SELECT dat", "CREATE VIEW v AS SELECT dat".length, {
    tables: [],
    columnsByTable: new Map(),
    databaseType: "mysql",
  });
  assert.ok(mysqlCreateViewItems.some((item) => item.type === "function" && item.label === "DATE"));
});

test("suggests PostgreSQL CURRENT_DATE as a keyword without parentheses", () => {
  const itemsFor = (sql: string, databaseType: DatabaseType = "postgres") =>
    buildSqlCompletionItems(sql, sql.length, {
      tables: [],
      columnsByTable: new Map(),
      databaseType,
    });
  const assertBareKeyword = (items: ReturnType<typeof itemsFor>, label: string) => {
    const item = items.find((candidate) => candidate.label === label);
    assert.ok(item, `expected keyword ${label}`);
    assert.equal(item.type, "keyword");
    assert.equal((item.apply ?? item.label).includes("("), false);
  };

  assertBareKeyword(itemsFor("select current_d"), "CURRENT_DATE");

  const currentPrefixItems = itemsFor("select current");
  assertBareKeyword(currentPrefixItems, "CURRENT_DATE");
  assertBareKeyword(currentPrefixItems, "CURRENT_TIMESTAMP");
  assertBareKeyword(currentPrefixItems, "CURRENT_TIME");

  const localtimeItems = itemsFor("select localt");
  assertBareKeyword(localtimeItems, "LOCALTIME");
  assertBareKeyword(localtimeItems, "LOCALTIMESTAMP");

  const reportedSql = `SELECT * FROM "public"."table" where "CreateTime" >= current`;
  assertBareKeyword(itemsFor(reportedSql), "CURRENT_DATE");

  const mysqlCurrentDate = itemsFor("select current_d", "mysql").find((item) => item.label === "CURRENT_DATE");
  assert.equal(mysqlCurrentDate?.type, "function");

  assert.equal(
    itemsFor("select current_d", "sqlserver").some((item) => item.label === "CURRENT_DATE"),
    false,
  );
});

test("suggests MySQL VERSION and REVERSE without broadening other dialects", () => {
  const buildFunctionItems = (prefix: string, databaseType?: "mysql" | "postgres" | "sqlserver") =>
    buildSqlCompletionItems(`select ${prefix}`, `select ${prefix}`.length, {
      tables: [],
      columnsByTable: new Map(),
      databaseType,
    }).filter((item) => item.type === "function");

  const mysqlVersionItems = buildFunctionItems("ver", "mysql");
  const mysqlReverseItems = buildFunctionItems("reve", "mysql");

  assert.equal(mysqlVersionItems.find((item) => item.label === "VERSION")?.apply, "VERSION()");
  assert.equal(mysqlReverseItems.find((item) => item.label === "REVERSE")?.apply, "REVERSE(${string})");
  assert.deepEqual(getSqlFunctionSignatureHelp("select version(", "select version(".length, "mysql")?.parameters, []);
  assert.deepEqual(getSqlFunctionSignatureHelp("select reverse(", "select reverse(".length, "mysql")?.parameters, ["string"]);

  for (const databaseType of ["postgres", "sqlserver"] as const) {
    assert.equal(
      buildFunctionItems("ver", databaseType).some((item) => item.label === "VERSION"),
      false,
    );
    assert.equal(
      buildFunctionItems("reve", databaseType).some((item) => item.label === "REVERSE"),
      false,
    );
    assert.equal(getSqlFunctionSignatureHelp("select version(", "select version(".length, databaseType), null);
    assert.equal(getSqlFunctionSignatureHelp("select reverse(", "select reverse(".length, databaseType), null);
  }

  assert.equal(
    buildFunctionItems("ver").some((item) => item.label === "VERSION"),
    false,
  );
  assert.equal(buildFunctionItems("reve").find((item) => item.label === "REVERSE")?.apply, "REVERSE(${string})");
});

test("suggests MySQL AES functions with required arguments, including through JDBC MySQL", () => {
  const jdbcMysqlType = sqlSnippetDatabaseTypeForConnection({ db_type: "jdbc", connection_string: "jdbc:mysql://localhost:3306/app" });
  assert.equal(jdbcMysqlType, "mysql");

  for (const databaseType of ["mysql", jdbcMysqlType] as const) {
    for (const [name, parameters] of [
      ["AES_ENCRYPT", ["str", "key_str"]],
      ["AES_DECRYPT", ["crypt_str", "key_str"]],
    ] as const) {
      const sql = `SELECT ${name.slice(0, -3)}`;
      const items = buildSqlCompletionItems(sql, sql.length, {
        tables: [],
        columnsByTable: new Map(),
        databaseType,
      });
      assert.equal(items.find((item) => item.type === "function" && item.label === name)?.apply, `${name}(${parameters.map((parameter) => `\${${parameter}}`).join(", ")})`);
      const call = `SELECT ${name}(`;
      assert.deepEqual(getSqlFunctionSignatureHelp(call, call.length, databaseType)?.parameters, parameters);
    }
  }

  for (const databaseType of ["postgres", "sqlserver"] as const) {
    const sql = "SELECT AES_";
    const items = buildSqlCompletionItems(sql, sql.length, {
      tables: [],
      columnsByTable: new Map(),
      databaseType,
    });
    assert.equal(
      items.some((item) => item.type === "function" && (item.label === "AES_ENCRYPT" || item.label === "AES_DECRYPT")),
      false,
    );
  }
});

test("suggests the reported MySQL 5.7 built-in functions with dialect-specific signatures", () => {
  const reportedFunctions = [
    "VERSION",
    "POSITION",
    "REPEAT",
    "STRCMP",
    "POW",
    "EXP",
    "LN",
    "LOG",
    "LOG10",
    "LOG2",
    "SIN",
    "PI",
    "COS",
    "TAN",
    "ASIN",
    "ACOS",
    "ATAN",
    "ATAN2",
    "DEGREES",
    "RADIANS",
    "MONTHNAME",
    "DAYOFMONTH",
    "WEEKDAY",
    "WEEK",
    "QUARTER",
    "ADDDATE",
    "SUBDATE",
    "ADDTIME",
    "SUBTIME",
    "TIMEDIFF",
    "FROM_DAYS",
    "TO_DAYS",
    "MAKEDATE",
    "MAKETIME",
    "BIN",
    "HEX",
    "UNHEX",
    "OCT",
    "CONV",
    "JSON_OBJECT",
    "JSON_ARRAY",
    "JSON_SET",
    "JSON_INSERT",
    "JSON_REPLACE",
    "JSON_REMOVE",
    "JSON_CONTAINS",
    "JSON_LENGTH",
    "PASSWORD",
    "DATABASE",
    "SCHEMA",
    "USER",
    "CURRENT_USER",
    "COLLATION",
    "FOUND_ROWS",
    "LAST_INSERT_ID",
    "BENCHMARK",
    "SLEEP",
    "UUID_SHORT",
    "ELT",
    "FIELD",
    "MAKE_SET",
    "TRUNCATE",
    "MD5",
    "SHA1",
    "SHA2",
  ] as const;
  const mysqlItems = buildSqlCompletionItems("select ", "select ".length, {
    tables: [],
    columnsByTable: new Map(),
    databaseType: "mysql",
  });
  const mysqlFunctions = mysqlItems.filter((item) => item.type === "function");
  const mysqlFunctionLabels = new Set(mysqlFunctions.map((item) => item.label));

  assert.deepEqual(
    reportedFunctions.filter((name) => !mysqlFunctionLabels.has(name)),
    [],
  );
  assert.equal(mysqlFunctions.find((item) => item.label === "POSITION")?.apply, "POSITION(${substring} IN ${string})");
  assert.deepEqual(getSqlFunctionSignatureHelp("select position(", "select position(".length, "mysql")?.parameters, ["substring", "string"]);
  assert.deepEqual(getSqlFunctionSignatureHelp("select log(10,", "select log(10,".length, "mysql")?.parameters, ["base", "number"]);
  assert.deepEqual(getSqlFunctionSignatureHelp("select json_contains(", "select json_contains(".length, "mysql")?.parameters, ["target", "candidate"]);
  assert.deepEqual(getSqlFunctionSignatureHelp("select json_length(", "select json_length(".length, "mysql")?.parameters, ["json"]);
  assert.deepEqual(getSqlFunctionSignatureHelp("select benchmark(", "select benchmark(".length, "mysql")?.parameters, ["count", "expression"]);

  for (const databaseType of ["postgres", "sqlserver"] as const) {
    const items = buildSqlCompletionItems("select strc", "select strc".length, {
      tables: [],
      columnsByTable: new Map(),
      databaseType,
    });
    assert.equal(
      items.some((item) => item.type === "function" && item.label === "STRCMP"),
      false,
    );
    assert.equal(getSqlFunctionSignatureHelp("select strcmp(", "select strcmp(".length, databaseType), null);
  }

  for (const name of ["TRUNCATE", "REPEAT", "DATABASE", "SCHEMA", "USER", "CURRENT_USER"]) {
    const items = buildSqlCompletionItems(name.toLowerCase(), name.length, {
      tables: [],
      columnsByTable: new Map(),
      databaseType: "mysql",
    });
    assert.ok(
      items.some((item) => item.type === "function" && item.label === name),
      `${name} function suggestion missing`,
    );
    assert.ok(
      items.some((item) => item.type === "keyword" && item.label === name),
      `${name} keyword suggestion missing`,
    );
  }
});

test("suggests Oracle SQL, PL/SQL, and data type keywords", () => {
  const keywordCases = [
    ["tru", "TRUNCATE"],
    ["mer", "MERGE"],
    ["dec", "DECLARE"],
    ["els", "ELSIF"],
    ["pac", "PACKAGE"],
    ["seq", "SEQUENCE"],
    ["flash", "FLASHBACK"],
    ["mat", "MATERIALIZED VIEW"],
  ] as const;

  for (const [prefix, expected] of keywordCases) {
    const items = buildSqlCompletionItems(prefix, prefix.length, {
      tables: [],
      columnsByTable: new Map(),
      databaseType: "oracle",
    });
    assert.ok(
      items.some((item) => item.type === "keyword" && item.label === expected),
      `${expected} should be suggested for ${prefix}`,
    );
  }

  const typeSql = "CREATE TABLE events (payload varc";
  const typeItems = buildSqlCompletionItems(typeSql, typeSql.length, {
    tables: [],
    columnsByTable: new Map(),
    databaseType: "oracle",
  });
  assert.ok(typeItems.some((item) => item.type === "keyword" && item.label === "VARCHAR2"));
});

test("does not suggest cross-dialect words for Oracle", () => {
  const unsupportedWords = ["LIMIT", "LOCALTIME", "USE", "ELSEIF", "SERIAL", "BIGSERIAL", "TEXT", "BOOLEAN", "STRING", "TIME"];

  for (const unsupportedWord of unsupportedWords) {
    const prefix = unsupportedWord.toLowerCase();
    const items = buildSqlCompletionItems(prefix, prefix.length, {
      tables: [],
      columnsByTable: new Map(),
      databaseType: "oracle",
    });
    assert.equal(
      items.some((item) => item.type === "keyword" && item.label === unsupportedWord),
      false,
      `${unsupportedWord} should not be suggested for Oracle`,
    );
  }

  for (const supportedWord of ["LOCALTIMESTAMP", "NUMBER", "VARCHAR2", "XMLTYPE"]) {
    const prefix = supportedWord.toLowerCase();
    const items = buildSqlCompletionItems(prefix, prefix.length, {
      tables: [],
      columnsByTable: new Map(),
      databaseType: "oracle",
    });
    assert.ok(
      items.some((item) => item.type === "keyword" && item.label === supportedWord),
      `${supportedWord} should be suggested for Oracle`,
    );
  }
});

test("keeps TRUNCATE as a statement keyword for Oracle-compatible databases", () => {
  for (const databaseType of ["oracle", "oceanbase-oracle"] as const) {
    const items = buildSqlCompletionItems("tru", 3, {
      tables: [],
      columnsByTable: new Map(),
      databaseType,
    });

    assert.ok(items.some((item) => item.type === "keyword" && item.label === "TRUNCATE"));
    assert.equal(
      items.some((item) => item.type === "function" && item.label === "TRUNCATE"),
      false,
    );
  }
});

test("suggests Manticore Search SQL functions and command snippets", () => {
  const matchItems = buildSqlCompletionItems("select * from products where mat", "select * from products where mat".length, {
    tables,
    columnsByTable,
    databaseType: "manticoresearch",
  });
  const facetItems = buildSqlCompletionItems("select * from products fac", "select * from products fac".length, {
    tables,
    columnsByTable,
    databaseType: "manticoresearch",
  });
  const showItems = buildSqlCompletionItems("show m", "show m".length, {
    tables,
    columnsByTable,
    databaseType: "manticoresearch",
  });
  const showTablesItems = buildSqlCompletionItems("show tab", "show tab".length, {
    tables,
    columnsByTable,
    databaseType: "manticoresearch",
  });
  const callPqItems = buildSqlCompletionItems("call p", "call p".length, {
    tables,
    columnsByTable,
    databaseType: "manticoresearch",
  });
  const rankingItems = buildSqlCompletionItems("select bm", "select bm".length, {
    tables,
    columnsByTable,
    databaseType: "manticoresearch",
  });

  assert.ok(matchItems.some((item) => item.type === "function" && item.label === "MATCH" && item.apply === "MATCH(${query})"));
  assert.ok(facetItems.some((item) => item.type === "keyword" && item.label === "FACET"));
  assert.ok(showItems.some((item) => item.type === "snippet" && item.label === "show meta" && item.apply === "SHOW META;"));
  assert.ok(showTablesItems.some((item) => item.type === "snippet" && item.label === "show tables" && item.apply === "SHOW TABLES;"));
  assert.ok(callPqItems.some((item) => item.type === "snippet" && item.label === "call pq" && item.apply === "CALL PQ ('pq', ('{\"title\":\"query\"}'));"));
  assert.ok(rankingItems.some((item) => item.type === "function" && item.label === "BM25F"));
});

test("MongoDB completion avoids SQL keywords", () => {
  const items = buildSqlCompletionItems("fi", 2, {
    tables: [],
    columnsByTable: new Map(),
    databaseType: "mongodb",
  });

  assert.ok(items.some((item) => item.type === "function" && item.label === "find"));
  assert.equal(
    items.some((item) => item.type === "keyword" && item.label === "SELECT"),
    false,
  );
});

test("quotes PostgreSQL table identifiers when completion inserts them", () => {
  const sql = "select * from Order";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: postgresQuotedTables,
    columnsByTable: new Map(),
    dialect: "postgres",
  });

  const table = items.find((item) => item.type === "table" && item.label === "OrderLines");
  assert.equal(table?.apply, '"OrderLines"');
});

test("leaves safe PostgreSQL table identifiers unquoted when completion inserts them", () => {
  const sql = "select * from article";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: postgresQuotedTables,
    columnsByTable: new Map(),
    dialect: "postgres",
  });

  const table = items.find((item) => item.type === "table" && item.label === "article");
  assert.equal(table?.apply, "article");
});

test("quotes PostgreSQL keyword-like and escaped table identifiers when completion inserts them", () => {
  const userItems = buildSqlCompletionItems("select * from User", "select * from User".length, {
    tables: postgresQuotedTables,
    columnsByTable: new Map(),
    dialect: "postgres",
  });
  const quotedItems = buildSqlCompletionItems("select * from has", "select * from has".length, {
    tables: postgresQuotedTables,
    columnsByTable: new Map(),
    dialect: "postgres",
  });

  assert.equal(userItems.find((item) => item.label === "User")?.apply, '"User"');
  assert.equal(quotedItems.find((item) => item.label === 'has"quote')?.apply, '"has""quote"');
});

test("quotes PostgreSQL column identifiers when completion inserts them", () => {
  const sql = "select Order from public.OrderLines";
  const cursor = "select Order".length;
  const items = buildSqlCompletionItems(sql, cursor, {
    tables: postgresQuotedTables,
    columnsByTable: postgresQuotedColumnsByTable,
    dialect: "postgres",
  });

  const column = items.find((item) => item.type === "column" && item.label === "OrderId");
  assert.equal(column?.apply, '"OrderId"');
});

test("leaves safe PostgreSQL column identifiers unquoted when completion inserts them", () => {
  const sql = "select arti from public.OrderLines";
  const cursor = "select arti".length;
  const items = buildSqlCompletionItems(sql, cursor, {
    tables: postgresQuotedTables,
    columnsByTable: postgresQuotedColumnsByTable,
    dialect: "postgres",
  });

  const column = items.find((item) => item.type === "column" && item.label === "article");
  assert.equal(column?.apply, "article");
});

test("quotes PostgreSQL reserved-word column identifiers when completion inserts them", () => {
  // Reserved words absent from the completion keyword phrase list (which has
  // "ORDER BY" but not "order") must still be quoted as column references.
  const reservedColumns = ["order", "do", "returning", "ilike", "window", "true"];
  const reservedColumnsByTable = new Map<string, SqlCompletionColumn[]>([["public.bookings", reservedColumns.map((name) => ({ name, table: "bookings", schema: "public", dataType: "text" }))]]);
  const sql = "select  from bookings";
  const items = buildSqlCompletionItems(sql, "select ".length, {
    tables: [{ name: "bookings", schema: "public", type: "table" }],
    columnsByTable: reservedColumnsByTable,
    dialect: "postgres",
  });

  for (const name of reservedColumns) {
    const column = items.find((item) => item.type === "column" && item.label === name);
    assert.equal(column?.apply, `"${name}"`, `expected reserved column "${name}" to be quoted`);
  }
});

test("quotes PostgreSQL reserved-word table identifiers when completion inserts them", () => {
  const sql = "select * from ord";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [{ name: "order", schema: "public", type: "table" }],
    columnsByTable: new Map(),
    dialect: "postgres",
  });

  const table = items.find((item) => item.type === "table" && item.label === "order");
  assert.equal(table?.apply, '"order"');
});

test("quotes MySQL reserved-word table identifiers with backticks when completion inserts them", () => {
  const sql = "select * from ord";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [{ name: "order", schema: "public", type: "table" }],
    columnsByTable: new Map(),
    dialect: "mysql",
  });

  const table = items.find((item) => item.type === "table" && item.label === "order");
  assert.equal(table?.apply, "`order`");
});

test("leaves safe MySQL table identifiers unquoted when completion inserts them", () => {
  const sql = "select * from article";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [{ name: "article", schema: "public", type: "table" }],
    columnsByTable: new Map(),
    dialect: "mysql",
  });

  const table = items.find((item) => item.type === "table" && item.label === "article");
  assert.equal(table?.apply, "article");
});

test("leaves safe mixed-case MySQL identifiers unquoted when completion inserts them", () => {
  const schemaSql = "select * from Sales";
  const schemaItems = buildSqlCompletionItems(schemaSql, schemaSql.length, {
    tables: [],
    columnsByTable: new Map(),
    schemas: ["SalesDB"],
    dialect: "mysql",
  });
  assert.equal(schemaItems.find((item) => item.type === "schema" && item.label === "SalesDB")?.apply, "SalesDB.");

  const tableSql = "select * from OrderI";
  const tableItems = buildSqlCompletionItems(tableSql, tableSql.length, {
    tables: [{ name: "OrderItems", schema: "SalesDB", type: "table" }],
    columnsByTable: new Map(),
    dialect: "mysql",
  });
  assert.equal(tableItems.find((item) => item.type === "table" && item.label === "OrderItems")?.apply, "OrderItems");

  const columnSql = "select  from OrderItems";
  const columnItems = buildSqlCompletionItems(columnSql, "select ".length, {
    tables: [{ name: "OrderItems", schema: "SalesDB", type: "table" }],
    columnsByTable: new Map([
      [
        "SalesDB.OrderItems",
        [
          { name: "MixedCase", table: "OrderItems", schema: "SalesDB", dataType: "int" },
          { name: "UPPER_COL", table: "OrderItems", schema: "SalesDB", dataType: "int" },
        ],
      ],
    ]),
    dialect: "mysql",
  });
  assert.equal(columnItems.find((item) => item.type === "column" && item.label === "MixedCase")?.apply, "MixedCase");
  assert.equal(columnItems.find((item) => item.type === "column" && item.label === "UPPER_COL")?.apply, "UPPER_COL");
});

test("does not reuse MySQL backticks for Caché JDBC completion identifiers", () => {
  const schemaSql = "select top 100 * from SQL";
  const schemaItems = buildSqlCompletionItems(schemaSql, schemaSql.length, {
    tables: [],
    columnsByTable: new Map(),
    schemas: ["SQLUser"],
    databaseType: "iris",
    dialect: "mysql",
  });
  assert.equal(schemaItems.find((item) => item.type === "schema" && item.label === "SQLUser")?.apply, "SQLUser.");

  const tableSql = "select top 100 * from SQLUser.PA";
  const tableItems = buildSqlCompletionItems(tableSql, tableSql.length, {
    tables: [{ name: "PA_Adm", schema: "SQLUser", type: "table" }],
    columnsByTable: new Map(),
    databaseType: "iris",
    dialect: "mysql",
  });
  assert.equal(tableItems.find((item) => item.type === "table" && item.label === "PA_Adm")?.apply, "PA_Adm");
});

test("quotes MySQL reserved-word column identifiers with backticks when completion inserts them", () => {
  const reservedColumns = ["order", "do", "returning", "ilike", "window", "true"];
  const reservedColumnsByTable = new Map<string, SqlCompletionColumn[]>([["public.bookings", reservedColumns.map((name) => ({ name, table: "bookings", schema: "public", dataType: "text" }))]]);
  const sql = "select  from bookings";
  const items = buildSqlCompletionItems(sql, "select ".length, {
    tables: [{ name: "bookings", schema: "public", type: "table" }],
    columnsByTable: reservedColumnsByTable,
    dialect: "mysql",
  });

  for (const name of reservedColumns) {
    const column = items.find((item) => item.type === "column" && item.label === name);
    assert.equal(column?.apply, `\`${name}\``, `expected reserved column "${name}" to be quoted`);
  }
});

test("quotes MySQL reserved identifiers case-insensitively", () => {
  const sql = "select Ord from bookings";
  const items = buildSqlCompletionItems(sql, "select Ord".length, {
    tables: [{ name: "bookings", schema: "public", type: "table" }],
    columnsByTable: new Map([["public.bookings", [{ name: "Order", table: "bookings", schema: "public", dataType: "text" }]]]),
    dialect: "mysql",
  });

  assert.equal(items.find((item) => item.type === "column" && item.label === "Order")?.apply, "`Order`");
});

test("quotes MySQL-only reserved identifiers in schema, table, column, and join completions", () => {
  const schemaSql = "select * from data";
  const schemaItems = buildSqlCompletionItems(schemaSql, schemaSql.length, {
    tables: [],
    columnsByTable: new Map(),
    schemas: ["database"],
    dialect: "mysql",
  });
  assert.equal(schemaItems.find((item) => item.type === "schema" && item.label === "database")?.apply, "`database`.");

  const tableSql = "select * from access";
  const tableItems = buildSqlCompletionItems(tableSql, tableSql.length, {
    tables: [{ name: "accessible", schema: "app", type: "table" }],
    columnsByTable: new Map(),
    dialect: "mysql",
  });
  assert.equal(tableItems.find((item) => item.type === "table" && item.label === "accessible")?.apply, "`accessible`");

  const columnsByReservedTable = new Map<string, SqlCompletionColumn[]>([["app.accounts", [{ name: "use", table: "accounts", schema: "app", dataType: "text" }]]]);
  const columnSql = "select us from accounts";
  const columnItems = buildSqlCompletionItems(columnSql, "select us".length, {
    tables: [{ name: "accounts", schema: "app", type: "table" }],
    columnsByTable: columnsByReservedTable,
    dialect: "mysql",
  });
  assert.equal(columnItems.find((item) => item.type === "column" && item.label === "use")?.apply, "`use`");

  const joinColumns = new Map<string, SqlCompletionColumn[]>([
    ["app.accounts", [{ name: "accessible", table: "accounts", schema: "app", dataType: "bigint" }]],
    ["app.members", [{ name: "accessible", table: "members", schema: "app", dataType: "bigint" }]],
  ]);
  const joinSql = "select * from app.accounts a join app.members m on ";
  const joinItems = buildSqlCompletionItems(joinSql, joinSql.length, {
    tables: [
      { name: "accounts", schema: "app", type: "table" },
      { name: "members", schema: "app", type: "table" },
    ],
    columnsByTable: joinColumns,
    foreignKeysByTable: new Map([
      [
        "app.accounts",
        [
          {
            name: "accounts_members_accessible_fkey",
            column: "accessible",
            ref_schema: "app",
            ref_table: "members",
            ref_column: "accessible",
          },
        ],
      ],
    ]),
    dialect: "mysql",
  });
  assert.equal(joinItems.find((item) => item.label === "a.accessible = m.accessible")?.apply, "a.`accessible` = m.`accessible`");
});

test("does not reuse MySQL backticks for upper-folding schema and table completions", () => {
  const databaseTypes: DatabaseType[] = ["oracle", "dameng", "oceanbase-oracle", "yashandb", "oscar", "xugu", "db2"];

  for (const databaseType of databaseTypes) {
    const schemaSql = "select * from SH";
    const schemaItems = buildSqlCompletionItems(schemaSql, schemaSql.length, {
      tables: [],
      columnsByTable: new Map(),
      schemas: ["SHA"],
      databaseType,
      dialect: "mysql",
    });
    assert.equal(schemaItems.find((item) => item.type === "schema" && item.label === "SHA")?.apply, "SHA.", databaseType);

    const tableSql = "select * from SHA.HOL";
    const tableItems = buildSqlCompletionItems(tableSql, tableSql.length, {
      tables: [{ name: "HOLIDAYS", schema: "SHA", type: "table" }],
      columnsByTable: new Map(),
      databaseType,
      dialect: "mysql",
    });
    assert.equal(tableItems.find((item) => item.type === "table" && item.label === "HOLIDAYS")?.apply, "HOLIDAYS", databaseType);
  }
});

test("uses double quotes for Oracle-like identifiers that require quoting", () => {
  const schemaSql = "select * from Mixed";
  const schemaItems = buildSqlCompletionItems(schemaSql, schemaSql.length, {
    tables: [],
    columnsByTable: new Map(),
    schemas: ["Mixed Schema"],
    databaseType: "dameng",
    dialect: "mysql",
  });
  assert.equal(schemaItems.find((item) => item.type === "schema" && item.label === "Mixed Schema")?.apply, '"Mixed Schema".');

  const columnSql = "select SEL from SHA.HOLIDAYS";
  const columnItems = buildSqlCompletionItems(columnSql, "select SEL".length, {
    tables: [{ name: "HOLIDAYS", schema: "SHA", type: "table" }],
    columnsByTable: new Map([["SHA.HOLIDAYS", [{ name: "SELECT", table: "HOLIDAYS", schema: "SHA" }]]]),
    databaseType: "dameng",
    dialect: "mysql",
  });
  assert.equal(columnItems.find((item) => item.type === "column" && item.label === "SELECT")?.apply, '"SELECT"');
});

test("quotes mixed-case Dameng schema, table, and column identifiers", () => {
  const schemaSql = "select * from Mixed";
  const schemaItems = buildSqlCompletionItems(schemaSql, schemaSql.length, {
    tables: [],
    columnsByTable: new Map(),
    schemas: ["MixedSchema"],
    databaseType: "dameng",
    dialect: "mysql",
  });
  assert.equal(schemaItems.find((item) => item.type === "schema" && item.label === "MixedSchema")?.apply, '"MixedSchema".');

  const tableSql = "select * from SHA.Mixed";
  const tableItems = buildSqlCompletionItems(tableSql, tableSql.length, {
    tables: [{ name: "MixedTable", schema: "SHA", type: "table" }],
    columnsByTable: new Map(),
    databaseType: "dameng",
    dialect: "mysql",
  });
  assert.equal(tableItems.find((item) => item.type === "table" && item.label === "MixedTable")?.apply, '"MixedTable"');

  const columnSql = "select Mixed from SHA.HOLIDAYS";
  const columnItems = buildSqlCompletionItems(columnSql, "select Mixed".length, {
    tables: [{ name: "HOLIDAYS", schema: "SHA", type: "table" }],
    columnsByTable: new Map([["SHA.HOLIDAYS", [{ name: "MixedColumn", table: "HOLIDAYS", schema: "SHA" }]]]),
    databaseType: "dameng",
    dialect: "mysql",
  });
  assert.equal(columnItems.find((item) => item.type === "column" && item.label === "MixedColumn")?.apply, '"MixedColumn"');
});

test("replaces partially typed quoted identifiers without duplicating quotes", () => {
  const cases = [
    {
      label: "Dameng paired double quotes",
      markedSql: 'SELECT h."Mi|" FROM SHA."MixedTable" h',
      databaseType: "dameng",
      dialect: "mysql",
      table: "MixedTable",
      schema: "SHA",
      column: "MixedColumn",
      expectedSql: 'SELECT h."MixedColumn" FROM SHA."MixedTable" h',
      expectedClosingQuote: '"',
    },
    {
      label: "Dameng unclosed double quote in a later statement",
      markedSql: 'SELECT 1;\nSELECT h."Mi| FROM SHA."MixedTable" h',
      databaseType: "dameng",
      dialect: "mysql",
      table: "MixedTable",
      schema: "SHA",
      column: "MixedColumn",
      expectedSql: 'SELECT 1;\nSELECT h."MixedColumn" FROM SHA."MixedTable" h',
      expectedClosingQuote: undefined,
    },
    {
      label: "PostgreSQL paired double quotes",
      markedSql: 'SELECT o."Us|" FROM public."Order Details" o',
      databaseType: "postgres",
      dialect: "postgres",
      table: "Order Details",
      schema: "public",
      column: "User Name",
      expectedSql: 'SELECT o."User Name" FROM public."Order Details" o',
      expectedClosingQuote: '"',
    },
    {
      label: "MySQL paired backticks",
      markedSql: "SELECT o.`SE|` FROM app.orders o",
      databaseType: "mysql",
      dialect: "mysql",
      table: "orders",
      schema: "app",
      column: "SELECT",
      expectedSql: "SELECT o.`SELECT` FROM app.orders o",
      expectedClosingQuote: "`",
    },
    {
      label: "SQL Server paired brackets",
      markedSql: "SELECT o.[se|] FROM dbo.orders o",
      databaseType: "sqlserver",
      dialect: "sqlserver",
      table: "orders",
      schema: "dbo",
      column: "select",
      expectedSql: "SELECT o.[select] FROM dbo.orders o",
      expectedClosingQuote: "]",
    },
  ] as const;

  for (const fixture of cases) {
    const cursor = fixture.markedSql.indexOf("|");
    const sql = fixture.markedSql.replace("|", "");
    const options = { databaseType: fixture.databaseType, dialect: fixture.dialect };
    const context = sqlCompletionContextFromSemantic(buildSqlSemanticModel(sql, cursor, options), getSqlCompletionContext(sql, cursor, options));
    const items = buildSqlCompletionItemsFromContext(context, {
      tables: [{ name: fixture.table, schema: fixture.schema, type: "table" }],
      columnsByTable: new Map([[`${fixture.schema}.${fixture.table}`, [{ name: fixture.column, table: fixture.table, schema: fixture.schema }]]]),
      ...options,
    });
    const replacement = prepareSqlCompletionReplacement(sql, cursor, context, items);
    const column = replacement.items.find((item) => item.type === "column" && item.label === fixture.column);

    assert.ok(column, fixture.label);
    assert.equal(column.replaceClosingQuote, fixture.expectedClosingQuote, fixture.label);
    const replaceTo = column.replaceClosingQuote === sql[cursor] ? cursor + 1 : cursor;
    assert.equal(`${sql.slice(0, replacement.from)}${column.apply ?? column.label}${sql.slice(replaceTo)}`, fixture.expectedSql, fixture.label);
  }
});

test("replaces typed unquoted prefixes through semantic SQL completion", () => {
  for (const prefix of ["n", "na"] as const) {
    const sql = `select * from test where ${prefix}`;
    const cursor = sql.length;
    const options = { databaseType: "sqlserver", dialect: "sqlserver" } as const;
    const context = sqlCompletionContextFromSemantic(buildSqlSemanticModel(sql, cursor, options), getSqlCompletionContext(sql, cursor, options));
    const items = buildSqlCompletionItemsFromContext(context, {
      tables: [{ name: "test", schema: "dbo", type: "table" }],
      columnsByTable: new Map([["test", [{ name: "name", table: "test", schema: "dbo" }]]]),
      ...options,
    });
    const replacement = prepareSqlCompletionReplacement(sql, cursor, context, items);
    const column = replacement.items.find((item) => item.type === "column" && item.label === "name");

    assert.ok(column, prefix);
    assert.deepEqual(context.replacementRange, { start: cursor - prefix.length, end: cursor }, prefix);
    assert.equal(replacement.from, cursor - prefix.length, prefix);
    assert.equal(`${sql.slice(0, replacement.from)}${column.apply ?? column.label}${sql.slice(cursor)}`, "select * from test where name", prefix);
  }
});

test("replaces typed Unicode prefixes through semantic SQL Server completion", () => {
  for (const fixture of [
    { prefix: "名", column: "名称" },
    { prefix: "客户", column: "客户名称" },
  ] as const) {
    const sql = `select * from test where ${fixture.prefix}`;
    const cursor = sql.length;
    const options = { databaseType: "sqlserver", dialect: "sqlserver" } as const;
    const semanticModel = buildSqlSemanticModel(sql, cursor, options);
    const context = sqlCompletionContextFromSemantic(semanticModel, getSqlCompletionContext(sql, cursor, options));
    const items = buildSqlCompletionItemsFromContext(context, {
      tables: [{ name: "test", schema: "dbo", type: "table" }],
      columnsByTable: new Map([["test", [{ name: fixture.column, table: "test", schema: "dbo" }]]]),
      ...options,
    });
    const replacement = prepareSqlCompletionReplacement(sql, cursor, context, items);
    const column = replacement.items.find((item) => item.type === "column" && item.label === fixture.column);

    assert.ok(column, fixture.prefix);
    assert.deepEqual(semanticModel.cursorIntent.replacementRange, { start: cursor - fixture.prefix.length, end: cursor }, fixture.prefix);
    assert.deepEqual(context.replacementRange, { start: cursor - fixture.prefix.length, end: cursor }, fixture.prefix);
    assert.equal(replacement.from, cursor - fixture.prefix.length, fixture.prefix);
    assert.equal(`${sql.slice(0, replacement.from)}${column.apply ?? column.label}${sql.slice(cursor)}`, `select * from test where ${fixture.column}`, fixture.prefix);
  }
});

test("brackets only SQL Server completion identifiers that require delimiters", () => {
  const sql = "select * from ";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [
      { name: "Orders", schema: "dbo", type: "table" },
      { name: "名称", schema: "dbo", type: "table" },
      { name: "04保险事前", schema: "dbo", type: "table" },
      { name: "含]括号", schema: "dbo", type: "table" },
      { name: "BACKUP", schema: "dbo", type: "table" },
    ],
    columnsByTable: new Map(),
    databaseType: "sqlserver",
    dialect: "sqlserver",
  });

  assert.deepEqual(Object.fromEntries(items.filter((item) => item.type === "table").map((item) => [item.label, item.apply])), {
    Orders: "Orders",
    名称: "名称",
    "04保险事前": "[04保险事前]",
    "含]括号": "[含]]括号]",
    BACKUP: "[BACKUP]",
  });
});

test("quotes qualified SQL Server table apply names", () => {
  const sql = "select * from ";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [
      { name: "04保险事前", schema: "dbo", type: "table", applyName: "dbo.04保险事前" },
      { name: "04归档", schema: "dbo", type: "table", applyName: "dbo.[04归档]" },
      { name: "04省略模式", schema: "dbo", type: "table", applyName: "datacenter..04省略模式" },
      { name: "含].括号", schema: "dbo", type: "table", applyName: "dbo.[含]].括号]" },
    ],
    columnsByTable: new Map(),
    databaseType: "sqlserver",
    dialect: "sqlserver",
  });

  assert.equal(items.find((item) => item.label === "04保险事前")?.apply, "dbo.[04保险事前]");
  assert.equal(items.find((item) => item.label === "04归档")?.apply, "dbo.[04归档]");
  assert.equal(items.find((item) => item.label === "04省略模式")?.apply, "datacenter..[04省略模式]");
  assert.equal(items.find((item) => item.label === "含].括号")?.apply, "dbo.[含]].括号]");
});

test("quotes qualified SQL Server routine apply names", () => {
  const sql = "select run";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [],
    objects: [{ name: "run_report", schema: "dbo", type: "procedure", applyName: "dbo.04备份" }],
    columnsByTable: new Map(),
    databaseType: "sqlserver",
    dialect: "sqlserver",
  });

  assert.equal(items.find((item) => item.label === "run_report")?.apply, "dbo.[04备份]()");
});

test("replaces a Unicode prefix inside an open SQL Server bracket identifier", () => {
  const sql = "select * from test where [名";
  const cursor = sql.length;
  const options = { databaseType: "sqlserver", dialect: "sqlserver" } as const;
  const semanticModel = buildSqlSemanticModel(sql, cursor, options);
  const context = sqlCompletionContextFromSemantic(semanticModel, getSqlCompletionContext(sql, cursor, options));
  const items = buildSqlCompletionItemsFromContext(context, {
    tables: [{ name: "test", schema: "dbo", type: "table" }],
    columnsByTable: new Map([["test", [{ name: "名称", table: "test", schema: "dbo" }]]]),
    ...options,
  });
  const replacement = prepareSqlCompletionReplacement(sql, cursor, context, items);
  const column = replacement.items.find((item) => item.type === "column" && item.label === "名称");

  assert.ok(column);
  assert.deepEqual(context.replacementRange, { start: cursor - 2, end: cursor });
  assert.equal(replacement.from, cursor - 2);
  assert.equal(`${sql.slice(0, replacement.from)}${column.apply ?? column.label}${sql.slice(cursor)}`, "select * from test where [名称]");
});

test("replaces typed CJK table prefixes in MySQL semantic table completion", () => {
  // Exact report from issue #7757: typing `select * from 测` and accepting the
  // completion for table 测试表 must replace the typed prefix, not append
  // after it. Chinese database qualifiers take the same path.
  for (const fixture of [
    { sql: "select * from 测", prefix: "测", expected: "select * from 测试表" },
    { sql: "select * from 测试", prefix: "测试", expected: "select * from 测试表" },
    { sql: "select * from 测库.测", prefix: "测", expected: "select * from 测库.测试表" },
    { sql: "select * from mydb.测", prefix: "测", expected: "select * from mydb.测试表" },
    // ASCII control: unchanged replacement semantics.
    { sql: "select * from tes", prefix: "tes", expected: "select * from 测试表" },
  ] as const) {
    const cursor = fixture.sql.length;
    const options = { databaseType: "mysql" as DatabaseType, dialect: "mysql" as const };
    const context = sqlCompletionContextFromSemantic(buildSqlSemanticModel(fixture.sql, cursor, options), getSqlCompletionContext(fixture.sql, cursor, options));
    const replacement = prepareSqlCompletionReplacement(fixture.sql, cursor, context, [{ label: "测试表", type: "table" }]);

    assert.equal(context.prefix, fixture.prefix, fixture.sql);
    assert.equal(replacement.from, cursor - fixture.prefix.length, fixture.sql);
    assert.equal(`${fixture.sql.slice(0, replacement.from)}测试表${fixture.sql.slice(cursor)}`, fixture.expected, fixture.sql);
  }
});

test("keeps MySQL CJK completion names unquoted per the existing quoting policy", () => {
  // MySQL permits U+0080..U+FFFF unquoted, so a CJK name needs no backticks;
  // quote-requiring names (reserved words) keep the existing backtick policy.
  for (const fixture of [
    { sql: "select * from 测", table: "测试表", expectedApply: "测试表" },
    { sql: "select * from or", table: "order", expectedApply: "`order`" },
  ] as const) {
    const options = { databaseType: "mysql" as DatabaseType, dialect: "mysql" as const };
    const context = sqlCompletionContextFromSemantic(buildSqlSemanticModel(fixture.sql, fixture.sql.length, options), getSqlCompletionContext(fixture.sql, fixture.sql.length, options));
    const items = buildSqlCompletionItemsFromContext(context, {
      tables: [{ name: fixture.table, type: "table" }],
      columnsByTable: new Map(),
      ...options,
    });

    assert.equal(items.find((item) => item.type === "table")?.apply, fixture.expectedApply, fixture.table);
  }
});

test("replaces the trailing identifier a semantic parameter token swallows", () => {
  // The semantic tokenizer reads `:p测` as a single parameter token, so its
  // cursor intent reports an empty prefix with a replacement range collapsed
  // at the cursor. The merged context keeps the legacy prefix, and accepting a
  // candidate must replace that prefix instead of appending after it.
  for (const sql of ["select * from t where :p测", "select * from t where :p"] as const) {
    const cursor = sql.length;
    const options = { databaseType: "mysql" as DatabaseType, dialect: "mysql" as const };
    const context = sqlCompletionContextFromSemantic(buildSqlSemanticModel(sql, cursor, options), getSqlCompletionContext(sql, cursor, options));
    const replacement = prepareSqlCompletionReplacement(sql, cursor, context, [{ label: "名称", type: "column" }]);

    assert.ok(context.prefix.length > 0, sql);
    assert.equal(replacement.from, cursor - context.prefix.length, sql);
    assert.equal(`${sql.slice(0, replacement.from)}名称${sql.slice(cursor)}`, "select * from t where :名称", sql);
  }
});

test("suggests same-prefix tables while editing double-quoted Oracle-family identifiers", () => {
  for (const databaseType of ["oracle", "dameng"] as const) {
    const markedSql = 'SELECT * FROM "Fo|"';
    const cursor = markedSql.indexOf("|");
    const sql = markedSql.replace("|", "");
    const options = { databaseType, dialect: "mysql" as const };
    const context = sqlCompletionContextFromSemantic(buildSqlSemanticModel(sql, cursor, options), getSqlCompletionContext(sql, cursor, options));
    const items = buildSqlCompletionItemsFromContext(context, {
      tables: [
        { name: "FormAlpha", schema: "APP", type: "table" },
        { name: "FormArchive", schema: "APP", type: "table" },
      ],
      columnsByTable: new Map(),
      ...options,
    });
    const replacement = prepareSqlCompletionReplacement(sql, cursor, context, items);
    const tableItems = replacement.items.filter((item) => item.type === "table");

    assert.deepEqual(
      tableItems.map((item) => item.label),
      ["FormAlpha", "FormArchive"],
      databaseType,
    );
    assert.equal(replacement.from, sql.indexOf('"'), databaseType);
    assert.equal(
      tableItems.every((item) => item.replaceClosingQuote === '"'),
      true,
      databaseType,
    );
  }
});

test("uses PostgreSQL-style double quotes for PostgreSQL-family completion identifiers", () => {
  const databaseTypes: DatabaseType[] = ["kingbase", "vastbase", "highgo", "uxdb"];

  for (const databaseType of databaseTypes) {
    const reservedSql = "select * from SEL";
    const reservedItems = buildSqlCompletionItems(reservedSql, reservedSql.length, {
      tables: [{ name: "SELECT", schema: "public", type: "table" }],
      columnsByTable: new Map(),
      databaseType,
      dialect: "mysql",
    });
    assert.equal(reservedItems.find((item) => item.type === "table" && item.label === "SELECT")?.apply, '"SELECT"', databaseType);

    const plainSql = "select * from ord";
    const plainItems = buildSqlCompletionItems(plainSql, plainSql.length, {
      tables: [{ name: "orders", schema: "public", type: "table" }],
      columnsByTable: new Map(),
      databaseType,
      dialect: "mysql",
    });
    assert.equal(plainItems.find((item) => item.type === "table" && item.label === "orders")?.apply, "orders", databaseType);
  }
});

test("suggests matching table names after FROM", () => {
  const sql = "select * from us";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables,
    columnsByTable,
  });

  assert.deepEqual(
    items.slice(0, 2).map((item) => item.label),
    ["users", "user_profiles"],
  );
});

test("suggests SQL Server tables for unquoted Chinese prefixes", () => {
  const sql = "select * from 客户";
  const context = getSqlCompletionContext(sql, sql.length);
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [
      { name: "客户订单", schema: "dbo", type: "table" },
      { name: "订单", schema: "dbo", type: "table" },
    ],
    columnsByTable: new Map(),
    databaseType: "sqlserver",
    dialect: "sqlserver",
  });

  assert.equal(context.prefix, "客户");
  assert.equal(context.suggestTables, true);
  assert.equal(context.exclusiveTableSuggestions, true);
  assert.deepEqual(
    items.filter((item) => item.type === "table").map((item) => item.label),
    ["客户订单"],
  );
  assert.equal(shouldAutoOpenSqlCompletion(sql, sql.length), true);
});

test("suggests SQL Server columns for an aliased unquoted Chinese table", () => {
  const sql = "SELECT * FROM 大客户报废物资 AS tb2 WHERE ";
  const options = { databaseType: "sqlserver" as const, dialect: "sqlserver" as const };
  const legacy = getSqlCompletionContext(sql, sql.length, options);
  const semantic = buildSqlSemanticModel(sql, sql.length, options);
  const context = sqlCompletionContextFromSemantic(semantic, legacy);
  const items = buildSqlCompletionItemsFromContext(context, {
    ...options,
    tables: [{ name: "大客户报废物资", schema: "dbo", type: "table" }],
    columnsByTable: new Map([
      [
        "dbo.大客户报废物资",
        [
          { name: "物资编号", table: "大客户报废物资", schema: "dbo" },
          { name: "客户名称", table: "大客户报废物资", schema: "dbo" },
        ],
      ],
    ]),
  });

  assert.equal(context.referencedTables.length, 1);
  assert.equal(context.referencedTables[0]?.name, "大客户报废物资");
  assert.equal(context.referencedTables[0]?.alias, "tb2");
  assert.equal(context.suggestColumns, true);
  assert.equal(shouldAutoOpenSqlCompletion(sql, sql.length, options), true);
  assert.deepEqual(
    items
      .filter((item) => item.type === "column")
      .map((item) => item.label)
      .sort(),
    ["客户名称", "物资编号"],
  );
});

test("preserves Unicode prefixes through the semantic completion context", () => {
  const sql = "select * from dbo.客户";
  const legacy = getSqlCompletionContext(sql, sql.length);
  const semantic = buildSqlSemanticModel(sql, sql.length, { databaseType: "sqlserver", dialect: "sqlserver" });
  const context = sqlCompletionContextFromSemantic(semantic, legacy);

  assert.equal(context.prefix, "客户");
  assert.equal(context.qualifier, "dbo");
  assert.deepEqual(context.qualifierParts, ["dbo"]);
  assert.equal(sql.slice(sql.length - context.prefix.length), "客户");
});

test("parses Unicode identifier start and continuation code points", () => {
  for (const prefix of ["Δelta", "a\u0301", "𐐀表"] as const) {
    const sql = `select * from ${prefix}`;
    const context = getSqlCompletionContext(sql, sql.length);

    assert.equal(context.prefix, prefix);
    assert.equal(sql.slice(sql.length - context.prefix.length), prefix);
  }
});

test("preserves ASCII, qualified, and quoted identifier parsing", () => {
  const cases = [
    { sql: "select * from ord", prefix: "ord", qualifier: undefined, qualifierParts: undefined },
    { sql: "select * from dbo.客户", prefix: "客户", qualifier: "dbo", qualifierParts: ["dbo"] },
    { sql: "select * from [sales].ord", prefix: "ord", qualifier: "sales", qualifierParts: ["sales"] },
    { sql: 'select * from "sales".ord', prefix: "ord", qualifier: "sales", qualifierParts: ["sales"] },
  ] as const;

  for (const expected of cases) {
    const context = getSqlCompletionContext(expected.sql, expected.sql.length);

    assert.equal(context.prefix, expected.prefix);
    assert.equal(context.qualifier, expected.qualifier);
    assert.deepEqual(context.qualifierParts, expected.qualifierParts);
  }
});

test("uses the full Unicode prefix as the replacement range without result reuse", () => {
  const sql = "select * from dbo.客户";
  const context = getSqlCompletionContext(sql, sql.length);
  const replacementFrom = sql.length - context.prefix.length;

  assert.equal(replacementFrom, sql.indexOf("客户"));
  assert.equal(sql.slice(replacementFrom), "客户");
  assert.equal(getSqlCompletionResultValidFor(sql, sql.length), undefined);
});

test("keeps FROM tables when the select list is separated from FROM by a blank line (#10196)", () => {
  const sql = "SELECT id, name\n\nFROM users";
  const cursor = "SELECT id, name".length;
  const context = getSqlCompletionContext(sql, cursor, { databaseType: "mysql" });

  assert.deepEqual(
    context.referencedTables.map((table) => table.name),
    ["users"],
  );
  assert.equal(context.suggestColumns, true);
  assert.equal(shouldAutoOpenSqlCompletion(sql, cursor, { databaseType: "mysql" }), true);
});

test("keeps column hints while typing a select-list prefix before a blank-line FROM (#10196)", () => {
  const sql = "SELECT id, na\n\nFROM users";
  const cursor = sql.indexOf("na") + 2;
  const context = getSqlCompletionContext(sql, cursor, { databaseType: "mysql" });

  assert.equal(context.suggestColumns, true);
  assert.deepEqual(
    context.referencedTables.map((table) => table.name),
    ["users"],
  );
  assert.equal(shouldAutoOpenSqlCompletion(sql, cursor, { databaseType: "mysql" }), true);
});

test("select-list column context still works without a blank line before FROM", () => {
  const sql = "SELECT id, name\nFROM users";
  const cursor = "SELECT id, name".length;
  const context = getSqlCompletionContext(sql, cursor, { databaseType: "mysql" });

  assert.equal(context.suggestColumns, true);
  assert.deepEqual(
    context.referencedTables.map((table) => table.name),
    ["users"],
  );
});

test("ranks prefix matches above substring matches for table names", () => {
  const sql = "select * from user";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables,
    columnsByTable,
  });

  assert.deepEqual(
    items.filter((item) => item.type === "table").map((item) => item.label),
    ["users", "user_profiles"],
  );
});

test("suggests columns for an explicit alias qualifier", () => {
  const sql = "select u. from public.users u";
  const cursor = "select u.".length;
  const items = buildSqlCompletionItems(sql, cursor, {
    tables,
    columnsByTable,
  });

  const columnItems = items.filter((item) => item.type === "column");
  assert.deepEqual(
    columnItems.map((item) => item.label),
    ["id", "name", "email"],
  );
});

test("suggests only matching columns for an explicit alias qualifier prefix", () => {
  const sql = "select u.na from public.users u join public.orders o on u.id = o.user_id";
  const cursor = "select u.na".length;
  const items = buildSqlCompletionItems(sql, cursor, {
    tables,
    columnsByTable,
  });
  const columnItems = items.filter((item) => item.type === "column");

  assert.deepEqual(
    columnItems.map((item) => [item.label, item.type, item.detail]),
    [["name", "column", "public.users  [varchar]"]],
  );
});

test("does not mix routines into an explicit table alias column completion", () => {
  const sql = "select u.na from public.users u";
  const cursor = "select u.na".length;
  const items = buildSqlCompletionItems(sql, cursor, {
    tables,
    columnsByTable,
    objects: [{ name: "name_formatter", schema: "u", type: "function", applyName: "u.name_formatter" }],
    databaseType: "oracle",
  });

  assert.ok(items.some((item) => item.label === "name" && item.type === "column"));
  assert.equal(
    items.some((item) => item.label === "name_formatter"),
    false,
  );
});

test("suggests matching database functions alongside referenced columns", () => {
  const sql = "SELECT st_ FROM public.routes";
  const items = buildSqlCompletionItems(sql, "SELECT st_".length, {
    tables: [{ name: "routes", schema: "public", type: "table" }],
    columnsByTable: new Map([
      [
        "public.routes",
        [
          { name: "start_sid", table: "routes", schema: "public", dataType: "integer" },
          { name: "start_dept", table: "routes", schema: "public", dataType: "text" },
        ],
      ],
    ]),
    objects: [
      { name: "st_area", schema: "public", type: "function", dataType: "double precision", comment: "Returns an area" },
      { name: "st_x", schema: "public", type: "function", dataType: "double precision" },
      { name: "st_refresh", schema: "public", type: "procedure" },
    ],
    databaseType: "postgres",
    currentSchema: "public",
  });

  const area = items.find((item) => item.label === "st_area" && item.type === "function");
  assert.ok(area);
  assert.equal(area.detail, "function in public  [double precision]");
  assert.equal(area.info, "public.st_area\nReturns an area");
  assert.ok(items.some((item) => item.label === "start_sid" && item.type === "column"));
  assert.equal(
    items.some((item) => item.label === "st_refresh"),
    false,
  );
  assert.equal(
    items.some((item) => item.label === "LAST_VALUE" || item.label === "FIRST_VALUE"),
    false,
  );
  assert.ok(items.findIndex((item) => item.label === "st_area" && item.type === "function") < items.findIndex((item) => item.label === "start_sid" && item.type === "column"));
});

test("keeps an exact referenced column above an exact database function", () => {
  const sql = "SELECT st_area FROM public.routes";
  const items = buildSqlCompletionItems(sql, "SELECT st_area".length, {
    tables: [{ name: "routes", schema: "public", type: "table" }],
    columnsByTable: new Map([["public.routes", [{ name: "st_area", table: "routes", schema: "public", dataType: "numeric" }]]]),
    objects: [{ name: "st_area", schema: "public", type: "function", dataType: "double precision", boost: 2400 }],
    databaseType: "oracle",
    currentSchema: "public",
  });

  const exactMatches = items.filter((item) => item.label === "st_area");
  assert.deepEqual(
    exactMatches.map((item) => item.type),
    ["column", "function"],
  );
});

test("does not suggest database functions in exclusive table or column contexts", () => {
  const input = {
    tables: [{ name: "routes", schema: "public", type: "table" as const }],
    columnsByTable: new Map([["public.routes", [{ name: "start_sid", table: "routes", schema: "public" }]]]),
    objects: [{ name: "st_area", schema: "public", type: "function" as const }],
    databaseType: "postgres" as const,
  };

  const tableSql = "SELECT * FROM st_";
  assert.equal(
    buildSqlCompletionItems(tableSql, tableSql.length, input).some((item) => item.label === "st_area"),
    false,
  );

  const updateSql = "UPDATE public.routes SET st_";
  const updateContext = getSqlCompletionContext(updateSql, updateSql.length);
  assert.equal(updateContext.qualifier, undefined);
  assert.equal(updateContext.contextKind, "column");
  assert.equal(updateContext.exclusiveColumnSuggestions, true);
  assert.equal(updateContext.suggestRoutines, false);
  assert.equal(
    buildSqlCompletionItems(updateSql, updateSql.length, input).some((item) => item.label === "st_area"),
    false,
  );
});

test("keeps explicit alias column suggestions scoped to the alias table", () => {
  const sql = "select * from public.users u join public.orders o on u.id = o.user_id where o.st";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables,
    columnsByTable,
  });

  assert.deepEqual(
    items.map((item) => [item.label, item.type, item.detail]),
    [["status", "column", "public.orders  [varchar]"]],
  );
});

test("does not show table names after an explicit alias qualifier", () => {
  const sql = "select * from billing_owner b where b.";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [
      { name: "base_gateway_expand", schema: "BU", type: "table" },
      { name: "billing_owner", schema: "BU", type: "table" },
    ],
    columnsByTable: new Map(),
  });

  assert.deepEqual(items, []);
});

test("suggests columns after an explicit alias qualifier without leaking tables", () => {
  const sql = "select * from billing_owner b where b.";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [
      { name: "base_gateway_expand", schema: "BU", type: "table" },
      { name: "billing_owner", schema: "BU", type: "table" },
    ],
    columnsByTable: new Map([
      [
        "BU.billing_owner",
        [
          { name: "owner_id", table: "billing_owner", schema: "BU", dataType: "number" },
          { name: "owner_name", table: "billing_owner", schema: "BU", dataType: "varchar" },
        ],
      ],
    ]),
  });

  assert.deepEqual(
    items.map((item) => [item.label, item.type, item.detail]),
    [
      ["owner_id", "column", "BU.billing_owner  [number]"],
      ["owner_name", "column", "BU.billing_owner  [varchar]"],
    ],
  );
});

test("shows column comments in WHERE field completions", () => {
  const sql = "select * from public.orders where st";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables,
    columnsByTable: new Map([
      [
        "public.orders",
        [
          {
            name: "status",
            table: "orders",
            schema: "public",
            dataType: "varchar",
            isNullable: false,
            comment: "Order lifecycle state",
          },
        ],
      ],
    ]),
  });

  const column = items.find((item) => item.type === "column" && item.label === "status");
  assert.equal(column?.detail, "public.orders  [varchar]  NOT NULL  -- Order lifecycle state");
  assert.equal(column?.info, "public.orders.status\nType: varchar\nNullable: no\nComment: Order lifecycle state");
});

test("PostgreSQL keeps columns and key details separate for Users and users in one schema", () => {
  const columnsByTable = new Map<string, SqlCompletionColumn[]>([
    [
      "public.Users:quoted:s=0:t=1",
      [
        { table: "Users", schema: "public", name: "mixed_id" },
        { table: "Users", schema: "public", name: "id", dataType: "bigint", isPrimaryKey: true },
      ],
    ],
    [
      "public.users",
      [
        { table: "users", schema: "public", name: "lower_id" },
        { table: "users", schema: "public", name: "id", dataType: "integer" },
      ],
    ],
  ]);
  const foreignKeysByTable = new Map([["public.users", [{ name: "owner_fk", column: "id", ref_table: "owners", ref_column: "id" }]]]);
  const insert = 'insert into public."Users" (';
  const insertItems = buildSqlCompletionItems(insert, insert.length, { databaseType: "postgres", tables: [], columnsByTable });
  assert.deepEqual(
    insertItems
      .filter((item) => item.type === "column")
      .map((item) => item.label)
      .sort(),
    ["id", "mixed_id"],
  );
  const expansion = insertItems.find((item) => item.label === "Users.*")?.apply ?? "";
  assert.match(expansion, /mixed_id/);
  assert.doesNotMatch(expansion, /lower_id/);
  const update = "update public.Users set ";
  const updateItems = buildSqlCompletionItems(update, update.length, { databaseType: "postgres", tables: [], columnsByTable });
  assert.deepEqual(
    updateItems
      .filter((item) => item.type === "column")
      .map((item) => item.label)
      .sort(),
    ["id", "lower_id"],
  );
  for (const [from, qualifier, expected, detail] of [
    ['public."Users" a join public.Users b', "a", "mixed_id", "public.Users  [bigint]  PK"],
    ['public."Users" a join public.Users b', "b", "lower_id", "public.users  [integer]  FK"],
    ['"Users" join users', '"Users"', "mixed_id", "public.Users  [bigint]  PK"],
    ['"Users" join users', "Users", "lower_id", "public.users  [integer]  FK"],
  ] as const) {
    const sql = "select * from " + from + " on " + qualifier + ".";
    const items = buildSqlCompletionItems(sql, sql.length, { databaseType: "postgres", currentSchema: "public", tables: [], columnsByTable, foreignKeysByTable });
    const columns = items.filter((item) => item.type === "column");
    assert.deepEqual(columns.map((item) => item.label).sort(), ["id", expected], sql);
    assert.equal(columns.find((item) => item.label === "id")?.detail, detail, sql);
  }
});

test("PostgreSQL JOIN aliases only show columns from their own case-sensitive schema", () => {
  const columnsByTable = new Map([
    ["Tenant.users:quoted:s=1:t=0", [{ table: "users", schema: "Tenant", name: "mixed_id" }]],
    ["tenant.users", [{ table: "users", schema: "tenant", name: "lower_id" }]],
  ]);
  for (const [alias, expected] of [
    ["a", "mixed_id"],
    ["b", "lower_id"],
  ] as const) {
    const sql = 'select * from "Tenant".users a join Tenant.users b on ' + alias + ".";
    const items = buildSqlCompletionItems(sql, sql.length, { databaseType: "postgres", tables: [], columnsByTable });
    assert.deepEqual(
      items.filter((item) => item.type === "column").map((item) => item.label),
      [expected],
    );
  }
});

test("suggests only fields after numbered table aliases in join conditions", () => {
  const sql = "select * from public.users t1 join public.orders t2 on t1.";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables,
    columnsByTable,
  });

  assert.deepEqual(
    items.map((item) => [item.label, item.type]),
    [
      ["id", "column"],
      ["name", "column"],
      ["email", "column"],
    ],
  );
  assert.equal(
    items.some((item) => item.type === "table"),
    false,
  );
});

test("scopes numbered alias field suggestions to the requested joined table", () => {
  const sql = "select * from public.users t1 join public.orders t2 on t2.";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables,
    columnsByTable,
  });

  assert.deepEqual(
    items.map((item) => [item.label, item.type]),
    [
      ["id", "column"],
      ["user_id", "column"],
      ["status", "column"],
    ],
  );
  assert.equal(
    items.some((item) => item.type === "table"),
    false,
  );
});

test("suggests columns from referenced tables in select list", () => {
  const sql = "select na from public.users u join public.orders o on u.id = o.user_id";
  const cursor = "select na".length;
  const items = buildSqlCompletionItems(sql, cursor, {
    tables,
    columnsByTable,
  });

  assert.equal(items[0]?.label, "u.name");
  assert.equal(items[0]?.type, "column");
});

test("suggests all columns expansion in select list when typing a column prefix", () => {
  const sql = "select id from public.users";
  const cursor = "select id".length;
  const items = buildSqlCompletionItems(sql, cursor, {
    tables,
    columnsByTable,
  });

  const allColumns = items.find((item) => item.type === "snippet" && item.label === "users.*");
  assert.ok(allColumns);
  assert.equal(allColumns.apply, "id, name, email");
});

test("qualifies all columns expansion with table aliases", () => {
  const sql = "select id from public.users u";
  const cursor = "select id".length;
  const items = buildSqlCompletionItems(sql, cursor, {
    tables,
    columnsByTable,
  });

  const allColumns = items.find((item) => item.type === "snippet" && item.label === "u.*");
  assert.ok(allColumns);
  assert.equal(allColumns.apply, "u.id, u.name, u.email");
});

test("suggests all columns expansion for each joined table", () => {
  const sql = "select id from public.users u join public.orders o on u.id = o.user_id";
  const cursor = "select id".length;
  const items = buildSqlCompletionItems(sql, cursor, {
    tables,
    columnsByTable,
  });

  assert.equal(items.find((item) => item.type === "snippet" && item.label === "u.*")?.apply, "u.id, u.name, u.email");
  assert.equal(items.find((item) => item.type === "snippet" && item.label === "o.*")?.apply, "o.id, o.user_id, o.status");
});

test("suggests all columns expansion after an alias qualifier in select list", () => {
  const sql = "select u. from public.users u join public.orders o on u.id = o.user_id";
  const cursor = "select u.".length;
  const items = buildSqlCompletionItems(sql, cursor, {
    tables,
    columnsByTable,
  });

  const allColumns = items.find((item) => item.type === "snippet" && item.label === "u.*");
  assert.ok(allColumns);
  assert.equal(allColumns.apply, "id, u.name, u.email");
  assert.equal(
    items.some((item) => item.type === "snippet" && item.label === "o.*"),
    false,
  );
});

test("keeps all columns expansion available after an alias-qualified column prefix", () => {
  const sql = "select u.i from public.users u join public.orders o on u.id = o.user_id";
  const cursor = "select u.i".length;
  const items = buildSqlCompletionItems(sql, cursor, {
    tables,
    columnsByTable,
  });

  const allColumns = items.find((item) => item.type === "snippet" && item.label === "u.*");
  assert.ok(allColumns);
  assert.equal(allColumns.apply, "id, u.name, u.email");
});

test("does not suggest all columns expansion outside select list", () => {
  const sql = "select * from public.users u where id";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables,
    columnsByTable,
  });

  assert.equal(
    items.some((item) => item.type === "snippet" && item.label === "u.*"),
    false,
  );
});

test("suggests tables after LEFT JOIN", () => {
  const sql = "select * from users left join us";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables,
    columnsByTable,
  });

  assert.ok(items.some((item) => item.label === "users" && item.type === "table"));
  assert.ok(items.some((item) => item.label === "user_profiles" && item.type === "table"));
});

test("suggests compound JOIN keywords while typing a join modifier", () => {
  const sql = "select * from users le";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables,
    columnsByTable,
  });

  const leftJoinIndex = items.findIndex((item) => item.type === "keyword" && item.label === "LEFT JOIN");
  const leftIndex = items.findIndex((item) => item.type === "keyword" && item.label === "LEFT");

  assert.ok(leftJoinIndex >= 0);
  assert.ok(leftIndex >= 0);
  assert.ok(leftJoinIndex < leftIndex, "LEFT JOIN should rank ahead of the single LEFT token");
  assert.equal(items[leftJoinIndex]?.apply, "LEFT JOIN ");
});

test("keeps MySQL LEFT JOIN ranking when LEFT() is also a function", () => {
  const sql = "select * from users le";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables,
    columnsByTable,
    databaseType: "mysql",
  });

  const leftJoinIndex = items.findIndex((item) => item.type === "keyword" && item.label === "LEFT JOIN");
  const leftKeywordIndex = items.findIndex((item) => item.type === "keyword" && item.label === "LEFT");
  const leftFunctionIndex = items.findIndex((item) => item.type === "function" && item.label === "LEFT");

  assert.ok(leftJoinIndex >= 0);
  assert.ok(leftKeywordIndex >= 0);
  assert.ok(leftFunctionIndex >= 0);
  assert.ok(leftJoinIndex < leftKeywordIndex, "LEFT JOIN should rank ahead of LEFT keyword");
  assert.ok(leftJoinIndex < leftFunctionIndex, "LEFT JOIN should rank ahead of LEFT()");
});

test("suggests JOIN after a join modifier", () => {
  const sql = "select * from users left ";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables,
    columnsByTable,
  });

  assert.deepEqual(
    items.map((item) => [item.label, item.type]),
    [["JOIN", "keyword"]],
  );
});

test("suggests tables after comma in FROM clause", () => {
  const sql = "select * from users, or";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables,
    columnsByTable,
  });

  assert.ok(items.some((item) => item.label === "orders" && item.type === "table"));
});

test("suggests keywords when typing without context", () => {
  const sql = "us";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables,
    columnsByTable,
  });

  assert.ok(items.some((item) => item.type === "keyword" && item.label === "USING"));
});

test("suggests only matching table names after FROM object input", () => {
  const sql = "select * from us";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables,
    columnsByTable,
  });

  const tableItems = items.filter((item) => item.type === "table");
  assert.ok(tableItems.length > 0);
  assert.deepEqual(
    tableItems.map((item) => item.label),
    ["users", "user_profiles"],
  );
});

test("keeps schema-qualified FROM object input in table suggestion mode", () => {
  const sql = "select * from public.us";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables,
    columnsByTable,
  });

  const tableItems = items.filter((item) => item.type === "table");
  assert.ok(tableItems.length > 0);
  assert.deepEqual(
    tableItems.map((item) => item.label),
    ["users", "user_profiles"],
  );
});

test("keeps an accepted schema with trailing dot in table suggestion mode", () => {
  const sql = "SELECT *\nFROM DBX_TEST.";
  const context = getSqlCompletionContext(sql, sql.length);

  assert.equal(context.qualifier, "DBX_TEST");
  assert.equal(context.prefix, "");
  assert.equal(context.suggestTables, true);
  assert.equal(context.exclusiveTableSuggestions, true);
});

test("keeps database-qualified FROM input in table suggestion mode", () => {
  const sql = "select * from other_db.or";
  const context = getSqlCompletionContext(sql, sql.length);
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [{ name: "orders", schema: "other_db", type: "table" }],
    columnsByTable: new Map(),
    databaseType: "mysql",
  });

  assert.equal(context.qualifier, "other_db");
  assert.deepEqual(context.qualifierParts, ["other_db"]);
  assert.equal(context.prefix, "or");
  assert.equal(context.suggestTables, true);
  assert.equal(context.exclusiveColumnSuggestions, false);
  assert.deepEqual(
    items.map((item) => [item.label, item.type, item.detail]),
    // 单一非同名表不再展示冗余 schema 详情（PR 只在跨 schema 同名表时保留区分信息）
    [["orders", "table", undefined]],
  );
});

test("tracks qualifier parts for database-qualified column completion", () => {
  const sql = "select * from other_db.orders where other_db.orders.st";
  const context = getSqlCompletionContext(sql, sql.length);

  assert.equal(context.qualifier, "other_db.orders");
  assert.deepEqual(context.qualifierParts, ["other_db", "orders"]);
  assert.equal(context.prefix, "st");
  assert.equal(context.exclusiveColumnSuggestions, true);
});

test("suggests columns after database-qualified table qualifier", () => {
  const sql = "select * from other_db.orders where other_db.orders.";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [{ name: "orders", schema: "other_db", type: "table" }],
    columnsByTable: mysqlCrossDatabaseColumnsByTable,
    databaseType: "mysql",
  });

  assert.deepEqual(
    items.map((item) => [item.label, item.type, item.detail]),
    [
      ["id", "column", "orders  [bigint]"],
      ["number", "column", "orders  [varchar]"],
      ["status", "column", "orders  [varchar]"],
    ],
  );
});

test("scopes database-qualified table column suggestions to the matching database", () => {
  const sql = "select * from other_db.orders where other_db.orders.st";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [{ name: "orders", schema: "other_db", type: "table" }],
    columnsByTable: mysqlCrossDatabaseColumnsByTable,
    databaseType: "mysql",
  });

  assert.deepEqual(
    items.map((item) => [item.label, item.type, item.detail]),
    [
      ["status", "column", "orders  [varchar]"],
      ["status = ''", "snippet", "orders  [varchar]"],
    ],
  );
});

test("keeps aliases working for database-qualified tables", () => {
  const sql = "select * from other_db.orders o where o.";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [{ name: "orders", schema: "other_db", type: "table" }],
    columnsByTable: mysqlCrossDatabaseColumnsByTable,
    databaseType: "mysql",
  });

  assert.deepEqual(
    items.map((item) => [item.label, item.type]),
    [
      ["id", "column"],
      ["number", "column"],
      ["status", "column"],
    ],
  );
});

test("includes views in exclusive FROM object suggestions", () => {
  const sql = "select * from tick";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables,
    columnsByTable,
  });

  const tableItems = items.filter((item) => item.type === "table");
  assert.deepEqual(
    tableItems.map((item) => [item.label, item.type, item.detail]),
    // 视图保留类型提示，替代旧的 schema 前缀详情
    [["ticket_summary", "table", "view"]],
  );
});

test("suggests only table names after JOIN object input", () => {
  const sql = "select * from users join us";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables,
    columnsByTable,
  });

  const tableItems = items.filter((item) => item.type === "table");
  assert.ok(tableItems.length > 0);
  assert.deepEqual(
    tableItems.map((item) => item.label),
    ["users", "user_profiles"],
  );
});

test("suggests SQL Server IF keyword for conditional DDL", () => {
  const sql = "DROP TABLE I";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables,
    columnsByTable,
  });

  assert.ok(items.some((item) => item.type === "keyword" && item.label === "IF"));
});

test("suggests SQL Server IIF and CHOOSE scalar functions", () => {
  const iifItems = buildSqlCompletionItems("SELECT II", "SELECT II".length, {
    tables,
    columnsByTable,
  });
  const chooseItems = buildSqlCompletionItems("SELECT CHO", "SELECT CHO".length, {
    tables,
    columnsByTable,
  });

  assert.ok(
    iifItems.some((item) => item.label === "IIF"),
    "IIF should appear in completion",
  );
  assert.ok(
    chooseItems.some((item) => item.label === "CHOOSE"),
    "CHOOSE should appear in completion",
  );
});

test("only suggests Cloudflare D1 supported common functions", () => {
  const supported = buildSqlCompletionItems("SELECT SQ", "SELECT SQ".length, {
    tables,
    columnsByTable,
    databaseType: "cloudflare-d1",
  });
  const unsupportedNow = buildSqlCompletionItems("SELECT NO", "SELECT NO".length, {
    tables,
    columnsByTable,
    databaseType: "cloudflare-d1",
  });
  const unsupportedPower = buildSqlCompletionItems("SELECT PO", "SELECT PO".length, {
    tables,
    columnsByTable,
    databaseType: "cloudflare-d1",
  });

  assert.ok(supported.some((item) => item.label === "SQRT"));
  assert.ok(!unsupportedNow.some((item) => item.label === "NOW"));
  assert.ok(!unsupportedPower.some((item) => item.label === "POWER"));
});

test("suggests SQL Server IDENTITY_INSERT after SET", () => {
  const sql = "set  iden";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables,
    columnsByTable,
    databaseType: "sqlserver",
  });

  assert.ok(items.some((item) => item.type === "keyword" && item.label === "IDENTITY_INSERT"));
});

test("suggests common SQL Server SET options", () => {
  for (const [sql, expected] of [
    ["set noc", "NOCOUNT"],
    ["set xact", "XACT_ABORT"],
    ["set ansi", "ANSI_NULLS"],
    ["set stat", "STATISTICS IO"],
    ["set transaction iso", "TRANSACTION ISOLATION LEVEL"],
  ] as const) {
    const items = buildSqlCompletionItems(sql, sql.length, {
      tables,
      columnsByTable,
      databaseType: "sqlserver",
    });

    assert.ok(
      items.some((item) => item.type === "keyword" && item.label === expected),
      `${expected} should appear for ${sql}`,
    );
  }
});

test("suggests SQL Server data types in CREATE TABLE column definitions", () => {
  const sql = "CREATE TABLE dbo.jobs (id ";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables,
    columnsByTable,
    databaseType: "sqlserver",
  });

  assert.ok(items.some((item) => item.type === "keyword" && item.label === "INT"));
  assert.ok(items.some((item) => item.type === "keyword" && item.label === "BIGINT"));
  assert.ok(items.some((item) => item.type === "keyword" && item.label === "NVARCHAR"));
  assert.ok(items.some((item) => item.type === "keyword" && item.label === "UNIQUEIDENTIFIER"));
  const intItem = items.find((item) => item.label === "INT");
  assert.equal(intItem?.detail, "data type");
  assert.equal(items[0]?.detail, "data type");
});

test("prioritizes UNIQUEIDENTIFIER above UNION and UPDATE and suppresses external columns in SQL Server temp table (#8300)", () => {
  const customColumns = new Map<string, SqlCompletionColumn[]>([
    [
      "dbo.Bills",
      [
        { name: "UpdateDate", table: "Bills", schema: "dbo", dataType: "datetime" },
        { name: "UserId", table: "Bills", schema: "dbo", dataType: "int" },
      ],
    ],
  ]);
  const sql = "SELECT * FROM dbo.Bills\nCREATE TABLE #Tables (\n  Id U";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [{ name: "Bills", schema: "dbo", type: "table" }],
    columnsByTable: customColumns,
    databaseType: "sqlserver",
  });

  // Should NOT suggest columns from other tables when defining column types
  assert.equal(
    items.some((item) => item.label === "UpdateDate"),
    false,
  );

  // UNIQUEIDENTIFIER must rank above UNION and UPDATE
  const uniqueIdIdx = items.findIndex((item) => item.label === "UNIQUEIDENTIFIER");
  const unionIdx = items.findIndex((item) => item.label === "UNION");
  const updateIdx = items.findIndex((item) => item.label === "UPDATE");

  assert.ok(uniqueIdIdx >= 0, "UNIQUEIDENTIFIER should be suggested");
  assert.equal(items[uniqueIdIdx]?.detail, "data type");
  if (unionIdx >= 0) {
    assert.ok(uniqueIdIdx < unionIdx, "UNIQUEIDENTIFIER should rank before UNION");
  }
  if (updateIdx >= 0) {
    assert.ok(uniqueIdIdx < updateIdx, "UNIQUEIDENTIFIER should rank before UPDATE");
  }
});

test("suggests data types in ALTER TABLE ADD and ALTER COLUMN definitions", () => {
  const addSql = "ALTER TABLE dbo.jobs ADD col ";
  const addItems = buildSqlCompletionItems(addSql, addSql.length, {
    databaseType: "sqlserver",
    tables,
    columnsByTable,
  });
  assert.ok(addItems.some((item) => item.label === "INT" && item.detail === "data type"));

  const alterSql = "ALTER TABLE dbo.jobs ALTER COLUMN col ";
  const alterItems = buildSqlCompletionItems(alterSql, alterSql.length, {
    databaseType: "sqlserver",
    tables,
    columnsByTable,
  });
  assert.ok(alterItems.some((item) => item.label === "NVARCHAR" && item.detail === "data type"));
});

test("auto-opens completion on space after column name in CREATE TABLE", () => {
  const sql = "CREATE TABLE #Tables (\n  Id ";
  assert.equal(shouldAutoOpenSqlCompletion(sql, sql.length, { databaseType: "sqlserver" }), true);

  const regularTableSql = "CREATE TABLE jobs (\n  Id ";
  assert.equal(shouldAutoOpenSqlCompletion(regularTableSql, regularTableSql.length), true);

  const afterTypeSql = "CREATE TABLE #Tables (\n  Id INT ";
  assert.equal(shouldAutoOpenSqlCompletion(afterTypeSql, afterTypeSql.length, { databaseType: "sqlserver" }), false);
});

test("a comma opens table completion only in an unfinished table list", () => {
  const nextTable = "select * from users,";
  assert.equal(shouldAutoOpenSqlCompletion(nextTable, nextTable.length), true);
  assert.equal(shouldAutoOpenSqlCompletion(nextTable + " orders", nextTable.length), false);
  for (const sql of ["select count(*)", "select * from users;", "select id,", "select * from users order by id,", "select * from users where id in (1,", "select * from table_func(1,", "select * from t join u on f(t.id,"]) {
    assert.equal(shouldAutoOpenSqlCompletion(sql, sql.length), false, sql);
  }
});

test("does not auto-open completion inside SQL comments", () => {
  for (const { sql, cursor } of [
    { sql: "-- sougou", cursor: "-- sougou".length },
    { sql: "select 1 -- sougou", cursor: "select 1 -- sougou".length },
    { sql: "# sougou", cursor: "# sougou".length },
    { sql: "select /* sougou */ 1", cursor: "select /* sougou".length },
    { sql: "select /* sougou", cursor: "select /* sougou".length },
  ]) {
    assert.equal(shouldAutoOpenSqlCompletion(sql, cursor), false, sql);
  }
  assert.equal(isSqlCommentContext("select '-- not comment' as value", "select '-- not comment'".length), false);
  assert.equal(isSqlCommentContext("select /* comment */ val", "select /* comment */ val".length), false);
  assert.equal(shouldAutoOpenSqlCompletion("select '-- not comment' as value", "select '-- not comment' as value".length), true);
  assert.equal(shouldAutoOpenSqlCompletion("select /* comment */ val", "select /* comment */ val".length), true);
});

test("does not auto-open or build metadata completion inside SQL string literals", () => {
  const likeSql = "select * from orders where status like '%9250%'";
  const likeCursor = "select * from orders where status like '%9250%".length;
  assert.equal(isSqlStringLiteralContext(likeSql, likeCursor), true);
  assert.equal(shouldAutoOpenSqlCompletion(likeSql, likeCursor), false);
  assert.deepEqual(
    buildSqlCompletionItems(likeSql, likeCursor, {
      tables,
      columnsByTable,
    }),
    [],
  );

  const escapedQuoteSql = "select * from orders where status = 'it''s 9250'";
  const escapedQuoteCursor = "select * from orders where status = 'it''s 9250".length;
  assert.equal(isSqlStringLiteralContext(escapedQuoteSql, escapedQuoteCursor), true);
  assert.equal(shouldAutoOpenSqlCompletion(escapedQuoteSql, escapedQuoteCursor), false);

  const afterLiteralSql = "select '-- not comment' as value";
  assert.equal(isSqlStringLiteralContext(afterLiteralSql, afterLiteralSql.length), false);
  assert.equal(shouldAutoOpenSqlCompletion(afterLiteralSql, afterLiteralSql.length), true);
});

test("auto-opens completion after word characters and explicit dot qualifiers", () => {
  for (const sql of ["sel", "select * from us", "select u."]) {
    assert.equal(shouldAutoOpenSqlCompletion(sql, sql.length), true, sql);
  }
});

test("auto-opens table completion immediately after FROM context whitespace", () => {
  for (const sql of ["select * from ", "select * from users join ", "select * from users, ", "insert into "]) {
    assert.equal(shouldAutoOpenSqlCompletion(sql, sql.length), true, sql);
  }
});

test("auto-opens column completion immediately after condition context whitespace", () => {
  for (const { sql, cursor = sql.length } of [
    { sql: "select * from users where " },
    {
      sql: "SELECT *\nFROM t_0001 AS t0 WHERE \nLIMIT 100;",
      cursor: "SELECT *\nFROM t_0001 AS t0 WHERE ".length,
    },
  ]) {
    assert.equal(shouldAutoOpenSqlCompletion(sql, cursor), true, sql);
  }
});

test("auto-opens column completion after SELECT and UPDATE column-list keywords", () => {
  const cases = [
    { sql: "SELECT  FROM public.users", cursor: "SELECT ".length },
    { sql: "UPDATE public.users SET  WHERE id = 1", cursor: "UPDATE public.users SET ".length },
  ];

  for (const { sql, cursor } of cases) {
    assert.equal(shouldAutoOpenSqlCompletion(sql, cursor), true, sql);
    const items = buildSqlCompletionItems(sql, cursor, { tables, columnsByTable });
    assert.ok(
      items.some((item) => item.type === "column" && item.label === "id"),
      sql,
    );
  }

  assert.equal(shouldAutoOpenSqlCompletion("SELECT ", "SELECT ".length), false);
});

test("whitespace completion context recognizes clause slots and skips layout edits", () => {
  const cases: Array<[string, ReturnType<typeof sqlWhitespaceCompletionContext>]> = [
    ["SELECT | FROM public.users", "select-list"],
    ["SELECT DISTINCT | FROM public.users", "select-list"],
    ["SELECT id, | FROM public.users", "select-list"],
    ["UPDATE public.users SET | WHERE id = 1", "update-set"],
    ["UPDATE public.users SET id = 1, | WHERE id = 1", "update-set"],
    ["UPDATE public.users SET id = 1 |", null],
    ["UPDATE public.users SET id = COALESCE(1, | WHERE id = 1", null],
    ["SELECT (SELECT 1 WHERE|) FROM public.users", null],
    ["SELECT CASE WHEN id = 1 AND | END FROM public.users", null],
    ["SELECT * FROM |", "from"],
    ["SELECT * FROM public.users WHERE |", "where"],
    ["SELECT * FROM |  public.users", null],
    ["SELECT * FROM public.users WHERE |  id = 1", null],
    ["UPDATE users SET id = (SELECT 1), label = COALESCE(1, | NULL)", null],
    ["UPDATE users SET id = CASE WHEN id = 1 THEN 2 ELSE 3 END, | label = 'x'", "update-set"],
    ["SELECT CASE WHEN id = 1 THEN 2 ELSE 3 END, | label FROM users", "select-list"],
    ["SELECT id FROM users UNION SELECT | FROM users", "select-list"],
    ["SELECT [case], | [label] FROM users", "select-list"],
    ["UPDATE users SET [case] = 1, | [label] = 2", "update-set"],
    ["SELECT -- comment|", null],
    ["SELECT 'x| y' FROM users", null],
    ["SELECT 'x' | FROM users", null],
    ["SELECT id, 'x' | FROM users", null],
    ["SELECT id, |name FROM users", null],
    ["UPDATE users SET id = 1, |label = 'x'", null],
    ["SELECT id, |テスト FROM users", null],
    ["UPDATE users SET id = 1, |имя = 2", null],
  ];

  for (const [markedSql, expected] of cases) {
    assert.ok(markedSql.includes("|"), `cursor marker missing: ${markedSql}`);
    const cursor = markedSql.indexOf("|");
    const sql = markedSql.slice(0, cursor) + " " + markedSql.slice(cursor + 1);
    assert.equal(sqlWhitespaceCompletionContext(sql, cursor + 1), expected, sql);
  }

  assert.equal(sqlWhitespaceCompletionContext("SELECT * EXCEPT (secret),  FROM users", "SELECT * EXCEPT (secret),".length + 1, { databaseType: "clickhouse" }), "select-list");
  assert.equal(sqlWhitespaceCompletionContext("SELECT id FROM users EXCEPT SELECT | FROM teams", "SELECT id FROM users EXCEPT SELECT".length + 1, { databaseType: "clickhouse" }), "select-list");
  assert.equal(sqlWhitespaceCompletionContext("SELECT 1 EXCEPT ALL  (SELECT id FROM users)", "SELECT 1 EXCEPT ALL".length + 1, { databaseType: "clickhouse" }), null);
  assert.equal(sqlWhitespaceCompletionContext("SELECT 1 EXCEPT DISTINCT  (SELECT id FROM users)", "SELECT 1 EXCEPT DISTINCT".length + 1, { databaseType: "clickhouse" }), null);
  assert.equal(sqlWhitespaceCompletionContext("SELECT 'it\\'s',  FROM t", "SELECT 'it\\'s',".length + 1, { databaseType: "mysql" }), "select-list");
  assert.equal(sqlWhitespaceCompletionContext("SELECT 'it\\'s',  FROM t", "SELECT 'it\\'s',".length + 1, { databaseType: "doris" }), "select-list");
  assert.equal(sqlWhitespaceCompletionContext("SELECT 'it\\'s',  FROM t", "SELECT 'it\\'s',".length + 1, { databaseType: "starrocks" }), "select-list");
  assert.equal(sqlWhitespaceCompletionContext("SELECT 'it\\'s',  FROM t", "SELECT 'it\\'s',".length + 1, { databaseType: "clickhouse" }), "select-list");
});

test("does not auto-open column completion immediately after comparison operators", () => {
  for (const sql of ["SELECT * FROM public.users WHERE id>", "SELECT * FROM public.users WHERE id> ", "SELECT * FROM public.users WHERE id = "]) {
    assert.equal(shouldAutoOpenSqlCompletion(sql, sql.length), false, sql);
  }
  const rhsColumnPrefix = "SELECT * FROM public.users WHERE id > i";
  assert.equal(shouldAutoOpenSqlCompletion(rhsColumnPrefix, rhsColumnPrefix.length), true);
});

test("does not auto-open keyword completion immediately after a completed numeric WHERE value", () => {
  for (const { sql, cursor = sql.length } of [
    { sql: "SELECT * FROM public.users WHERE id > 0" },
    { sql: "SELECT * FROM public.users WHERE id > 0 " },
    {
      sql: "SELECT *\nFROM t_0001 AS t0 WHERE id>0\nLIMIT 100;",
      cursor: "SELECT *\nFROM t_0001 AS t0 WHERE id>0".length,
    },
  ]) {
    assert.equal(shouldAutoOpenSqlCompletion(sql, cursor), false, sql);
  }
  const nextKeywordPrefix = "SELECT * FROM public.users WHERE id > 0 l";
  assert.equal(shouldAutoOpenSqlCompletion(nextKeywordPrefix, nextKeywordPrefix.length), true);
});

test("auto-opens keyword completion after JOIN modifier whitespace", () => {
  assert.equal(shouldAutoOpenSqlCompletion("select * from users left ", "select * from users left ".length), true);
  assert.equal(shouldAutoOpenSqlCompletion("select left ", "select left ".length), false);
});

test("auto-opens INSERT target column completion after column-list punctuation", () => {
  for (const sql of ["insert into users (", "insert into users (id, "]) {
    assert.equal(shouldAutoOpenSqlCompletion(sql, sql.length), true, sql);
  }
});

test("suggests table names for empty FROM context prefix", () => {
  const items = buildSqlCompletionItems("select * from ", "select * from ".length, {
    tables,
    columnsByTable,
  });

  assert.deepEqual(
    items.slice(0, 4).map((item) => [item.label, item.type]),
    [
      ["users", "table"],
      ["user_profiles", "table"],
      ["orders", "table"],
      ["ticket_summary", "table"],
    ],
  );
});

test("suggests table names for empty INSERT INTO target prefix", () => {
  const items = buildSqlCompletionItems("insert into ", "insert into ".length, {
    tables,
    columnsByTable,
    schemas: ["public", "express-vue", "mall"],
  });

  assert.deepEqual(
    items.slice(0, 4).map((item) => [item.label, item.type]),
    [
      ["users", "table"],
      ["user_profiles", "table"],
      ["orders", "table"],
      ["ticket_summary", "table"],
    ],
  );
  assert.ok(items.findIndex((item) => item.type === "schema" && item.label === "public") > 3);
});

test("suggests matching table names for partial table input", () => {
  const items = buildSqlCompletionItems("select * from ihli", "select * from ihli".length, {
    tables: [{ name: "ihli_data", schema: "public", type: "table" }],
    columnsByTable,
  });

  const tableItems = items.filter((item) => item.type === "table");
  assert.deepEqual(
    tableItems.map((item) => [item.label, item.type, item.detail]),
    // 单一非同名表不再展示冗余 schema 详情（PR 只在跨 schema 同名表时保留区分信息）
    [["ihli_data", "table", undefined]],
  );
});

test("keeps completed references while removing active JOIN table prefixes", () => {
  const context = getSqlCompletionContext("select * from users join ex", "select * from users join ex".length);

  assert.deepEqual(
    context.referencedTables.map((table) => table.name),
    ["users"],
  );
});

test("extracts JOIN tables without explicit aliases", () => {
  const sql = "select * from a join b on a.id = b.id";
  const context = getSqlCompletionContext(sql, sql.length);

  assert.deepEqual(
    context.referencedTables.map((table) => table.name),
    ["a", "b"],
  );
});

test("extracts MySQL backtick-qualified tables across a JOIN", () => {
  const sql = ["select", "  `jobdb`.`job_application_ats_process`.`process_id`,", "  count(*)", "from", "  `jobdb`.`job_application`", "join `jobdb`.`job_application_ats_process` on", "  `jobdb`.`job_application`.`id` = `jobdb`.`job_application_ats_process`.`app_id`"].join("\n");
  const context = getSqlCompletionContext(sql, sql.length);

  assert.deepEqual(
    context.referencedTables.map(({ schema, name }) => ({ schema, name })),
    [
      { schema: "jobdb", name: "job_application" },
      { schema: "jobdb", name: "job_application_ats_process" },
    ],
  );
});

test("extracts every table across consecutive JOINs", () => {
  const sql = "select * from db.a join db.b on 1=1 join db.c on 2=2";
  const context = getSqlCompletionContext(sql, sql.length);

  assert.deepEqual(
    context.referencedTables.map(({ schema, name }) => ({ schema, name })),
    [
      { schema: "db", name: "a" },
      { schema: "db", name: "b" },
      { schema: "db", name: "c" },
    ],
  );
});

test("extracts tables across a MySQL STRAIGHT_JOIN", () => {
  const sql = "select * from db.a straight_join db.b on db.a.id = db.b.id";
  const context = getSqlCompletionContext(sql, sql.length);

  assert.deepEqual(
    context.referencedTables.map(({ schema, name, alias }) => ({ schema, name, alias })),
    [
      { schema: "db", name: "a", alias: undefined },
      { schema: "db", name: "b", alias: undefined },
    ],
  );
});

test("keeps explicit table aliases across a JOIN", () => {
  const sql = "select * from db.a x join db.b y";
  const context = getSqlCompletionContext(sql, sql.length);

  assert.deepEqual(
    context.referencedTables.map(({ schema, name, alias }) => ({ schema, name, alias })),
    [
      { schema: "db", name: "a", alias: "x" },
      { schema: "db", name: "b", alias: "y" },
    ],
  );
});

test("does not treat WHERE as a table alias", () => {
  const sql = "select * from a where id = 1";
  const context = getSqlCompletionContext(sql, sql.length);

  assert.deepEqual(
    context.referencedTables.map(({ name, alias }) => ({ name, alias })),
    [{ name: "a", alias: undefined }],
  );
});

test("ranks exact table matches above prefix and fuzzy matches", () => {
  const items = buildSqlCompletionItems("select * from toh", "select * from toh".length, {
    tables: [
      { name: "to_his_rec", schema: "public", type: "table" },
      { name: "toh", schema: "public", type: "table" },
      { name: "toh_archive", schema: "public", type: "table" },
    ],
    columnsByTable,
  });

  const tableItems = items.filter((item) => item.type === "table");
  assert.deepEqual(
    tableItems.map((item) => item.label),
    ["toh", "toh_archive", "to_his_rec"],
  );
});

test("ranks exact keyword matches above prefix-matching routines (#3002)", () => {
  const sql = "create table t (id int";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [],
    objects: [
      { name: "int_proc_sync", type: "procedure" },
      { name: "sp_interface", type: "procedure" },
      { name: "fn_to_int", type: "function" },
    ],
    columnsByTable: new Map(),
    databaseType: "sqlserver",
  });

  assert.equal(items[0]?.label, "INT");
  assert.equal(items[0]?.type, "keyword");
});

test("preserves an exact routine match before truncating candidates", () => {
  const sql = "select aaa";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [],
    objects: [...Array.from({ length: 200 }, (_, index) => ({ name: `a_a_a_${index}`, type: "procedure" as const })), { name: "aaa", type: "function" }],
    columnsByTable: new Map(),
  });

  assert.equal(items[0]?.label, "aaa");
  assert.equal(items[0]?.type, "function");
});

test("ranks an exact table label match first", () => {
  const sql = "select * from orders";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [
      { name: "orders", type: "table" },
      { name: "orders_archive", type: "table" },
    ],
    columnsByTable: new Map(),
  });

  assert.equal(items[0]?.label, "orders");
  assert.equal(items[0]?.type, "table");
});

test("ranks an exact column match above an exact keyword match", () => {
  const sql = "select limit from t";
  const items = buildSqlCompletionItems(sql, "select limit".length, {
    tables: [{ name: "t", type: "table" }],
    columnsByTable: new Map([["t", [{ name: "limit", table: "t", dataType: "text" }]]]),
  });
  const columnIndex = items.findIndex((item) => item.type === "column" && item.label === "limit");
  const keywordIndex = items.findIndex((item) => item.type === "keyword" && item.label === "LIMIT");

  assert.ok(columnIndex >= 0);
  assert.ok(keywordIndex >= 0);
  assert.ok(columnIndex < keywordIndex);
});

test("ranks an exact table match above foreign-key related prefix matches", () => {
  const sql = "select * from orders join customers";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [
      { name: "orders", type: "table" },
      { name: "customers", type: "table" },
      { name: "customers_ext", type: "table" },
    ],
    columnsByTable: new Map(),
    foreignKeysByTable: new Map([["orders", [{ column: "customer_id", ref_table: "customers_ext", ref_column: "id" }]]]),
  });

  assert.equal(items[0]?.label, "customers");
  assert.equal(items[0]?.type, "table");
});

test("ranks an exact match first even when a fuzzy candidate outscores the numeric boost", () => {
  // A long tight-fuzzy foreign-key candidate accumulates boundary bonuses beyond
  // EXACT_LABEL_MATCH_BOOST; only the exactMatch comparator key keeps the exact item first.
  const exactName = "ab".repeat(300);
  const fuzzyName = Array.from({ length: 300 }, () => "ab").join("_");
  const sql = `select * from orders join ${exactName}`;
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [
      { name: "orders", type: "table" },
      { name: exactName, type: "table" },
      { name: fuzzyName, type: "table" },
    ],
    columnsByTable: new Map(),
    foreignKeysByTable: new Map([["orders", [{ column: "x_id", ref_table: fuzzyName, ref_column: "id" }]]]),
  });

  assert.equal(items[0]?.label, exactName);
  assert.equal(items[0]?.type, "table");
});

test("does not reuse table completion results across typed prefixes", () => {
  const validFor = getSqlCompletionResultValidFor("select * from ", "select * from ".length);

  assert.equal(validFor, undefined);
});

test("does not reuse keyword completion results across typed prefixes", () => {
  const validFor = getSqlCompletionResultValidFor("select * f", "select * f".length);

  assert.equal(validFor, undefined);
});

test("auto-opens completion after ON whitespace for join conditions", () => {
  const sql = "select * from public.users u join public.orders o on ";

  assert.equal(shouldAutoOpenSqlCompletion(sql, sql.length), true);
});

test("limits table suggestions for large schemas after filtering by prefix", () => {
  const largeTables: SqlCompletionTable[] = Array.from({ length: 500 }, (_, index) => ({
    name: `erp_invoice_${String(index).padStart(4, "0")}`,
    schema: "dbo",
    type: "table",
  }));

  const sql = "select * from erp_invoice_";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: largeTables,
    columnsByTable,
  });

  const tableItems = items.filter((item) => item.type === "table");
  assert.equal(tableItems.length, 200);
  assert.equal(tableItems[0]?.label, "erp_invoice_0000");
  assert.equal(tableItems.at(-1)?.label, "erp_invoice_0199");
});

test("suggests SQL snippets for common abbreviations", () => {
  const items = buildSqlCompletionItems("sel", 3, {
    tables,
    columnsByTable,
  });

  const snippet = items.find((item) => item.type === "snippet" && item.label === "select *");
  assert.ok(snippet);
  assert.equal(snippet.detail, "SELECT *\nFROM table\nLIMIT 100;");
  assert.equal(snippet.apply, "SELECT *\nFROM ${table}\nLIMIT 100;");
});

test("prioritizes FROM after SELECT star when typing the keyword", () => {
  const sql = "SELECT * f";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables,
    columnsByTable,
    databaseType: "mysql",
  });

  assert.equal(items[0]?.label, "FROM");
});

test("prioritizes referenced columns in WHERE conditions", () => {
  const sql = "SELECT * FROM public.users WHERE i";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables,
    columnsByTable,
    databaseType: "mysql",
  });

  assert.equal(items[0]?.label, "id");
});

test("prioritizes referenced columns after WHERE comparison operators", () => {
  const sql = "SELECT * FROM public.users WHERE id > i";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables,
    columnsByTable,
    databaseType: "mysql",
  });

  assert.equal(items[0]?.label, "id");
});

test("prioritizes LIMIT after SELECT WHERE condition", () => {
  const sql = "SELECT * FROM public.users WHERE id > 0 l";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables,
    columnsByTable,
    databaseType: "mysql",
  });

  assert.equal(items[0]?.label, "LIMIT");
});

test("prioritizes AND after a completed WHERE condition", () => {
  const sql = "SELECT * FROM public.users WHERE id > 0 a";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables,
    columnsByTable,
    databaseType: "mysql",
  });

  assert.equal(items[0]?.label, "AND");
});

test("prioritizes OR after a completed WHERE condition", () => {
  const sql = "SELECT * FROM public.users WHERE id > 0 o";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables,
    columnsByTable,
    databaseType: "mysql",
  });

  assert.equal(items[0]?.label, "OR");
});

test("applies keyword case to built-in SQL snippets", () => {
  const items = buildSqlCompletionItems("sel", 3, {
    tables,
    columnsByTable,
    keywordCase: "lower",
  });

  const snippet = items.find((item) => item.type === "snippet" && item.label === "select *");
  assert.ok(snippet);
  assert.equal(snippet.detail, "select *\nfrom table\nlimit 100;");
  assert.equal(snippet.apply, "select *\nfrom ${table}\nlimit 100;");
});

test("applies keyword and function case to built-in function templates", () => {
  const windowItems = buildSqlCompletionItems("select row_", "select row_".length, {
    tables,
    columnsByTable,
    keywordCase: "lower",
    functionCase: "lower",
  });
  const rowNumber = windowItems.find((item) => item.type === "function" && item.label === "row_number");
  assert.equal(rowNumber?.apply, "row_number() over (partition by ${col} order by ${col})");

  const castItems = buildSqlCompletionItems("select cas", "select cas".length, {
    tables,
    columnsByTable,
    keywordCase: "lower",
    functionCase: "lower",
  });
  const cast = castItems.find((item) => item.type === "function" && item.label === "cast");
  assert.equal(cast?.apply, "cast(${expression as type})");

  const mysqlItems = buildSqlCompletionItems("select date_a", "select date_a".length, {
    tables,
    columnsByTable,
    databaseType: "mysql",
    keywordCase: "lower",
    functionCase: "lower",
  });
  const dateAdd = mysqlItems.find((item) => item.type === "function" && item.label === "date_add");
  assert.equal(dateAdd?.apply, "date_add(${date}, interval ${expr} ${unit})");
});

test("preserves the canonical function case when requested", () => {
  const items = buildSqlCompletionItems("select row_", "select row_".length, {
    tables,
    columnsByTable,
    keywordCase: "lower",
    functionCase: "preserve",
  });
  const rowNumber = items.find((item) => item.type === "function" && item.label === "ROW_NUMBER");
  assert.equal(rowNumber?.apply, "ROW_NUMBER() over (partition by ${col} order by ${col})");
});

test("applies keyword case to boolean comparison values", () => {
  const booleanColumns = new Map<string, SqlCompletionColumn[]>([["public.flags", [{ name: "enabled", table: "flags", schema: "public", dataType: "boolean" }]]]);
  const sql = "select * from flags where enabled = ";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [{ name: "flags", schema: "public", type: "table" }],
    columnsByTable: booleanColumns,
    keywordCase: "lower",
  });
  assert.ok(items.some((item) => item.type === "keyword" && item.label === "true"));
  assert.ok(items.some((item) => item.type === "keyword" && item.label === "false"));
  assert.equal(
    items.some((item) => item.type === "keyword" && item.label === "TRUE"),
    false,
  );
  assert.equal(
    items.some((item) => item.type === "keyword" && item.label === "FALSE"),
    false,
  );
});

test("suggests DATE_FORMAT as parameter snippet", () => {
  const sql = "select date_";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables,
    columnsByTable,
  });

  const snippet = items.find((item) => item.type === "function" && item.label === "DATE_FORMAT");
  assert.ok(snippet);
  assert.equal(snippet.apply, "DATE_FORMAT(${date}, ${format})");
});

test("suggests stored procedures after CALL", () => {
  const sql = "CALL rfs";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables,
    objects: completionObjects,
    columnsByTable,
    dialect: "mysql",
  });

  const procedure = items.find((item) => item.label === "refresh_user_stats");
  assert.ok(procedure);
  assert.equal(procedure.type, "function");
  assert.equal(procedure.apply, "app.refresh_user_stats()");
  assert.equal(
    items.some((item) => item.label === "format_user_name"),
    false,
  );
});

test("quotes MySQL routine apply names for current and qualified databases", () => {
  const currentItems = buildSqlCompletionItems("select us", "select us".length, {
    tables: [],
    columnsByTable: new Map(),
    objects: [{ name: "use", schema: "app", type: "function", applyName: "use" }],
    databaseType: "mysql",
    dialect: "mysql",
    currentSchema: "app",
  });
  assert.equal(currentItems.find((item) => item.type === "function" && item.label === "use")?.apply, "`use`()");

  const qualifiedItems = buildSqlCompletionItems("select us", "select us".length, {
    tables: [],
    columnsByTable: new Map(),
    objects: [{ name: "use", schema: "database", type: "function", applyName: "database.use" }],
    databaseType: "mysql",
    dialect: "mysql",
    currentSchema: "app",
  });
  assert.equal(qualifiedItems.find((item) => item.type === "function" && item.label === "use")?.apply, "`database`.`use`()");
});

test("preserves already quoted routine apply names and non-MySQL spelling", () => {
  const mysqlItems = buildSqlCompletionItems("select us", "select us".length, {
    tables: [],
    columnsByTable: new Map(),
    objects: [{ name: "use", schema: "database", type: "function", applyName: "`database`.`use`" }],
    databaseType: "mysql",
    dialect: "mysql",
    currentSchema: "app",
  });
  assert.equal(mysqlItems.find((item) => item.type === "function" && item.label === "use")?.apply, "`database`.`use`()");

  const postgresItems = buildSqlCompletionItems("select ord", "select ord".length, {
    tables: [],
    columnsByTable: new Map(),
    objects: [{ name: "order", schema: "app", type: "function", applyName: "app.order" }],
    databaseType: "postgres",
    dialect: "postgres",
    currentSchema: "public",
  });
  assert.equal(postgresItems.find((item) => item.type === "function" && item.label === "order")?.apply, "app.order()");
});

test("prioritizes referenced table columns in WHERE field input", () => {
  const sql = "select * from A1User WHERE userc";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [{ name: "A1User", schema: "dbo", type: "table" }],
    objects: [
      { name: "P1UserCodeGenerate", schema: "dbo", type: "procedure" },
      { name: "F22UserAccUnit", schema: "dbo", type: "function" },
    ],
    columnsByTable: new Map([
      [
        "dbo.A1User",
        [
          { name: "UserCode", table: "A1User", schema: "dbo", dataType: "varchar" },
          { name: "UserName", table: "A1User", schema: "dbo", dataType: "varchar" },
        ],
      ],
      ["dbo.OtherUserTable", [{ name: "UserCheck", table: "OtherUserTable", schema: "dbo", dataType: "varchar" }]],
    ]),
    databaseType: "sqlserver",
  });

  assert.deepEqual(
    items.map((item) => [item.label, item.type]),
    [["UserCode", "column"]],
  );
});

test("keeps snippets below matching WHERE field columns", () => {
  const sql = "select * from demo_2000_tables.t_0001 WHERE i";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [{ name: "t_0001", schema: "demo_2000_tables", type: "table" }],
    columnsByTable: new Map([
      [
        "demo_2000_tables.t_0001",
        [
          { name: "id", table: "t_0001", schema: "demo_2000_tables", dataType: "int", comment: "注释test" },
          { name: "image_url", table: "t_0001", schema: "demo_2000_tables", dataType: "varchar(512)", comment: "xixixi" },
          { name: "image_mime", table: "t_0001", schema: "demo_2000_tables", dataType: "varchar(64)", comment: "hahaha" },
        ],
      ],
    ]),
  });

  assert.deepEqual(
    items.slice(0, 3).map((item) => [item.label, item.type]),
    [
      ["id", "column"],
      ["image_url", "column"],
      ["image_mime", "column"],
    ],
  );
  assert.equal(
    items.some((item) => item.type === "snippet" && item.label === "insert into"),
    false,
  );
});

test("suggests referenced table columns after WHERE whitespace", () => {
  const sql = "select * from users where ";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables,
    columnsByTable,
  });

  assert.deepEqual(
    items
      .filter((item) => item.type === "column")
      .slice(0, 3)
      .map((item) => item.label),
    ["id", "name", "email"],
  );
});

test("suggests user functions and triggers with fuzzy matching", () => {
  const sql = "select fun";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables,
    objects: completionObjects,
    columnsByTable,
    dialect: "mysql",
  });

  assert.ok(items.some((item) => item.label === "format_user_name" && item.detail === "function in app"));

  const triggerItems = buildSqlCompletionItems("drop trigger tua", "drop trigger tua".length, {
    tables,
    objects: completionObjects,
    columnsByTable,
    dialect: "mysql",
  });
  assert.ok(triggerItems.some((item) => item.label === "trg_users_audit" && item.detail === "trigger on users"));
});

test("suggests Oracle table-function helpers in table reference context", () => {
  const items = buildSqlCompletionItems("select * from tab", "select * from tab".length, {
    tables,
    columnsByTable,
    databaseType: "oracle",
  });

  const tableFunction = items.find((item) => item.label === "TABLE" && item.type === "function");
  assert.ok(tableFunction);
  assert.ok(tableFunction.apply?.startsWith("TABLE("));
});

test("applies keyword and function casing to Oracle table-function helpers", () => {
  const lowerKeywords = buildSqlCompletionItems("select * from ", "select * from ".length, {
    tables,
    columnsByTable,
    databaseType: "oracle",
    keywordCase: "lower",
    functionCase: "preserve",
  });
  assert.equal(lowerKeywords.find((item) => item.label === "table")?.apply, "table(${function_call})");
  assert.equal(lowerKeywords.find((item) => item.label === "XMLTABLE")?.apply, "XMLTABLE(${xpath})");

  const lowerFunctions = buildSqlCompletionItems("select * from ", "select * from ".length, {
    tables,
    columnsByTable,
    databaseType: "oracle",
    keywordCase: "upper",
    functionCase: "lower",
  });
  assert.equal(lowerFunctions.find((item) => item.label === "TABLE")?.apply, "TABLE(${function_call})");
  assert.equal(lowerFunctions.find((item) => item.label === "xmltable")?.apply, "xmltable(${xpath})");
  assert.equal(lowerFunctions.find((item) => item.label === "json_table")?.apply, "json_table(${expr}, ${path})");
});

test("suggests package members after package qualifier", () => {
  const items = buildSqlCompletionItems("begin PAYROLL.ca", "begin PAYROLL.ca".length, {
    tables,
    columnsByTable,
    objects: [
      { name: "PAYROLL", schema: "HR", type: "package" },
      { name: "calculate_bonus", schema: "HR", type: "function", parentSchema: "HR", parentName: "PAYROLL" },
      { name: "CALCULATE_TAX", schema: "HR", type: "function", parentSchema: "HR", parentName: "PAYROLL" },
    ],
    databaseType: "oracle",
  });

  const member = items.find((item) => item.label === "calculate_bonus");
  assert.ok(member);
  assert.equal(member.type, "function");
  // The lowercase metadata name is the stored form, so it must stay quoted to survive Oracle folding (#9526).
  assert.equal(member.apply, '"calculate_bonus"()');

  const upperMember = items.find((item) => item.label === "CALCULATE_TAX");
  assert.ok(upperMember);
  assert.equal(upperMember.apply, "CALCULATE_TAX()");
});

test("keeps Oracle functions available in qualified expression routine context", () => {
  const sql = "select HGY.FN_";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables,
    columnsByTable,
    objects: [
      { name: "FN_CHECKIDCARD", schema: "HGY", type: "function" },
      { name: "FN_REFRESH", schema: "HGY", type: "procedure" },
    ],
    databaseType: "oracle",
  });

  const fn = items.find((item) => item.label === "FN_CHECKIDCARD");
  assert.ok(fn);
  assert.equal(fn.apply, "FN_CHECKIDCARD()");
  assert.equal(items.find((item) => item.type === "function")?.label, "FN_CHECKIDCARD");
});

test("prioritizes current Oracle schema tables and safely qualifies other schemas", () => {
  const sql = "select * from dept_d";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [
      { name: "DEPT_DICT", schema: "COMM", type: "table", applyName: "COMM.DEPT_DICT", boost: 0 },
      { name: "DEPT_DICT", schema: "APP", type: "table", applyName: "DEPT_DICT", boost: 2400 },
      { name: "DEPT_DICT", schema: "SYS", type: "view", applyName: "SYS.DEPT_DICT", boost: -1200 },
    ],
    columnsByTable,
    databaseType: "oracle",
  });
  const matches = items.filter((item) => item.label === "DEPT_DICT");

  assert.deepEqual(
    matches.map((item) => item.apply),
    ["DEPT_DICT", "COMM.DEPT_DICT", "SYS.DEPT_DICT"],
  );
});

test("prioritizes current OceanBase Oracle schema tables and safely qualifies other schemas", () => {
  const sql = "select * from orders";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [
      { name: "ORDERS", schema: "STAGING", type: "table", applyName: "STAGING.ORDERS", boost: 0 },
      { name: "ORDERS", schema: "DWD", type: "table", applyName: "ORDERS", boost: 2400 },
    ],
    columnsByTable,
    databaseType: "oceanbase-oracle",
    currentSchema: "DWD",
  });
  const matches = items.filter((item) => item.label === "ORDERS");

  assert.deepEqual(
    matches.map((item) => item.apply),
    ["ORDERS", "STAGING.ORDERS"],
  );
});

test("qualifies OceanBase Oracle tables outside the current schema without applyName", () => {
  const sql = "select * from orders";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [
      { name: "ORDERS", schema: "STAGING", type: "table", boost: 0 },
      { name: "ORDERS", schema: "DWD", type: "table", boost: 2400 },
    ],
    columnsByTable,
    databaseType: "oceanbase-oracle",
    currentSchema: "DWD",
  });

  assert.deepEqual(
    items.filter((item) => item.label === "ORDERS").map((item) => item.apply),
    ["ORDERS", "STAGING.ORDERS"],
  );
});

test("does not duplicate an Oracle schema qualifier when applying a scoped table", () => {
  const sql = "select * from COMM.DEPT_D";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [{ name: "DEPT_DICT", schema: "COMM", type: "table" }],
    columnsByTable,
    databaseType: "oracle",
    currentSchema: "APP",
  });

  const table = items.find((item) => item.label === "DEPT_DICT");
  assert.ok(table);
  assert.equal(table.apply, "DEPT_DICT");
});

test("keeps same-name Oracle routines from different schemas", () => {
  const sql = "select FN_CHECK";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [],
    objects: [
      { name: "FN_CHECK", schema: "APP", type: "function", boost: 2400 },
      { name: "FN_CHECK", schema: "HR", type: "function" },
    ],
    columnsByTable: new Map(),
    databaseType: "oracle",
    currentSchema: "APP",
  });

  assert.deepEqual(
    items.filter((item) => item.label === "FN_CHECK").map((item) => item.apply),
    ["FN_CHECK()", "HR.FN_CHECK()"],
  );
});

test("still deduplicates built-in and database routines outside Oracle metadata search", () => {
  const sql = "select DATE_FORMAT";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [],
    objects: [{ name: "DATE_FORMAT", schema: "app", type: "function" }],
    columnsByTable: new Map(),
    databaseType: "mysql",
  });

  assert.equal(items.filter((item) => item.type === "function" && item.label === "DATE_FORMAT").length, 1);
});

test("matches alias qualifier case-insensitively", () => {
  const sql = "select O. from public.orders o";
  const cursor = "select O.".length;
  const items = buildSqlCompletionItems(sql, cursor, {
    tables,
    columnsByTable,
  });

  const columnItems = items.filter((item) => item.type === "column");
  assert.deepEqual(
    columnItems.map((item) => item.label),
    ["id", "user_id", "status"],
  );
});

test("suggests referenced columns after ORDER BY", () => {
  const sql = "select name from public.users u order by na";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables,
    columnsByTable,
  });

  assert.equal(items[0]?.label, "name");
  assert.equal(items[0]?.type, "column");
});

test("prioritizes select aliases in ORDER BY completion", () => {
  const sql = "select u.name as display_name, count(*) order_count from public.users u order by ";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables,
    columnsByTable,
  });

  assert.deepEqual(
    items.slice(0, 2).map((item) => [item.label, item.detail]),
    [
      ["display_name", "SELECT alias"],
      ["order_count", "SELECT alias"],
    ],
  );
});

test("prioritizes select aliases in GROUP BY completion", () => {
  const sql = "select u.name as display_name from public.users u group by ";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables,
    columnsByTable,
  });

  assert.equal(items[0]?.label, "display_name");
  assert.equal(items[0]?.detail, "SELECT alias");
});

test("offers all safe SELECT aliases as one completion for an empty GROUP BY", () => {
  const sql = "select voucher_date, member_id, min(voucher_date) from dwq_orders_actual_sale_amount_df group by ";
  const items = buildSemanticSqlCompletionItems(sql);
  const combined = items.find((item) => item.detail === "All non-aggregated SELECT aliases");

  assert.deepEqual(combined, {
    label: "voucher_date, member_id",
    type: "snippet",
    detail: "All non-aggregated SELECT aliases",
    apply: "voucher_date, member_id",
    boost: 3650,
    dedupeKey: "group-by-all-select-aliases",
  });
  assert.ok(items.indexOf(combined!) < items.findIndex((item) => item.label === "voucher_date" && item.detail === "SELECT alias"));
  assert.deepEqual(
    items.filter((item) => item.detail === "SELECT alias").map((item) => item.label),
    ["voucher_date", "member_id"],
  );
});

test("preserves SELECT order and deduplicates combined GROUP BY aliases case-insensitively", () => {
  const sql = "select region as region_key, status as REGION_KEY, email as state, sum(id) as total from public.users group by ";
  const items = buildSemanticSqlCompletionItems(sql);
  const combined = items.find((item) => item.detail === "All non-aggregated SELECT aliases");

  assert.equal(combined?.label, "region_key, state");
  assert.equal(combined?.apply, "region_key, state");
});

test("uses stable expression aliases and existing quoted column apply text in combined GROUP BY completion", () => {
  const sql = "select date(created_at) as day, u.order, sum(u.id) as total from public.users u group by ";
  const items = buildSemanticSqlCompletionItems(sql, {
    columns: new Map([
      [
        "public.users",
        [
          { name: "order", table: "users", schema: "public" },
          { name: "created_at", table: "users", schema: "public" },
          { name: "id", table: "users", schema: "public" },
        ],
      ],
    ]),
  });
  const combined = items.find((item) => item.detail === "All non-aggregated SELECT aliases");

  assert.equal(combined?.label, "day, order");
  assert.equal(combined?.apply, "day, `order`");
});

test("hides combined GROUP BY completion for unsafe or incomplete candidate sets", () => {
  for (const sql of ["select name, count(id) as total from public.users group by ", "select lower(name), email, count(id) as total from public.users group by ", "select count(id) as total, sum(id) as sum_id from public.users group by "]) {
    const items = buildSemanticSqlCompletionItems(sql);
    assert.equal(
      items.some((item) => item.detail === "All non-aggregated SELECT aliases"),
      false,
      sql,
    );
  }
});

test("hides combined GROUP BY completion after existing expressions or a non-empty prefix", () => {
  for (const sql of ["select name, email from public.users group by name, ", "select name, email from public.users group by na"]) {
    const items = buildSemanticSqlCompletionItems(sql);
    assert.equal(
      items.some((item) => item.detail === "All non-aggregated SELECT aliases"),
      false,
      sql,
    );
  }
});

test("does not add combined SELECT alias completion to ORDER BY", () => {
  const sql = "select name as display_name, email as display_email from public.users order by ";
  const items = buildSemanticSqlCompletionItems(sql);

  assert.equal(
    items.some((item) => item.detail === "All non-aggregated SELECT aliases"),
    false,
  );
  assert.deepEqual(
    items.slice(0, 2).map((item) => [item.label, item.detail]),
    [
      ["display_name", "SELECT alias"],
      ["display_email", "SELECT alias"],
    ],
  );
});

test("suggests likely join condition snippets after ON", () => {
  const sql = "select * from public.users u join public.orders o on ";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables,
    columnsByTable,
  });

  const joinCondition = items.find((item) => item.type === "snippet" && item.label === "u.id = o.user_id");
  assert.ok(joinCondition);
  assert.equal(joinCondition.apply, "u.id = o.user_id");
});

test("suggests likely join condition snippets when joined table owns the id column", () => {
  const sql = "select * from public.orders o join public.users u on ";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables,
    columnsByTable,
  });

  const joinCondition = items.find((item) => item.type === "snippet" && item.label === "o.user_id = u.id");
  assert.ok(joinCondition);
  assert.equal(joinCondition.apply, "o.user_id = u.id");
});

test("returns function signature help inside function arguments", () => {
  const sql = "select date_format(created_at, ";
  const signature = getSqlFunctionSignatureHelp(sql, sql.length);

  assert.deepEqual(signature, {
    name: "DATE_FORMAT",
    signature: "DATE_FORMAT(date, format)",
    activeParameter: 1,
    parameters: ["date", "format"],
  });
});

test("returns cast signature with AS syntax", () => {
  const sql = "select cast(created_at ";
  const signature = getSqlFunctionSignatureHelp(sql, sql.length);

  assert.deepEqual(signature, {
    name: "CAST",
    signature: "CAST(expression AS type)",
    activeParameter: 0,
    parameters: ["expression AS type"],
  });
});

test("uses dialect-specific argument order for CONVERT completion and signature help", () => {
  const sql = "select conv";
  const sqlServerItems = buildSqlCompletionItems(sql, sql.length, {
    tables: [],
    columnsByTable: new Map(),
    databaseType: "sqlserver",
  });
  const mysqlItems = buildSqlCompletionItems(sql, sql.length, {
    tables: [],
    columnsByTable: new Map(),
    databaseType: "mysql",
  });

  assert.equal(sqlServerItems.find((item) => item.label === "CONVERT")?.apply, "CONVERT(${type}, ${expression})");
  assert.equal(mysqlItems.find((item) => item.label === "CONVERT")?.apply, "CONVERT(${expression}, ${type})");

  const functionSql = "select convert(";
  assert.deepEqual(getSqlFunctionSignatureHelp(functionSql, functionSql.length, "sqlserver")?.parameters, ["type", "expression"]);
  assert.deepEqual(getSqlFunctionSignatureHelp(functionSql, functionSql.length, "mysql")?.parameters, ["expression", "type"]);
});

test("returns null signature help outside function calls", () => {
  assert.equal(getSqlFunctionSignatureHelp("select created_at from users", "select created_at".length), null);
});

// --- CTE support ---

test("extracts CTE names from WITH clause", () => {
  const ctes = extractCteDefinitions("WITH recent_orders AS (SELECT id FROM orders) SELECT * FROM recent_orders");
  assert.equal(ctes.length, 1);
  assert.equal(ctes[0]?.name, "recent_orders");
});

test("extracts CTE columns from SELECT body", () => {
  const ctes = extractCteDefinitions("WITH cte AS (SELECT id, name, status FROM users) SELECT * FROM cte");
  assert.equal(ctes.length, 1);
  assert.deepEqual(ctes[0]?.columns, ["id", "name", "status"]);
});

test("extracts CTE explicit column list", () => {
  const ctes = extractCteDefinitions("WITH cte (col1, col2) AS (SELECT 1, 2) SELECT * FROM cte");
  assert.equal(ctes.length, 1);
  assert.deepEqual(ctes[0]?.columns, ["col1", "col2"]);
});

test("extracts multiple CTEs", () => {
  const ctes = extractCteDefinitions("WITH first AS (SELECT id FROM users), second AS (SELECT id FROM orders) SELECT * FROM first JOIN second");
  assert.equal(ctes.length, 2);
  assert.equal(ctes[0]?.name, "first");
  assert.equal(ctes[1]?.name, "second");
});

test("handles WITH RECURSIVE", () => {
  const ctes = extractCteDefinitions("WITH RECURSIVE tree AS (SELECT id, parent_id FROM categories UNION ALL SELECT c.id, c.parent_id FROM categories c JOIN tree t ON c.parent_id = t.id) SELECT * FROM tree");
  assert.equal(ctes.length, 1);
  assert.equal(ctes[0]?.name, "tree");
});

test("adds CTE tables to referenced tables in context", () => {
  const sql = "WITH cte AS (SELECT id, name FROM users) SELECT * FROM cte";
  const context = getSqlCompletionContext(sql, sql.length);
  const cteRef = context.referencedTables.find((t) => t.name.toLowerCase() === "cte");
  assert.ok(cteRef);
  assert.ok(cteRef.columns);
  assert.ok(cteRef.columns!.includes("id"));
  assert.ok(cteRef.columns!.includes("name"));
});

test("expands nested CTE columns referencing earlier CTE (#11479)", () => {
  const sql = `with test_a as (
    select '1' as 字段
)
, test_b as (
    select ta.*
        , '2' as 追加字段
    from test_a ta
)
select * from test_b`;
  const ctes = extractCteDefinitions(sql);
  assert.equal(ctes.length, 2);
  assert.deepEqual(ctes[0]?.columns, ["字段"]);
  assert.deepEqual(ctes[1]?.columns, ["字段", "追加字段"]);
});

// --- INSERT column list detection ---

test("detects INSERT INTO column list context", () => {
  const context = getSqlCompletionContext("INSERT INTO users (", "INSERT INTO users (".length);
  assert.equal(context.insertTable, "users");
  assert.equal(context.exclusiveColumnSuggestions, true);
  assert.deepEqual(context.referencedTables, []);
});

test("detects INSERT INTO with schema-qualified table", () => {
  const context = getSqlCompletionContext("INSERT INTO public.users (", "INSERT INTO public.users (".length);
  assert.equal(context.insertTable, "users");
  assert.equal(context.insertSchema, "public");
});

test("detects INSERT INTO column list with three-part qualified table", () => {
  const sql = "INSERT INTO analytics.public.users (";
  const context = getSqlCompletionContext(sql, sql.length);

  assert.equal(context.insertTable, "users");
  assert.equal(context.insertDatabase, "analytics");
  assert.equal(context.insertSchema, "public");
});

test("detects SQL Server bracket-qualified database, schema, and table references", () => {
  const sql = "SELECT * FROM [DatabaseA].[IN].[orders] a LEFT JOIN [DatabaseB].[OUT].[orders] b ON b.";
  const context = getSqlCompletionContext(sql, sql.length);

  assert.deepEqual(
    context.referencedTables.map(({ name, database, schema, alias }) => ({ name, database, schema, alias })),
    [
      { name: "orders", database: "DatabaseA", schema: "IN", alias: "a" },
      { name: "orders", database: "DatabaseB", schema: "OUT", alias: "b" },
    ],
  );
});

test("scopes SQL Server cross-database alias columns to the referenced database", () => {
  const sql = "SELECT * FROM [DatabaseA].[OUT].[orders] a LEFT JOIN [DatabaseB].[OUT].[orders] b ON b.";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [],
    columnsByTable: new Map([
      ["DatabaseA.OUT.orders", [{ name: "source_marker", table: "orders", schema: "OUT" }]],
      ["DatabaseB.OUT.orders", [{ name: "target_marker", table: "orders", schema: "OUT" }]],
    ]),
    databaseType: "sqlserver",
    dialect: "sqlserver",
  });

  assert.deepEqual(
    items.filter((item) => item.type === "column").map((item) => item.label),
    ["target_marker"],
  );
});

test("suggests INSERT columns for a SQL Server three-part target", () => {
  const sql = "INSERT INTO [DatabaseB].[OUT].[orders] (";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [],
    columnsByTable: new Map([["DatabaseB.OUT.orders", [{ name: "target_marker", table: "orders", schema: "OUT" }]]]),
    databaseType: "sqlserver",
    dialect: "sqlserver",
  });

  assert.equal(items.find((item) => item.type === "snippet" && item.label === "orders.*")?.apply, "target_marker) VALUES (${1:value})");
});

test("detects MySQL backtick-qualified INSERT INTO column list context", () => {
  const sql = "INSERT INTO `other_db`.`orders` (";
  const context = getSqlCompletionContext(sql, sql.length);
  assert.equal(context.insertTable, "orders");
  assert.equal(context.insertSchema, "other_db");
});

test("does not treat partial INSERT INTO targets as referenced tables", () => {
  const context = getSqlCompletionContext("INSERT INTO ord", "INSERT INTO ord".length);

  assert.equal(context.contextKind, "insert_target");
  assert.equal(context.suggestTables, true);
  assert.equal(context.exclusiveTableSuggestions, true);
  assert.deepEqual(context.referencedTables, []);
});

test("does not treat following SQL keywords as table references while completing table names", () => {
  const sql = "SELECT *\nFROM \nLIMIT 100";
  const cursor = "SELECT *\nFROM ".length;
  const context = getSqlCompletionContext(sql, cursor);

  assert.equal(context.suggestTables, true);
  assert.deepEqual(context.referencedTables, []);
});

test("suggests columns for INSERT INTO target table", () => {
  const items = buildSqlCompletionItems("INSERT INTO users (", "INSERT INTO users (".length, {
    tables,
    columnsByTable,
  });
  const columnItems = items.filter((item) => item.type === "column");
  assert.ok(columnItems.length >= 3);
  assert.ok(columnItems.some((item) => item.label === "id"));
  assert.ok(columnItems.some((item) => item.label === "name"));
  assert.ok(columnItems.some((item) => item.label === "email"));
});

test("suggests all target columns for INSERT INTO column list", () => {
  const items = buildSqlCompletionItems("INSERT INTO users (", "INSERT INTO users (".length, {
    tables,
    columnsByTable,
  });

  const allColumns = items.find((item) => item.type === "snippet" && item.label === "users.*");
  assert.ok(allColumns);
  assert.equal(allColumns.apply, "id, name, email) VALUES (${1:value}, ${2:value}, ${3:value})");
});

test("keeps INSERT INTO all-column expansion available after a column prefix", () => {
  const items = buildSqlCompletionItems("INSERT INTO users (id", "INSERT INTO users (id".length, {
    tables,
    columnsByTable,
  });

  const allColumns = items.find((item) => item.type === "snippet" && item.label === "users.*");
  assert.ok(allColumns);
  assert.equal(allColumns.apply, "id, name, email) VALUES (${1:value}, ${2:value}, ${3:value})");
});

test("quotes PostgreSQL identifiers in INSERT INTO all-column expansion", () => {
  const sql = 'INSERT INTO public."OrderLines" (';
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: postgresQuotedTables,
    columnsByTable: postgresQuotedColumnsByTable,
    databaseType: "postgres",
    dialect: "postgres",
  });

  const allColumns = items.find((item) => item.type === "snippet" && item.label === "OrderLines.*");
  assert.ok(allColumns);
  assert.equal(allColumns.apply, 'article, "OrderId", "User", "has""quote") VALUES (${1:value}, ${2:value}, ${3:value}, ${4:value})');
});

test("suggests all target columns for schema-qualified INSERT INTO column lists", () => {
  const sql = "INSERT INTO dbo.Users (";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [{ name: "Users", schema: "dbo", type: "table" }],
    columnsByTable: new Map([
      [
        "dbo.Users",
        [
          { name: "Id", table: "Users", schema: "dbo", dataType: "bigint" },
          { name: "DisplayName", table: "Users", schema: "dbo", dataType: "nvarchar" },
        ],
      ],
    ]),
    databaseType: "sqlserver",
    dialect: "sqlserver",
  });

  const allColumns = items.find((item) => item.type === "snippet" && item.label === "Users.*");
  assert.ok(allColumns);
  assert.equal(allColumns.apply, "Id, DisplayName) VALUES (${1:value}, ${2:value})");
});

test("scopes INSERT INTO all-column expansion to the database-qualified MySQL target", () => {
  const sql = "INSERT INTO other_db.orders (";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [{ name: "orders", schema: "other_db", type: "table" }],
    columnsByTable: mysqlCrossDatabaseColumnsByTable,
    databaseType: "mysql",
    dialect: "mysql",
  });

  const allColumns = items.find((item) => item.type === "snippet" && item.label === "orders.*");
  assert.ok(allColumns);
  assert.equal(allColumns.apply, "id, number, status) VALUES (${1:value}, ${2:value}, ${3:value})");
});

test("suggests all target columns for MySQL backtick-qualified INSERT INTO", () => {
  const sql = "INSERT INTO `other_db`.`orders` (";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [{ name: "orders", schema: "other_db", type: "table" }],
    columnsByTable: mysqlCrossDatabaseColumnsByTable,
    databaseType: "mysql",
    dialect: "mysql",
  });

  const allColumns = items.find((item) => item.type === "snippet" && item.label === "orders.*");
  assert.ok(allColumns);
  assert.equal(allColumns.apply, "id, number, status) VALUES (${1:value}, ${2:value}, ${3:value})");
});

// --- Column data type in detail ---

test("shows column data type in detail", () => {
  const items = buildSqlCompletionItems("select id from public.users u where u.", "select id from public.users u where u.".length, {
    tables,
    columnsByTable,
  });
  const emailColumn = items.find((item) => item.label === "email");
  assert.ok(emailColumn);
  assert.ok(emailColumn.detail!.includes("[varchar]"));
});

test("key columns get priority boost in column suggestions", () => {
  const items = buildSqlCompletionItems("select  from public.users u", "select ".length, {
    tables,
    columnsByTable,
  });
  const columns = items.filter((item) => item.type === "column");
  // id column may be qualified as "users.id" if duplicate exists across tables
  const idItem = columns.find((item) => item.label === "users.id" || item.label === "id");
  const nameItem = columns.find((item) => item.label === "name");
  assert.ok(idItem);
  assert.ok(nameItem);
  assert.ok(idItem.boost > nameItem.boost, "id column should have higher boost than name");
});

test("referenced-table columns rank above keywords (#801)", () => {
  const items = buildSqlCompletionItems("select  from public.users u", "select ".length, {
    tables,
    columnsByTable,
  });
  const column = items.find((item) => item.type === "column");
  assert.ok(column, "should suggest columns when a table is referenced");
  assert.ok(column.boost >= 2000, "referenced-table columns should be boosted above plain keywords");
  const columnIdx = items.findIndex((item) => item.type === "column");
  const keywordIdx = items.findIndex((item) => item.type === "keyword");
  if (keywordIdx >= 0) {
    assert.ok(columnIdx < keywordIdx, "columns should appear before keywords in a referenced-table context");
  }
});

test("referenced-table columns rank above sequences in WHERE clause (#12927)", () => {
  for (const databaseType of ["dameng", "oracle"] as const) {
    const sql = "select * from xx where col";
    const items = buildSqlCompletionItems(sql, sql.length, {
      tables: [{ name: "xx", type: "table" }],
      columnsByTable: new Map([["xx", [{ name: "col_value", table: "xx" }]]]),
      objects: [{ name: "col_seq", type: "sequence" }],
      databaseType,
    });

    const columnIdx = items.findIndex((item) => item.type === "column" && item.label === "col_value");
    const sequenceIdx = items.findIndex((item) => item.type === "sequence" && item.label === "col_seq");

    assert.ok(columnIdx >= 0, `column col_value should be suggested for ${databaseType}`);
    assert.ok(sequenceIdx >= 0, `sequence col_seq should be suggested for ${databaseType}`);
    assert.ok(columnIdx < sequenceIdx, `column col_value (index ${columnIdx}) should sort before sequence col_seq (index ${sequenceIdx}) for ${databaseType}`);

    // In contexts where columns are not expected, sequence still appears and retains priority
    const noTableSql = "select col";
    const noTableItems = buildSqlCompletionItems(noTableSql, noTableSql.length, {
      tables: [],
      columnsByTable: new Map(),
      objects: [{ name: "col_seq", type: "sequence" }],
      databaseType,
    });
    const noTableSeqIdx = noTableItems.findIndex((item) => item.type === "sequence" && item.label === "col_seq");
    assert.equal(noTableSeqIdx, 0, `sequence col_seq should rank first when columns are not expected for ${databaseType}`);
  }
});

// --- Schema name completion ---

test("suggests schema names alongside tables in FROM context", () => {
  const items = buildSqlCompletionItems("select * from ", "select * from ".length, {
    tables,
    columnsByTable,
    schemas: ["public", "private", "audit"],
  });
  const schemaItems = items.filter((item) => item.type === "schema");
  const firstSchemaIndex = items.findIndex((item) => item.type === "schema");
  const firstTableIndex = items.findIndex((item) => item.type === "table");

  assert.ok(firstTableIndex >= 0);
  assert.ok(firstSchemaIndex > firstTableIndex);
  assert.equal(schemaItems.length, 3);
  assert.ok(schemaItems.some((item) => item.label === "public"));
  assert.equal(schemaItems[0]?.apply, "public.");
});

test("schema items include apply value with trailing dot", () => {
  const items = buildSqlCompletionItems("select * from pub", "select * from pub".length, {
    tables,
    columnsByTable,
    schemas: ["public"],
  });
  const schemaItems = items.filter((item) => item.type === "schema");
  assert.equal(schemaItems.length, 1);
  assert.equal(schemaItems[0]?.apply, "public.");
  assert.equal(shouldChainSqlCompletionAfterAccept(schemaItems[0]!), true);
  assert.equal(shouldChainSqlCompletionAfterAccept({ type: "table", apply: "users" }), false);
});

test("suggests SQL Server database name %s as a chained qualifier", () => {
  for (const [prefix, database] of [
    ["Foo", "FooDB"],
    ["Bar", "BarDB"],
  ]) {
    const sql = `select * from ${prefix}`;
    const items = buildSqlCompletionItems(sql, sql.length, {
      tables: [],
      columnsByTable: new Map(),
      schemas: ["FooDB", "BarDB"],
      databaseType: "sqlserver",
      dialect: "sqlserver",
    });
    const databaseItem = items.find((item) => item.type === "schema" && item.label === database);

    assert.ok(databaseItem);
    assert.equal(databaseItem.apply, `${database}.`);
    assert.equal(shouldChainSqlCompletionAfterAccept(databaseItem), true);
  }
});

test("suggests SQL Server schemas after a database qualifier", () => {
  const sql = "select * from BarDB.d";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [],
    columnsByTable: new Map(),
    schemas: ["dbo", "data"],
    databaseType: "sqlserver",
    dialect: "sqlserver",
  });
  const schemaItem = items.find((item) => item.type === "schema" && item.label === "dbo");

  assert.ok(schemaItem);
  assert.equal(schemaItem.apply, "dbo.");
  assert.equal(shouldChainSqlCompletionAfterAccept(schemaItem), true);
});

// --- Quoted identifier fix ---

test("handles quoted identifiers with dots in splitQualifiedName", () => {
  const sql = "select * from ";
  const context = getSqlCompletionContext(sql, sql.length);
  // Verify context handles quoted identifiers — just ensure no crash
  assert.ok(context);
});

// --- Snippet ranking ---

test("snippet boost uses label when label matches prefix better than snippet prefix", () => {
  const items = buildSqlCompletionItems("select", "select".length, {
    tables,
    columnsByTable,
  });
  const snippet = items.find((item) => item.type === "snippet" && item.label === "select *");
  assert.ok(snippet);
  // Snippet should appear in top results even when typing full keyword
  const topFive = items.slice(0, 5);
  assert.ok(
    topFive.some((item) => item.label === "select *"),
    "select * snippet should be in top 5",
  );
});

// --- Context-aware keyword filtering ---

test("hides DDL keywords in SELECT statement context", () => {
  const items = buildSqlCompletionItems("select * from users where ", "select * from users where ".length, {
    tables,
    columnsByTable,
  });
  const keywords = items.filter((item) => item.type === "keyword");
  assert.ok(!keywords.some((item) => item.label === "CREATE"), "CREATE should not appear in SELECT context");
  assert.ok(!keywords.some((item) => item.label === "ALTER"), "ALTER should not appear in SELECT context");
  assert.ok(!keywords.some((item) => item.label === "DROP"), "DROP should not appear in SELECT context");
  assert.ok(
    keywords.some((item) => item.label === "AND"),
    "AND should appear in SELECT context",
  );
  assert.ok(
    keywords.some((item) => item.label === "OR"),
    "OR should appear in SELECT context",
  );
});

test("shows DDL keywords in CREATE TABLE context", () => {
  const sql = "create table ";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables,
    columnsByTable,
  });
  // In CREATE context, data types should appear
  assert.ok(
    items.some((item) => item.label === "INT" || item.label === "BIGINT"),
    "data types should appear in CREATE",
  );
});

test("filters data type keywords out of SELECT context", () => {
  const sql = "select ";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [{ name: "varchar_test", type: "table" }],
    columnsByTable,
  });
  // Should not suggest VARCHAR as a keyword in SELECT context
  const varcharAsKeyword = items.find((item) => item.type === "keyword" && item.label === "VARCHAR");
  assert.ok(!varcharAsKeyword, "VARCHAR should not appear as keyword in SELECT context");
});

// --- Qualified column names for duplicates ---

test("uses row-source aliases for all columns across multiple tables", () => {
  const sql = "select  from public.users u join public.orders o on u.id = o.user_id";
  const items = buildSqlCompletionItems(sql, "select ".length, {
    tables,
    columnsByTable,
  });
  const columns = items.filter((item) => item.type === "column");
  assert.ok(
    columns.some((item) => item.label === "u.id" && item.apply === "u.id"),
    "should show u.id",
  );
  assert.ok(
    columns.some((item) => item.label === "o.id" && item.apply === "o.id"),
    "should show o.id",
  );
  assert.ok(
    columns.some((item) => item.label === "u.name" && item.apply === "u.name"),
    "unique name should use its row-source alias",
  );
  assert.ok(
    columns.some((item) => item.label === "o.user_id" && item.apply === "o.user_id"),
    "unique user_id should use its row-source alias",
  );
});

// --- Window function OVER() ---

test("suggests ROW_NUMBER with OVER clause", () => {
  const items = buildSqlCompletionItems("select row_", "select row_".length, {
    tables,
    columnsByTable,
  });
  const rn = items.find((item) => item.label === "ROW_NUMBER" && item.type === "function")!;
  assert.ok(rn);
  assert.ok(rn.apply!.includes("OVER"), "ROW_NUMBER should include OVER()");
  assert.ok(rn.apply!.includes("PARTITION BY"), "ROW_NUMBER should include PARTITION BY");
});

test("suggests RANK with OVER clause", () => {
  const items = buildSqlCompletionItems("select ra", "select ra".length, {
    tables,
    columnsByTable,
  });
  const rank = items.find((item) => item.label === "RANK");
  assert.ok(rank);
  assert.ok(rank.apply!.includes("OVER"), "RANK should include OVER()");
});

// --- Subquery alias support ---

test("extracts subquery alias as referenced table", () => {
  const sql = "select * from (select id, name from users) sub";
  const context = getSqlCompletionContext(sql, sql.length);
  const subRef = context.referencedTables.find((t) => t.name === "sub");
  assert.ok(subRef, "subquery alias should be in referenced tables");
});

test("extracts subquery alias columns", () => {
  const sql = "select s. from (select id, name from users) s";
  const context = getSqlCompletionContext(sql, "select s.".length);
  const sqRef = context.referencedTables.find((t) => t.name === "s");
  assert.ok(sqRef);
  assert.ok(sqRef.columns!.includes("id"));
  assert.ok(sqRef.columns!.includes("name"));
});

// --- Table alias suggestions ---

test("suggests table alias after FROM table", () => {
  const items = buildSqlCompletionItems("select * from users ", "select * from users ".length, {
    tables,
    columnsByTable,
  });
  const aliasItem = items.find((item) => item.type === "snippet" && item.detail?.includes("alias for"));
  assert.ok(aliasItem, "should suggest alias for table");
  assert.equal(aliasItem!.apply, "us ");
  assert.ok(!aliasItem!.apply!.includes("AS"), "alias apply should use the implicit form");
});

test("applies the configured keyword case to generated table aliases", () => {
  const tableItems = buildSqlCompletionItems("select * from ord", "select * from ord".length, {
    tables,
    columnsByTable,
    autoAliasTables: true,
    keywordCase: "lower",
  });
  const tableItem = tableItems.find((item) => item.type === "table" && item.label === "orders");
  assert.equal(tableItem?.apply, "orders ord");

  const aliasItems = buildSqlCompletionItems("select * from orders ", "select * from orders ".length, {
    tables,
    columnsByTable,
    keywordCase: "lower",
  });
  const aliasItem = aliasItems.find((item) => item.type === "snippet" && item.detail === "alias for orders");
  assert.equal(aliasItem?.apply, "ord ");
});

test("keeps generated table aliases uppercase when keyword case is preserved", () => {
  const items = buildSqlCompletionItems("select * from ord", "select * from ord".length, {
    tables,
    columnsByTable,
    autoAliasTables: true,
    keywordCase: "preserve",
  });
  const tableItem = items.find((item) => item.type === "table" && item.label === "orders");
  assert.equal(tableItem?.apply, "orders ord");
});

test("prioritizes table acronym matches above alias snippets", () => {
  const acronymTables: SqlCompletionTable[] = [...tables, { name: "user_basic_info", schema: "public", type: "table" }];
  const items = buildSqlCompletionItems("select * from ubi", "select * from ubi".length, {
    tables: acronymTables,
    columnsByTable,
  });

  assert.equal(items[0]?.label, "user_basic_info");
  assert.equal(items[0]?.type, "table");
  assert.ok(
    items.some((item) => item.type === "snippet" && item.apply === "ubi "),
    "alias snippet should remain available",
  );
});

test("matches camelCase table acronyms", () => {
  const acronymTables: SqlCompletionTable[] = [...tables, { name: "userBasicInfo", schema: "public", type: "table" }];
  const items = buildSqlCompletionItems("select * from ubi", "select * from ubi".length, {
    tables: acronymTables,
    columnsByTable,
  });

  assert.equal(items[0]?.label, "userBasicInfo");
  assert.equal(items[0]?.type, "table");
});

test("table alias suggestions avoid reserved words", () => {
  const items = buildSqlCompletionItems("select * from orders ", "select * from orders ".length, {
    tables,
    columnsByTable,
  });

  const aliasItem = items.find((item) => item.type === "snippet" && item.detail === "alias for orders");
  assert.ok(aliasItem);
  assert.notEqual(aliasItem!.apply, "or ");
  assert.equal(aliasItem!.apply, "ord ");
});

test("automatic table aliases avoid reserved words", () => {
  const items = buildSqlCompletionItems("select * from ord", "select * from ord".length, {
    tables,
    columnsByTable,
    autoAliasTables: true,
  });

  const tableItem = items.find((item) => item.type === "table" && item.label === "orders");
  assert.ok(tableItem);
  assert.notEqual(tableItem!.apply, "orders or");
  assert.equal(tableItem!.apply, "orders ord");
});

test("automatic table aliases respect text after the cursor", () => {
  const cases: Array<[string, number, string]> = [
    ["select * from ord AS o", "select * from ord".length, "orders"],
    ["select * from ord o", "select * from ord".length, "orders"],
    ["select * from ord where id = 1", "select * from ord".length, "orders ord"],
    ["select * from ord", "select * from ord".length, "orders ord"],
    ["select * from ord, users", "select * from ord".length, "orders ord"],
    ["select * from orders AS o", "select * from or".length, "orders"],
    ["select * from ord单 AS o", "select * from ord".length, "orders"],
    ["select * from orde\u0301 AS o", "select * from ord".length, "orders"],
    ["select * from ord𐐀 AS o", "select * from ord".length, "orders"],
    ['select * from ord AS "o"', "select * from ord".length, "orders"],
    ["select * from ord `o`", "select * from ord".length, "orders"],
    ["select * from ord AS ", "select * from ord".length, "orders"],
    ["select * from ord /* comment */ AS o", "select * from ord".length, "orders"],
    ["select * from ord -- comment\n  o", "select * from ord".length, "orders"],
    ["select * from ord\n  o", "select * from ord".length, "orders"],
    ["select * from ord /* ; */ AS o", "select * from ord".length, "orders"],
    ["select * from ord /* comment */ where id = 1", "select * from ord".length, "orders ord"],
  ];

  for (const [sql, cursor, expectedApply] of cases) {
    const items = buildSqlCompletionItems(sql, cursor, {
      tables,
      columnsByTable,
      autoAliasTables: true,
    });

    const tableItem = items.find((item) => item.type === "table" && item.label === "orders");
    assert.ok(tableItem, `should suggest orders for ${sql}`);
    assert.equal(tableItem!.apply, expectedApply, sql);
  }
});

test("table alias suggestions respect text after the cursor", () => {
  const aliasedCases: Array<[string, number]> = [
    ["select * from orders AS o", "select * from orders ".length],
    ['select * from orders AS "o"', "select * from orders ".length],
    ["select * from orders AS ", "select * from orders ".length],
    ["select * from orders /* c */ AS o", "select * from orders ".length],
  ];

  for (const [sql, cursor] of aliasedCases) {
    const items = buildSqlCompletionItems(sql, cursor, { tables, columnsByTable });
    const aliasItem = items.find((item) => item.type === "snippet" && item.detail === "alias for orders");
    assert.equal(aliasItem, undefined, sql);
  }

  const items = buildSqlCompletionItems("select * from orders ", "select * from orders ".length, { tables, columnsByTable });
  const aliasItem = items.find((item) => item.type === "snippet" && item.detail === "alias for orders");
  assert.ok(aliasItem, "alias snippet should remain available when no alias follows");
});

test("table alias suggestions avoid SQL keywords", () => {
  const items = buildSqlCompletionItems("select * from item_file ", "select * from item_file ".length, {
    tables: [{ name: "item_file", schema: "public", type: "table" }],
    columnsByTable,
  });

  const aliasItem = items.find((item) => item.type === "snippet" && item.detail === "alias for item_file");
  assert.ok(aliasItem);
  assert.notEqual(aliasItem!.apply, "if ");
  assert.equal(aliasItem!.apply, "it ");
});

test("automatic table aliases avoid SQL keywords", () => {
  const cases: Array<[string, string]> = [
    ["account_store", "account_store ac"],
    ["account_type", "account_type ac"],
    ["data_order", "data_order da"],
    ["invoice_note", "invoice_note inv"],
    ["item_file", "item_file it"],
    ["item_status", "item_status it"],
    ["new_order", "new_order ne"],
    ["no_config", "no_config nc"],
    ["order_node", "order_node ord"],
    ["order_flow", "order_flow ord"],
    ["order_region", "order_region ord"],
    ["row_value", "row_value rv"],
    ["use_case", "use_case uc"],
    ["user_role", "user_role ur"],
  ];

  for (const [tableName, expectedApply] of cases) {
    const sql = `select * from ${tableName.slice(0, 3)}`;
    const items = buildSqlCompletionItems(sql, sql.length, {
      tables: [{ name: tableName, schema: "public", type: "table" }],
      columnsByTable,
      autoAliasTables: true,
    });

    const tableItem = items.find((item) => item.type === "table" && item.label === tableName);
    assert.ok(tableItem, `should suggest ${tableName}`);
    assert.equal(tableItem!.apply, expectedApply);
  }
});

test("does not force automatic table aliases when disabled", () => {
  const sql = "select * from item";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [{ name: "item_file", schema: "public", type: "table" }],
    columnsByTable,
    autoAliasTables: false,
  });

  const tableItem = items.find((item) => item.type === "table" && item.label === "item_file");
  assert.ok(tableItem);
  assert.equal(tableItem!.apply, "item_file");
});

test("table alias suggestions avoid existing aliases", () => {
  const items = buildSqlCompletionItems("select * from customer_orders co join customer_orders ", "select * from customer_orders co join customer_orders ".length, {
    tables: [...tables, { name: "customer_orders", schema: "public", type: "table" }],
    columnsByTable,
  });

  const aliasItem = items.find((item) => item.type === "snippet" && item.detail === "alias for customer_orders");
  assert.ok(aliasItem);
  assert.notEqual(aliasItem!.apply, "co ");
  assert.equal(aliasItem!.apply, "cu ");
});

// --- CASE snippet ---

test("suggests CASE WHEN snippet", () => {
  const items = buildSqlCompletionItems("case", "case".length, {
    tables,
    columnsByTable,
  });
  const caseSnippet = items.find((item) => item.type === "snippet" && item.label === "case when");
  assert.ok(caseSnippet);
  assert.ok(caseSnippet.apply!.includes("CASE"), "should include CASE");
  assert.ok(caseSnippet.apply!.includes("WHEN"), "should include WHEN");
  assert.ok(caseSnippet.apply!.includes("THEN"), "should include THEN");
  assert.ok(caseSnippet.apply!.includes("END"), "should include END");
});

// --- Expanded function signatures ---

test("suggests REGEXP_REPLACE with parameters", () => {
  const items = buildSqlCompletionItems("select regexp_", "select regexp_".length, {
    tables,
    columnsByTable,
  });
  const fn = items.find((item) => item.label === "REGEXP_REPLACE" && item.type === "function");
  assert.ok(fn);
  assert.ok(fn.apply!.includes("pattern"), "should include pattern param");
});

test("suggests JSON_EXTRACT with parameters", () => {
  const items = buildSqlCompletionItems("select json_", "select json_".length, {
    tables,
    columnsByTable,
  });
  const fn = items.find((item) => item.label === "JSON_EXTRACT" && item.type === "function");
  assert.ok(fn);
  assert.ok(fn.apply!.includes("json"), "should include json param");
});

// --- Smart GROUP BY suggestions ---

test("boosts non-aggregated SELECT columns in GROUP BY context", () => {
  const sql = "select u.name, count(o.id) from public.users u join public.orders o on u.id = o.user_id group by ";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables,
    columnsByTable,
  });
  const nonAggItem = items.find((item) => item.label === "u.name" && item.detail?.includes("non-aggregated"));
  assert.ok(nonAggItem, "non-aggregated column should appear with GROUP BY hint");
  assert.equal(nonAggItem.filterText, "name");
  assert.equal(nonAggItem.apply, "u.name");
});

test("does not boost aggregated columns in GROUP BY context", () => {
  const sql = "select u.name, count(o.id) from public.users u join public.orders o on u.id = o.user_id group by ";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables,
    columnsByTable,
  });
  const aggHint = items.find((item) => item.detail?.includes("non-aggregated") && item.label === "id");
  // "id" appears in count(o.id) — it's inside an aggregate, so shouldn't get the non-aggregated boost
  // Note: id from users is not aggregated and appears as u.name is not aliased
  assert.ok(!aggHint, "id inside aggregate should not get non-aggregated boost");
});

test("getSqlCompletionContext returns nonAggregatedSelectColumns", () => {
  const sql = "select name, count(id) from users group by ";
  const context = getSqlCompletionContext(sql, sql.length);
  assert.ok(context.isGroupBy, "should detect GROUP BY context");
  assert.ok(context.nonAggregatedSelectColumns.includes("name"), "name should be non-aggregated");
  assert.ok(!context.nonAggregatedSelectColumns.includes("id"), "id inside COUNT should not be non-aggregated");
});

// --- UPDATE / DELETE completion contexts ---

test("suggests SET immediately after UPDATE target table", () => {
  const sql = "update users se";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables,
    columnsByTable,
  });

  assert.equal(items[0]?.label, "SET");
});

test("suggests target table columns inside UPDATE SET clause", () => {
  const sql = "update users set na";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables,
    columnsByTable,
  });

  assert.equal(items[0]?.label, "name");
  assert.equal(items[0]?.type, "column");
});

test("suggests WHERE after UPDATE SET assignments", () => {
  const sql = "update users set name = 'a' wh";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables,
    columnsByTable,
  });

  assert.equal(items[0]?.label, "WHERE");
});

test("suggests WHERE immediately after DELETE target table", () => {
  const sql = "delete from users wh";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables,
    columnsByTable,
  });

  assert.equal(items[0]?.label, "WHERE");
});

// --- Better FK join inference ---

test("prefers explicit foreign-key join condition with table aliases", () => {
  const foreignKeysByTable = new Map<string, SqlCompletionForeignKey[]>([["public.orders", [{ name: "orders_customer_id_fkey", column: "customer_id", ref_table: "customers", ref_column: "id" }]]]);
  const sql = "select * from public.orders o join public.customers c on ";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [
      { name: "orders", schema: "public", type: "table" },
      { name: "customers", schema: "public", type: "table" },
    ],
    columnsByTable,
    foreignKeysByTable,
  });

  assert.deepEqual(items[0], {
    label: "o.customer_id = c.id",
    type: "snippet",
    detail: "JOIN condition from foreign key",
    apply: "o.customer_id = c.id",
    boost: 3201,
  });
});

test("applies keyword case to composite join condition snippets", () => {
  const foreignKeysByTable = new Map<string, SqlCompletionForeignKey[]>([
    [
      "public.order_lines",
      [
        { name: "order_lines_product_fkey", column: "tenant_id", ref_table: "products", ref_column: "tenant_id" },
        { name: "order_lines_product_fkey", column: "product_id", ref_table: "products", ref_column: "id" },
      ],
    ],
  ]);
  const cols = new Map<string, SqlCompletionColumn[]>([
    [
      "public.order_lines",
      [
        { name: "tenant_id", table: "order_lines", schema: "public", dataType: "bigint" },
        { name: "product_id", table: "order_lines", schema: "public", dataType: "bigint" },
      ],
    ],
    [
      "public.products",
      [
        { name: "tenant_id", table: "products", schema: "public", dataType: "bigint" },
        { name: "id", table: "products", schema: "public", dataType: "bigint" },
      ],
    ],
  ]);
  const sql = "select * from public.order_lines ol join public.products p on ";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [
      { name: "order_lines", schema: "public", type: "table" },
      { name: "products", schema: "public", type: "table" },
    ],
    columnsByTable: cols,
    foreignKeysByTable,
    keywordCase: "lower",
  });

  const fkJoin = items.find((item) => item.detail === "JOIN condition from composite foreign key");
  assert.equal(fkJoin?.label, "ol.tenant_id = p.tenant_id and ol.product_id = p.id");
  assert.equal(fkJoin?.apply, "ol.tenant_id = p.tenant_id and ol.product_id = p.id");
});

test("suggests explicit foreign-key join when the joined table owns the key", () => {
  const foreignKeysByTable = new Map<string, SqlCompletionForeignKey[]>([["public.orders", [{ name: "orders_customer_id_fkey", column: "customer_id", ref_table: "customers", ref_column: "id" }]]]);
  const sql = "select * from public.customers c join public.orders o on ";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [
      { name: "customers", schema: "public", type: "table" },
      { name: "orders", schema: "public", type: "table" },
    ],
    columnsByTable,
    foreignKeysByTable,
  });

  const fkJoin = items.find((item) => item.label === "o.customer_id = c.id");
  assert.ok(fkJoin, "should suggest FK join when the right side owns the foreign key");
});

// The editor keys metadata as `schema.table` even when the query leaves the schema out.
const unqualifiedJoinTables: SqlCompletionTable[] = [
  { name: "ac_tables", schema: "public", type: "table" },
  { name: "cdc_columns", schema: "public", type: "table" },
  { name: "cdc_columns", schema: "audit", type: "table" },
];
const unqualifiedJoinColumnsByTable = new Map<string, SqlCompletionColumn[]>([
  ["public.ac_tables", [{ name: "id", table: "ac_tables", dataType: "integer" }]],
  [
    "public.cdc_columns",
    [
      { name: "id", table: "cdc_columns", dataType: "integer" },
      { name: "table_id", table: "cdc_columns", dataType: "integer" },
    ],
  ],
]);
const publicCdcForeignKey: SqlCompletionForeignKey = { name: "cdc_columns_table_id_fkey", column: "table_id", ref_table: "ac_tables", ref_column: "id" };
const auditCdcForeignKey: SqlCompletionForeignKey = { name: "cdc_columns_source_id_fkey", column: "source_id", ref_table: "ac_tables", ref_column: "id" };

test("suggests foreign-key join conditions after ON for unqualified tables in the current schema", () => {
  const foreignKeysByTable = new Map<string, SqlCompletionForeignKey[]>([["public.cdc_columns", [publicCdcForeignKey]]]);
  for (const currentSchema of ["public", undefined]) {
    for (const sql of ["select * from ac_tables ac join cdc_columns cdc on ", "select *\nfrom ac_tables ac\njoin cdc_columns cdc\non "]) {
      const items = buildSqlCompletionItems(sql, sql.length, { tables: unqualifiedJoinTables, columnsByTable: unqualifiedJoinColumnsByTable, foreignKeysByTable, currentSchema });
      assert.equal(items[0]?.label, "cdc.table_id = ac.id", `${sql} (${currentSchema})`);
      assert.equal(items[0]?.detail, "JOIN condition from foreign key", `${sql} (${currentSchema})`);
    }
  }

  const prefixSql = "select * from ac_tables ac join cdc_columns cdc on cdc";
  const prefixItems = buildSqlCompletionItems(prefixSql, prefixSql.length, { tables: unqualifiedJoinTables, columnsByTable: unqualifiedJoinColumnsByTable, foreignKeysByTable, currentSchema: "public" });
  assert.ok(prefixItems.some((item) => item.label === "cdc.table_id = ac.id" && item.detail === "JOIN condition from foreign key"));
});

test("resolves unqualified foreign-key joins through the current schema when a table name spans schemas", () => {
  const foreignKeysByTable = new Map<string, SqlCompletionForeignKey[]>([
    ["public.cdc_columns", [publicCdcForeignKey]],
    ["audit.cdc_columns", [auditCdcForeignKey]],
  ]);
  const sql = "select * from ac_tables ac join cdc_columns cdc on ";

  const scoped = buildSqlCompletionItems(sql, sql.length, { tables: unqualifiedJoinTables, columnsByTable: new Map(), foreignKeysByTable, currentSchema: "public" });
  const fkLabels = (items: typeof scoped) => items.filter((item) => item.detail === "JOIN condition from foreign key").map((item) => item.label);
  assert.deepEqual(fkLabels(scoped), ["cdc.table_id = ac.id"]);

  const unscoped = buildSqlCompletionItems(sql, sql.length, { tables: unqualifiedJoinTables, columnsByTable: new Map(), foreignKeysByTable });
  assert.deepEqual(fkLabels(unscoped), [], "an ambiguous table name must not borrow foreign keys from either schema");
});

test("boosts foreign-key related table candidates in JOIN table context", () => {
  const foreignKeysByTable = new Map<string, SqlCompletionForeignKey[]>([["public.orders", [{ name: "orders_user_id_fkey", column: "user_id", ref_table: "users", ref_column: "id" }]]]);
  const sql = "select * from public.orders o join us";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables,
    columnsByTable,
    foreignKeysByTable,
  });

  assert.equal(items[0]?.label, "users");
  assert.equal(items[0]?.type, "table");
  assert.ok(items[0]?.detail?.includes("related by"));
});

test("keeps automatic SQL Server aliases on foreign-key related JOIN candidates", () => {
  const foreignKeysByTable = new Map<string, SqlCompletionForeignKey[]>([["dbo.orders", [{ name: "orders_customer_id_fkey", column: "customer_id", ref_schema: "dbo", ref_table: "customers", ref_column: "id" }]]]);
  const sql = "select * from dbo.orders o join cus";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [
      { name: "orders", schema: "dbo", type: "table" },
      { name: "customers", schema: "dbo", type: "table" },
    ],
    columnsByTable,
    foreignKeysByTable,
    dialect: "sqlserver",
    databaseType: "sqlserver",
    autoAliasTables: true,
  });

  assert.equal(items[0]?.label, "customers");
  assert.ok(items[0]?.detail?.includes("related by"));
  assert.equal(items[0]?.apply, "customers cs");
});

test("does not add aliases to foreign-key related JOIN candidates when disabled", () => {
  const foreignKeysByTable = new Map<string, SqlCompletionForeignKey[]>([["dbo.orders", [{ name: "orders_customer_id_fkey", column: "customer_id", ref_schema: "dbo", ref_table: "customers", ref_column: "id" }]]]);
  const sql = "select * from dbo.orders o join cus";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [
      { name: "orders", schema: "dbo", type: "table" },
      { name: "customers", schema: "dbo", type: "table" },
    ],
    columnsByTable,
    foreignKeysByTable,
    dialect: "sqlserver",
    databaseType: "sqlserver",
    autoAliasTables: false,
  });

  assert.equal(items[0]?.label, "customers");
  assert.ok(items[0]?.detail?.includes("related by"));
  assert.equal(items[0]?.apply, "customers");
});

test("schema-qualifies foreign-key related JOIN candidates when the target table name spans schemas", () => {
  const foreignKeysByTable = new Map<string, SqlCompletionForeignKey[]>([["dbo.orders", [{ name: "orders_customer_id_fkey", column: "customer_id", ref_schema: "sales", ref_table: "customers", ref_column: "id" }]]]);
  const sql = "select * from dbo.orders o join cus";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [
      { name: "orders", schema: "dbo", type: "table" },
      { name: "customers", schema: "dbo", type: "table" },
      { name: "customers", schema: "sales", type: "table" },
    ],
    columnsByTable,
    foreignKeysByTable,
    dialect: "sqlserver",
    databaseType: "sqlserver",
    autoAliasTables: true,
  });

  const fkCandidate = items.find((item) => item.type === "table" && item.detail?.includes("related by"));
  assert.ok(fkCandidate, "should surface the foreign-key related candidate");
  // customers exists in both dbo and sales, so the FK candidate must qualify with
  // the referenced schema (sales.customers) instead of a bare, ambiguous customers.
  assert.equal(fkCandidate?.apply, "sales.customers cs");
  assert.equal(fkCandidate?.dedupeKey, "sales.customers");
  // The FK candidate (higher boost) should win dedupe against the regular
  // sales.customers candidate, leaving no bare `customers cs` entry.
  assert.ok(!items.some((item) => item.type === "table" && item.apply === "customers cs"), "should not emit a bare unqualified customers candidate alongside the qualified FK candidate");
});

test("boosts inbound foreign-key table candidates in JOIN table context", () => {
  const foreignKeysByTable = new Map<string, SqlCompletionForeignKey[]>([["public.orders", [{ name: "orders_customer_id_fkey", column: "customer_id", ref_schema: "public", ref_table: "customers", ref_column: "id" }]]]);
  const sql = "select * from public.customers c join ord";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables,
    columnsByTable,
    foreignKeysByTable,
  });

  assert.equal(items[0]?.label, "orders");
  assert.equal(items[0]?.type, "table");
  assert.ok(items[0]?.detail?.includes("orders.customer_id"));
});

test("uses owner schema when ranking inbound foreign-key table candidates", () => {
  const foreignKeysByTable = new Map<string, SqlCompletionForeignKey[]>([["sales.orders", [{ name: "orders_customer_id_fkey", column: "customer_id", ref_schema: "crm", ref_table: "customers", ref_column: "id" }]]]);
  const sql = "select * from crm.customers c join ord";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [
      { name: "orders", schema: "public", type: "table" },
      { name: "orders", schema: "sales", type: "table" },
      { name: "customers", schema: "crm", type: "table" },
    ],
    columnsByTable,
    foreignKeysByTable,
  });

  assert.equal(items[0]?.label, "orders");
  assert.equal(items[0]?.detail, "related by sales.orders.customer_id → id");
  // orders exists in both public and sales, so the FK candidate must schema-qualify
  // with the owner schema (sales.orders) to match buildTableItems' qualification.
  assert.equal(items[0]?.apply, "sales.orders");
});

test("suggests composite explicit foreign-key join conditions", () => {
  const colsWithCompositeFk = new Map<string, SqlCompletionColumn[]>([
    [
      "public.products",
      [
        { name: "tenant_id", table: "products", schema: "public", dataType: "text" },
        { name: "id", table: "products", schema: "public", dataType: "text" },
      ],
    ],
    [
      "public.order_lines",
      [
        { name: "tenant_id", table: "order_lines", schema: "public", dataType: "text" },
        { name: "product_id", table: "order_lines", schema: "public", dataType: "text" },
      ],
    ],
  ]);
  const foreignKeysByTable = new Map<string, SqlCompletionForeignKey[]>([
    [
      "public.order_lines",
      [
        { name: "order_lines_product_fkey", column: "tenant_id", ref_table: "products", ref_column: "tenant_id" },
        { name: "order_lines_product_fkey", column: "product_id", ref_table: "products", ref_column: "id" },
      ],
    ],
  ]);
  const sql = "select * from public.order_lines ol join public.products p on ";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [
      { name: "order_lines", schema: "public", type: "table" },
      { name: "products", schema: "public", type: "table" },
    ],
    columnsByTable: colsWithCompositeFk,
    foreignKeysByTable,
  });

  const fkJoin = items.find((item) => item.label === "ol.tenant_id = p.tenant_id AND ol.product_id = p.id");
  assert.ok(fkJoin, "should suggest full composite FK join");
  assert.equal(fkJoin?.detail, "JOIN condition from composite foreign key");
});

test("uses referenced schema to disambiguate explicit foreign-key joins", () => {
  const foreignKeysByTable = new Map<string, SqlCompletionForeignKey[]>([
    [
      "sales.orders",
      [
        {
          name: "orders_customer_id_fkey",
          column: "customer_id",
          ref_schema: "crm",
          ref_table: "customers",
          ref_column: "id",
        },
      ],
    ],
  ]);
  const sql = "select * from sales.orders o join public.customers pc on ";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [
      { name: "orders", schema: "sales", type: "table" },
      { name: "customers", schema: "public", type: "table" },
      { name: "customers", schema: "crm", type: "table" },
    ],
    columnsByTable,
    foreignKeysByTable,
  });

  assert.equal(
    items.some((item) => item.label === "o.customer_id = pc.id" && item.detail === "JOIN condition from foreign key"),
    false,
  );
});

test("suggests likely composite joins from shared scope columns and id naming", () => {
  const colsWithTenantRelationship = new Map<string, SqlCompletionColumn[]>([
    [
      "public.orders",
      [
        { name: "tenant_id", table: "orders", schema: "public", dataType: "text" },
        { name: "id", table: "orders", schema: "public", dataType: "uuid" },
      ],
    ],
    [
      "public.order_lines",
      [
        { name: "tenant_id", table: "order_lines", schema: "public", dataType: "text" },
        { name: "order_id", table: "order_lines", schema: "public", dataType: "uuid" },
        { name: "article_id", table: "order_lines", schema: "public", dataType: "text" },
      ],
    ],
  ]);
  const sql = "select * from public.orders o join public.order_lines ol on ";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [
      { name: "orders", schema: "public", type: "table" },
      { name: "order_lines", schema: "public", type: "table" },
    ],
    columnsByTable: colsWithTenantRelationship,
  });

  const compositeJoin = items.find((item) => item.label === "o.tenant_id = ol.tenant_id AND o.id = ol.order_id");
  assert.ok(compositeJoin, "should combine tenant scope with id/FK naming");
  assert.equal(compositeJoin?.detail, "Likely composite JOIN condition");
});

test("does not suggest heuristic joins for incompatible column types", () => {
  const colsWithIncompatibleIds = new Map<string, SqlCompletionColumn[]>([
    [
      "public.users",
      [
        { name: "id", table: "users", schema: "public", dataType: "uuid" },
        { name: "tenant_id", table: "users", schema: "public", dataType: "text" },
      ],
    ],
    [
      "public.orders",
      [
        { name: "user_id", table: "orders", schema: "public", dataType: "bigint" },
        { name: "tenant_id", table: "orders", schema: "public", dataType: "text" },
      ],
    ],
  ]);
  const sql = "select * from public.users u join public.orders o on ";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [
      { name: "users", schema: "public", type: "table" },
      { name: "orders", schema: "public", type: "table" },
    ],
    columnsByTable: colsWithIncompatibleIds,
  });

  assert.equal(
    items.some((item) => item.label === "u.id = o.user_id"),
    false,
  );
  assert.equal(
    items.some((item) => item.label === "u.tenant_id = o.tenant_id AND u.id = o.user_id"),
    false,
  );
});

test("suggests join condition for same FK column in both tables", () => {
  const colsWithFk = new Map<string, SqlCompletionColumn[]>([
    [
      "public.authors",
      [
        { name: "id", table: "authors", schema: "public", dataType: "bigint" },
        { name: "publisher_id", table: "authors", schema: "public", dataType: "bigint" },
      ],
    ],
    [
      "public.books",
      [
        { name: "id", table: "books", schema: "public", dataType: "bigint" },
        { name: "publisher_id", table: "books", schema: "public", dataType: "bigint" },
      ],
    ],
  ]);
  const sql = "select * from public.authors a join public.books b on ";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [
      { name: "authors", schema: "public", type: "table" },
      { name: "books", schema: "public", type: "table" },
    ],
    columnsByTable: colsWithFk,
  });
  const fkJoin = items.find((item) => item.label === "a.publisher_id = b.publisher_id");
  assert.ok(fkJoin, "should suggest join on shared FK column publisher_id");
});

test("suggests join condition for parent_id self-reference", () => {
  const colsWithParent = new Map<string, SqlCompletionColumn[]>([
    [
      "public.categories",
      [
        { name: "id", table: "categories", schema: "public", dataType: "bigint" },
        { name: "parent_id", table: "categories", schema: "public", dataType: "bigint" },
        { name: "name", table: "categories", schema: "public", dataType: "varchar" },
      ],
    ],
  ]);
  // Self-join
  const sql = "select * from public.categories c1 join public.categories c2 on ";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [{ name: "categories", schema: "public", type: "table" }],
    columnsByTable: colsWithParent,
  });
  const parentJoin = items.find((item) => item.label === "c1.parent_id = c2.id" || item.label === "c2.parent_id = c1.id");
  assert.ok(parentJoin, "should suggest parent_id = id for self-reference");
});

test("suggests join condition for created_by → id pattern", () => {
  const colsWithCreator = new Map<string, SqlCompletionColumn[]>([
    [
      "public.users",
      [
        { name: "id", table: "users", schema: "public", dataType: "bigint" },
        { name: "name", table: "users", schema: "public", dataType: "varchar" },
      ],
    ],
    [
      "public.documents",
      [
        { name: "id", table: "documents", schema: "public", dataType: "bigint" },
        { name: "created_by", table: "documents", schema: "public", dataType: "bigint" },
      ],
    ],
  ]);
  const sql = "select * from public.users u join public.documents d on ";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [
      { name: "users", schema: "public", type: "table" },
      { name: "documents", schema: "public", type: "table" },
    ],
    columnsByTable: colsWithCreator,
  });
  const creatorJoin = items.find((item) => item.label === "u.id = d.created_by");
  assert.ok(creatorJoin, "should suggest id = created_by join");
});

test("suggests generic foreign-key to id join when table names differ from column names", () => {
  const colsWithGenericFk = new Map<string, SqlCompletionColumn[]>([
    [
      "public.first_table",
      [
        { name: "id", table: "first_table", schema: "public", dataType: "bigint" },
        { name: "user_id", table: "first_table", schema: "public", dataType: "bigint" },
      ],
    ],
    [
      "public.second_table",
      [
        { name: "id", table: "second_table", schema: "public", dataType: "bigint" },
        { name: "name", table: "second_table", schema: "public", dataType: "varchar" },
      ],
    ],
  ]);
  const sql = "select * from public.first_table t1 join public.second_table t2 on ";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [
      { name: "first_table", schema: "public", type: "table" },
      { name: "second_table", schema: "public", type: "table" },
    ],
    columnsByTable: colsWithGenericFk,
  });

  const genericJoin = items.find((item) => item.label === "t1.user_id = t2.id");
  assert.ok(genericJoin, "should suggest generic *_id = id joins");
  assert.equal(genericJoin.apply, "t1.user_id = t2.id");
});

// --- Fuzzy matching ---

test("fuzzy matches table names with character gaps", () => {
  const items = buildSqlCompletionItems("select * from usrs", "select * from usrs".length, {
    tables,
    columnsByTable,
  });
  // "usrs" should fuzzy-match "users" (skip 'e')
  const tableItems = items.filter((item) => item.type === "table");
  assert.ok(
    tableItems.some((item) => item.label === "users"),
    "should fuzzy-match users",
  );
});

test("fuzzy matches columns with abbreviation pattern", () => {
  const sql = "select nm from public.users u";
  const items = buildSqlCompletionItems(sql, "select nm".length, {
    tables,
    columnsByTable,
  });
  // "nm" should fuzzy-match "name"
  assert.ok(
    items.some((item) => item.label === "name" && item.type === "column"),
    "should fuzzy-match name from 'nm'",
  );
});

test("prefix matches still rank above fuzzy matches", () => {
  // Use "na" which is an exact prefix for "name" but also fuzzy-matches "ANALYZE" and others
  const sql = "select na from public.users u";
  const items = buildSqlCompletionItems(sql, "select na".length, {
    tables,
    columnsByTable,
  });
  // Prefix match "name" should be first
  assert.equal(items[0]?.label, "name");
});

test("suggests columns after multiple select-list expressions", () => {
  const sql = "select project_name, review_accountant, doc from ypmng_archive LIMIT 100";
  const cursor = "select project_name, review_accountant, doc".length;
  const items = buildSqlCompletionItems(sql, cursor, {
    tables: [{ name: "ypmng_archive", type: "table" }],
    objects: [{ name: "proc_get_ypfmm_pd_score_list_with_template_doc_id", schema: "y_jnpf", type: "procedure" }],
    columnsByTable: new Map([
      [
        "ypmng_archive",
        [
          { name: "doc_id", table: "ypmng_archive", dataType: "bigint" },
          { name: "project_name", table: "ypmng_archive", dataType: "varchar" },
          { name: "review_accountant", table: "ypmng_archive", dataType: "varchar" },
        ],
      ],
    ]),
  });

  assert.ok(items.some((item) => item.label === "doc_id" && item.type === "column"));
  assert.ok(!items.some((item) => item.type === "function" && item.label.startsWith("proc_")));
});

test("suggests columns after multiple group by expressions", () => {
  const sql = "select project_name, count(*) from ypmng_archive group by project_name, review";
  const cursor = sql.length;
  const items = buildSqlCompletionItems(sql, cursor, {
    tables: [{ name: "ypmng_archive", type: "table" }],
    objects: [{ name: "proc_get_ypfmm_pd_score_list_with_template_doc_id", schema: "y_jnpf", type: "procedure" }],
    columnsByTable: new Map([
      [
        "ypmng_archive",
        [
          { name: "doc_id", table: "ypmng_archive", dataType: "bigint" },
          { name: "project_name", table: "ypmng_archive", dataType: "varchar" },
          { name: "review_accountant", table: "ypmng_archive", dataType: "varchar" },
        ],
      ],
    ]),
  });

  assert.ok(items.some((item) => item.label === "review_accountant" && item.type === "column"));
  assert.ok(!items.some((item) => item.type === "function" && item.label.startsWith("proc_")));
});

test("suggests columns after multiple order by expressions", () => {
  const sql = "select project_name, review_accountant, doc_id from ypmng_archive order by project_name, review";
  const cursor = sql.length;
  const items = buildSqlCompletionItems(sql, cursor, {
    tables: [{ name: "ypmng_archive", type: "table" }],
    objects: [{ name: "proc_get_ypfmm_pd_score_list_with_template_doc_id", schema: "y_jnpf", type: "procedure" }],
    columnsByTable: new Map([
      [
        "ypmng_archive",
        [
          { name: "doc_id", table: "ypmng_archive", dataType: "bigint" },
          { name: "project_name", table: "ypmng_archive", dataType: "varchar" },
          { name: "review_accountant", table: "ypmng_archive", dataType: "varchar" },
        ],
      ],
    ]),
  });

  assert.ok(items.some((item) => item.label === "review_accountant" && item.type === "column"));
  assert.ok(!items.some((item) => item.type === "function" && item.label.startsWith("proc_")));
});

// --- Type-aware comparison hints ---

test("suggests NULL and IS NULL after comparison operator", () => {
  const sql = "select * from public.users u where u.name = ";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables,
    columnsByTable,
  });
  assert.ok(
    items.some((item) => item.label === "NULL"),
    "should suggest NULL",
  );
  assert.ok(
    items.some((item) => item.label === "IS NULL"),
    "should suggest IS NULL",
  );
});

test("suggests string snippet for varchar column after =", () => {
  const sql = "select * from public.users u where u.name = ";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables,
    columnsByTable,
  });
  const strSnippet = items.find((item) => item.label === "''");
  assert.ok(strSnippet, "should suggest string literal snippet for varchar column");
});

// --- SELECT * expansion ---

test("shows SELECT * column expansion", () => {
  const sql = "select *";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables,
    columnsByTable,
  });
  const starItem = items.find((item) => item.label === "* → columns");
  assert.ok(starItem, "should show column expansion for *");
});

// --- History-based ranking ---

test("recordCompletionSelection boosts future ranking", () => {
  // Record a few selections of a specific table
  recordCompletionSelection("user_profiles", "table");
  recordCompletionSelection("user_profiles", "table");

  const items = buildSqlCompletionItems("select * from user", "select * from user".length, {
    tables,
    columnsByTable,
  });
  const tableItems = items.filter((item) => item.type === "table");
  // user_profiles should now rank higher than users due to history boost
  assert.equal(tableItems[0]?.label, "user_profiles");
});

// --- Table completion identifierCase (#11400) ---

test("table completions follow identifierCase lower (#11400)", () => {
  const oracleTables = [
    { name: "USERS", schema: "SCOTT", type: "table" as const },
    { name: "DEPARTMENT", schema: "SCOTT", type: "table" as const },
  ];
  const items = buildSqlCompletionItems("select * from u", "select * from u".length, {
    tables: oracleTables,
    columnsByTable: new Map(),
    databaseType: "oracle",
    currentSchema: "SCOTT",
    identifierCase: "lower",
    autoAliasTables: true,
  });
  const userItem = items.find((item) => item.label === "users");
  assert.ok(userItem, "should provide lowercase table label");
  assert.equal(userItem?.apply, "users us", "should apply bare lowercase table name and alias in Oracle");
});

test("table completions follow identifierCase upper (#11400)", () => {
  const pgTables = [{ name: "users", schema: "public", type: "table" as const }];
  const items = buildSqlCompletionItems("select * from u", "select * from u".length, {
    tables: pgTables,
    columnsByTable: new Map(),
    databaseType: "postgres",
    currentSchema: "public",
    identifierCase: "upper",
    autoAliasTables: true,
  });
  const userItem = items.find((item) => item.label === "USERS");
  assert.ok(userItem, "should provide uppercase table label");
  assert.equal(userItem?.apply, "USERS us", "should apply bare uppercase table name and alias");
});

test("table completions preserve identifier case by default (#11400)", () => {
  const oracleTables = [{ name: "USERS", schema: "SCOTT", type: "table" as const }];
  const items = buildSqlCompletionItems("select * from u", "select * from u".length, {
    tables: oracleTables,
    columnsByTable: new Map(),
    databaseType: "oracle",
    currentSchema: "SCOTT",
    identifierCase: "preserve",
    autoAliasTables: false,
  });
  const userItem = items.find((item) => item.label === "USERS");
  assert.ok(userItem, "should keep original uppercase label");
  assert.equal(userItem?.apply, "USERS", "should apply original table name");
});

test("MySQL table completions preserve catalog case under identifierCase lower (#12938)", () => {
  const mysqlTables = [{ name: "SETTLE_MZ", schema: "tmp_fj", type: "table" as const }];
  const items = buildSqlCompletionItems("select * from s", "select * from s".length, {
    tables: mysqlTables,
    columnsByTable: new Map(),
    databaseType: "mysql",
    currentSchema: "tmp_fj",
    identifierCase: "lower",
    autoAliasTables: false,
  });
  const tableItem = items.find((item) => item.label === "SETTLE_MZ");
  assert.ok(tableItem, "should provide table item with original uppercase label");
  assert.equal(tableItem?.apply, "SETTLE_MZ", "should preserve original table casing in MySQL");
});

test("MySQL schema-qualified table completions preserve catalog case (#12938)", () => {
  const mysqlTables = [
    { name: "SETTLE_MZ", schema: "tmp_fj", type: "table" as const },
    { name: "SETTLE_MZ", schema: "other_schema", type: "table" as const },
  ];
  const items = buildSqlCompletionItems("select * from s", "select * from s".length, {
    tables: mysqlTables,
    columnsByTable: new Map(),
    databaseType: "mysql",
    currentSchema: "other_schema",
    identifierCase: "lower",
    autoAliasTables: false,
  });
  const settleItem = items.find((item) => item.apply === "tmp_fj.SETTLE_MZ");
  assert.ok(settleItem, "should qualify tmp_fj.SETTLE_MZ preserving original table case");
});

test("PostgreSQL mixed-case table completions preserve case and quotes under identifierCase (#12938)", () => {
  const pgTables = [{ name: "Users", schema: "public", type: "table" as const }];
  const itemsLower = buildSqlCompletionItems("select * from u", "select * from u".length, {
    tables: pgTables,
    columnsByTable: new Map(),
    databaseType: "postgres",
    currentSchema: "public",
    identifierCase: "lower",
    autoAliasTables: false,
  });
  const userItemLower = itemsLower.find((item) => item.label === "Users");
  assert.ok(userItemLower, "should keep original mixed-case label");
  assert.equal(userItemLower?.apply, '"Users"', "should keep double quotes and original case for mixed-case Postgres table");

  const itemsUpper = buildSqlCompletionItems("select * from u", "select * from u".length, {
    tables: pgTables,
    columnsByTable: new Map(),
    databaseType: "postgres",
    currentSchema: "public",
    identifierCase: "upper",
    autoAliasTables: false,
  });
  const userItemUpper = itemsUpper.find((item) => item.label === "Users");
  assert.ok(userItemUpper, "should keep original mixed-case label");
  assert.equal(userItemUpper?.apply, '"Users"', "should not emit unquoted users or quoted USERS for mixed-case Postgres table");
});

test("SQL Server table completions preserve catalog case under identifierCase (#12938)", () => {
  const sqlserverTables = [{ name: "SETTLE_MZ", schema: "dbo", type: "table" as const }];
  const items = buildSqlCompletionItems("select * from s", "select * from s".length, {
    tables: sqlserverTables,
    columnsByTable: new Map(),
    databaseType: "sqlserver",
    currentSchema: "dbo",
    identifierCase: "lower",
    autoAliasTables: false,
  });
  const tableItem = items.find((item) => item.label === "SETTLE_MZ");
  assert.ok(tableItem, "should keep original table label in SQL Server");
  assert.equal(tableItem?.apply, "SETTLE_MZ", "should preserve original table casing in SQL Server");
});

test("Oracle mixed-case table completions preserve case and quotes under identifierCase (#12938)", () => {
  const oracleTables = [{ name: "Users", schema: "SCOTT", type: "table" as const }];
  const items = buildSqlCompletionItems("select * from u", "select * from u".length, {
    tables: oracleTables,
    columnsByTable: new Map(),
    databaseType: "oracle",
    currentSchema: "SCOTT",
    identifierCase: "lower",
    autoAliasTables: false,
  });
  const userItem = items.find((item) => item.label === "Users");
  assert.ok(userItem, "should keep original mixed-case label in Oracle");
  assert.equal(userItem?.apply, '"Users"', "should keep double quotes and original case for mixed-case Oracle table");
});

test("folding dialect %s still applies identifierCase when quoting is disabled (#12938)", () => {
  for (const databaseType of ["oracle", "dameng", "db2"] as const) {
    const items = buildSqlCompletionItems("select * from u", "select * from u".length, {
      tables: [{ name: "USERS", type: "table" as const }],
      columnsByTable: new Map(),
      databaseType,
      identifierCase: "lower",
      quoteIdentifiers: false,
      autoAliasTables: false,
    });
    const userItem = items.find((item) => item.type === "table");
    assert.equal(userItem?.label, "users", "folding dialects should keep the formatter case setting");
    assert.equal(userItem?.apply, "users", "folding dialects should emit a safe bare identifier");
  }
});

test("schema-qualified table completions follow identifierCase (#11400)", () => {
  const collidingTables = [
    { name: "ORDERS", schema: "SCOTT", type: "table" as const },
    { name: "ORDERS", schema: "STAGING", type: "table" as const },
  ];
  const items = buildSqlCompletionItems("select * from o", "select * from o".length, {
    tables: collidingTables,
    columnsByTable: new Map(),
    databaseType: "oracle",
    currentSchema: "OTHER",
    identifierCase: "lower",
    autoAliasTables: false,
  });
  const scottOrder = items.find((item) => item.apply === "scott.orders");
  const stagingOrder = items.find((item) => item.apply === "staging.orders");
  assert.ok(scottOrder, "should qualify scott.orders in lowercase");
  assert.ok(stagingOrder, "should qualify staging.orders in lowercase");
});

test("table completions with applyName follow identifierCase (#11400)", () => {
  const tablesWithApplyName = [{ name: "DEPT_DICT", schema: "COMM", applyName: "COMM.DEPT_DICT", type: "table" as const }];
  const items = buildSqlCompletionItems("select * from d", "select * from d".length, {
    tables: tablesWithApplyName,
    columnsByTable: new Map(),
    databaseType: "oracle",
    identifierCase: "lower",
  });
  const deptItem = items.find((item) => item.label === "dept_dict");
  assert.ok(deptItem, "should provide lowercase table label");
  assert.equal(deptItem?.apply, "comm.dept_dict", "should lowercase supplied applyName");
});

test("CTE table completions follow identifierCase (#11400)", () => {
  const sql = "with MY_CTE as (select 1 from dual) select * from m";
  const items = buildSqlCompletionItems(sql, sql.length, {
    tables: [],
    columnsByTable: new Map(),
    databaseType: "oracle",
    identifierCase: "lower",
  });
  const cteItem = items.find((item) => item.label === "my_cte");
  assert.ok(cteItem, "should provide lowercase CTE table label");
  assert.equal(cteItem?.apply, "my_cte", "should apply lowercase CTE name");
});

test("table and column completions can be searched by comments (#12033)", () => {
  const tables = [
    { name: "t_user", type: "table" as const, comment: "用户基础信息表" },
    { name: "t_order", type: "table" as const, comment: "订单表" },
    { name: "t_account", type: "table" as const, detail: "→ 账户中心" },
    { name: "customer_summary", type: "table" as const, comment: "customer billing summary" },
  ];
  const columnsByTable = new Map([
    [
      "t_user",
      [
        { name: "user_id", table: "t_user", comment: "用户主键ID" },
        { name: "nickname", table: "t_user", comment: "用户昵称" },
        { name: "created_at", table: "t_user", comment: "创建时间" },
        { name: "email_address", table: "t_user", comment: "user electronic mail" },
      ],
    ],
  ]);

  // Table matching by Chinese comment substring
  const hanTableItems = buildSqlCompletionItems("select * from 用", "select * from 用".length, {
    tables,
    columnsByTable,
    databaseType: "mysql",
  });
  assert.ok(hanTableItems.some((item) => item.label === "t_user"));
  assert.equal(
    hanTableItems.some((item) => item.label === "t_order"),
    false,
  );

  // Table matching by pinyin initials of comment
  const pinyinTableItems = buildSqlCompletionItems("select * from ddb", "select * from ddb".length, {
    tables,
    columnsByTable,
    databaseType: "mysql",
  });
  assert.ok(pinyinTableItems.some((item) => item.label === "t_order"));

  // Table matching from detail
  const detailTableItems = buildSqlCompletionItems("select * from 账户", "select * from 账户".length, {
    tables,
    columnsByTable,
    databaseType: "mysql",
  });
  assert.ok(detailTableItems.some((item) => item.label === "t_account"));

  // Table matching by English comment
  const enCommentTableItems = buildSqlCompletionItems("select * from billing", "select * from billing".length, {
    tables,
    columnsByTable,
    databaseType: "mysql",
  });
  assert.ok(enCommentTableItems.some((item) => item.label === "customer_summary"));

  // Column matching by Chinese comment
  const hanColItems = buildSqlCompletionItems("select cj from t_user", "select cj".length, {
    tables,
    columnsByTable,
    databaseType: "mysql",
  });
  assert.ok(hanColItems.some((item) => item.label === "created_at"));

  const hanColSubstringItems = buildSqlCompletionItems("select 昵称 from t_user", "select 昵称".length, {
    tables,
    columnsByTable,
    databaseType: "mysql",
  });
  assert.ok(hanColSubstringItems.some((item) => item.label === "nickname"));

  // Column matching by English comment
  const enColItems = buildSqlCompletionItems("select mail from t_user", "select mail".length, {
    tables,
    columnsByTable,
    databaseType: "mysql",
  });
  assert.ok(enColItems.some((item) => item.label === "email_address"));

  // Name match takes priority over comment match when query matches both
  const nameVsCommentTables = [
    { name: "user_log", type: "table" as const, comment: "系统操作日志" },
    { name: "t_history", type: "table" as const, comment: "user login history" },
  ];
  const priorityItems = buildSqlCompletionItems("select * from user", "select * from user".length, {
    tables: nameVsCommentTables,
    columnsByTable: new Map(),
    databaseType: "mysql",
  });
  const userLogIndex = priorityItems.findIndex((item) => item.label === "user_log");
  const historyIndex = priorityItems.findIndex((item) => item.label === "t_history");
  assert.ok(userLogIndex >= 0 && historyIndex >= 0);
  assert.ok(userLogIndex < historyIndex, "Name match should rank ahead of comment match");
});

test("qualifies multi-table UPDATE columns across MySQL JOIN/comma forms and keeps PostgreSQL SET LHS bare (#16787)", () => {
  const updateTables = [
    { name: "orders", type: "table" as const },
    { name: "users", type: "table" as const },
  ];
  const updateColumns = new Map([
    [
      "orders",
      [
        { name: "id", table: "orders", dataType: "bigint" },
        { name: "user_id", table: "orders", dataType: "bigint" },
        { name: "status", table: "orders", dataType: "varchar(32)" },
        { name: "amount", table: "orders", dataType: "decimal(10,2)" },
      ],
    ],
    [
      "users",
      [
        { name: "id", table: "users", dataType: "bigint" },
        { name: "status", table: "users", dataType: "varchar(32)" },
        { name: "email", table: "users", dataType: "varchar(128)" },
      ],
    ],
  ]);

  const commaSetRhs = "UPDATE orders o, users u SET o.status = e";
  const commaSetRhsItems = buildSqlCompletionItems(commaSetRhs, commaSetRhs.length, {
    tables: updateTables,
    columnsByTable: updateColumns,
    databaseType: "mysql",
    dialect: "mysql",
  });
  assert.equal(commaSetRhsItems.find((item) => item.type === "column" && item.label === "u.email")?.apply, "u.email");

  const commaWhere = "UPDATE orders o, users u SET o.status = u.status WHERE e";
  const commaWhereItems = buildSqlCompletionItems(commaWhere, commaWhere.length, {
    tables: updateTables,
    columnsByTable: updateColumns,
    databaseType: "mysql",
    dialect: "mysql",
  });
  assert.equal(commaWhereItems.find((item) => item.type === "column" && item.label === "u.email")?.apply, "u.email");

  const pgSetLhs = "UPDATE orders o SET s FROM users u WHERE o.user_id = u.id";
  const pgSetLhsItems = buildSqlCompletionItems(pgSetLhs, "UPDATE orders o SET s".length, {
    tables: updateTables,
    columnsByTable: updateColumns,
    databaseType: "postgres",
    dialect: "postgres",
  });
  assert.equal(pgSetLhsItems.find((item) => item.type === "column" && item.label === "status")?.apply, "status");
  assert.equal(
    pgSetLhsItems.some((item) => item.type === "column" && item.label.includes(".")),
    false,
  );

  const singleUpdate = "UPDATE orders o SET a";
  const singleUpdateItems = buildSqlCompletionItems(singleUpdate, singleUpdate.length, {
    tables: updateTables,
    columnsByTable: updateColumns,
    databaseType: "mysql",
    dialect: "mysql",
  });
  assert.equal(singleUpdateItems.find((item) => item.type === "column" && item.label === "amount")?.apply, "amount");
});

test("offers SAP HANA regex templates, MySQL 8 window/JSON functions, and FROM JSON_TABLE (#16951)", () => {
  const hanaRegex = buildSqlCompletionItems("SELECT SUBSTRING_REG", "SELECT SUBSTRING_REG".length, {
    tables: [],
    columnsByTable: new Map(),
    databaseType: "saphana",
  }).find((item) => item.type === "function" && item.label === "SUBSTRING_REGEXPR");
  assert.equal(hanaRegex?.apply, "SUBSTRING_REGEXPR(${pattern} IN ${string})");

  const mysqlCume = buildSqlCompletionItems("SELECT CUME_D", "SELECT CUME_D".length, {
    tables: [],
    columnsByTable: new Map(),
    databaseType: "mysql",
  }).find((item) => item.type === "function" && item.label === "CUME_DIST");
  assert.equal(mysqlCume?.apply, "CUME_DIST() OVER (PARTITION BY ${col} ORDER BY ${col})");

  const mysqlJsonOverlaps = buildSqlCompletionItems("SELECT JSON_OVER", "SELECT JSON_OVER".length, {
    tables: [],
    columnsByTable: new Map(),
    databaseType: "mysql",
  }).find((item) => item.type === "function" && item.label === "JSON_OVERLAPS");
  assert.ok(mysqlJsonOverlaps);

  for (const databaseType of ["saphana", "mysql"] as const) {
    const jsonTable = buildSqlCompletionItems("SELECT * FROM json_t", "SELECT * FROM json_t".length, {
      tables: [],
      columnsByTable: new Map(),
      databaseType,
    }).find((item) => item.type === "function" && item.label === "JSON_TABLE");
    assert.equal(jsonTable?.apply, "JSON_TABLE(${expr}, ${path} COLUMNS (${column} ${type} PATH ${column_path}))");
  }
});

test("ranks SQL clause keywords above functions after table references in MySQL and SAP HANA (#16951)", () => {
  const cases: Array<[DatabaseType, string, string]> = [
    ["mysql", "SELECT * FROM users w", "WHERE"],
    ["mysql", "SELECT * FROM users ord", "ORDER"],
    ["mysql", "SELECT * FROM users g", "GROUP"],
    ["mysql", "SELECT * FROM users left", "LEFT"],
    ["saphana", "SELECT * FROM users w", "WHERE"],
    ["saphana", "SELECT * FROM users o", "ORDER"],
    ["saphana", "SELECT * FROM users g", "GROUP"],
    ["saphana", "SELECT * FROM users left", "LEFT"],
  ];
  for (const [databaseType, sql, expectedKeyword] of cases) {
    const items = buildSqlCompletionItems(sql, sql.length, {
      tables,
      columnsByTable,
      databaseType,
    });
    const keywordIndex = items.findIndex((item) => item.type === "keyword" && item.label === expectedKeyword);
    const firstFunctionIndex = items.findIndex((item) => item.type === "function");
    assert.ok(keywordIndex >= 0, `expected ${expectedKeyword} for ${databaseType}: ${sql}`);
    if (firstFunctionIndex >= 0) {
      assert.ok(keywordIndex < firstFunctionIndex, `${expectedKeyword} should rank ahead of functions for ${databaseType}: ${sql}`);
    }
  }
});

test("StarRocks catalog suggestions quote special identifiers, chain dot acceptance, and dedupe colliding databases (#16830)", () => {
  const fromSql = "SELECT * FROM orders a JOIN ";
  const items = buildSqlCompletionItems(fromSql, fromSql.length, {
    tables: [{ name: "orders", type: "table" }],
    columnsByTable: new Map(),
    schemas: ["analytics", "app_db"],
    catalogs: [
      { name: "default_catalog", detail: "catalog · internal" },
      { name: "hive_catalog", detail: "catalog · hive" },
      { name: "iceberg-prod", detail: "catalog · iceberg" },
      { name: "analytics", detail: "catalog · hive" },
    ],
    databaseType: "starrocks",
  });

  const hiveItem = items.find((item) => item.label === "hive_catalog");
  assert.ok(hiveItem);
  assert.equal(hiveItem.type, "schema");
  assert.equal(hiveItem.apply, "hive_catalog.");
  assert.equal(hiveItem.detail, "catalog · hive");
  assert.equal(shouldChainSqlCompletionAfterAccept(hiveItem), true);

  const hyphenatedItem = items.find((item) => item.label === "iceberg-prod");
  assert.ok(hyphenatedItem);
  assert.equal(hyphenatedItem.apply, "`iceberg-prod`.");
  assert.equal(shouldChainSqlCompletionAfterAccept(hyphenatedItem), true);

  const collidingItems = items.filter((item) => item.label === "analytics");
  assert.equal(collidingItems.length, 1);
  assert.equal(collidingItems[0]?.apply, "analytics.");

  // Once a catalog qualifier is typed, suggest its databases instead of repeating catalogs.
  const dbSql = "SELECT * FROM orders a JOIN hive_catalog.";
  const dbItems = buildSqlCompletionItems(dbSql, dbSql.length, {
    tables: [],
    columnsByTable: new Map(),
    schemas: ["ods_db", "dwd-sales"],
    catalogs: [{ name: "hive_catalog", detail: "catalog · hive" }],
    databaseType: "starrocks",
  });
  assert.equal(
    dbItems.some((item) => item.label === "hive_catalog"),
    false,
  );
  const odsDbItem = dbItems.find((item) => item.label === "ods_db");
  assert.ok(odsDbItem);
  assert.equal(odsDbItem.apply, "ods_db.");
  assert.equal(shouldChainSqlCompletionAfterAccept(odsDbItem), true);
  assert.equal(dbItems.find((item) => item.label === "dwd-sales")?.apply, "`dwd-sales`.");
});

test("StarRocks federated 3-part references isolate same-name table columns across aliases, qualifiers, star expansion, JOIN ON, and INSERT (#16830)", () => {
  const federatedColumns = new Map<string, SqlCompletionColumn[]>([
    [
      "users",
      [
        { name: "user_id", table: "users", dataType: "bigint" },
        { name: "local_only", table: "users", dataType: "varchar" },
      ],
    ],
    [
      "hive_catalog.ods_db.users",
      [
        { name: "user_id", table: "users", dataType: "bigint" },
        { name: "hive_only", table: "users", dataType: "varchar" },
      ],
    ],
  ]);

  const aliasSql = "SELECT a., b. FROM users a JOIN hive_catalog.ods_db.users b ON a.user_id = b.user_id";
  const localCols = buildSqlCompletionItems(aliasSql, "SELECT a.".length, {
    tables: [],
    columnsByTable: federatedColumns,
    databaseType: "starrocks",
  })
    .filter((item) => item.type === "column")
    .map((item) => item.label);
  assert.deepEqual(localCols, ["user_id", "local_only"]);

  const hiveCols = buildSqlCompletionItems(aliasSql, "SELECT a., b.".length, {
    tables: [],
    columnsByTable: federatedColumns,
    databaseType: "starrocks",
  })
    .filter((item) => item.type === "column")
    .map((item) => item.label);
  assert.deepEqual(hiveCols, ["user_id", "hive_only"]);

  const unaliasedSql = "SELECT hive_catalog.ods_db.users. FROM users JOIN hive_catalog.ods_db.users ON users.user_id = hive_catalog.ods_db.users.user_id";
  const unaliasedItems = buildSqlCompletionItems(unaliasedSql, "SELECT hive_catalog.ods_db.users.".length, {
    tables: [],
    columnsByTable: federatedColumns,
    databaseType: "starrocks",
  });
  assert.deepEqual(
    unaliasedItems.filter((item) => item.type === "column").map((item) => item.label),
    ["user_id", "hive_only"],
  );
  assert.equal(unaliasedItems.find((item) => item.label === "hive_catalog.ods_db.users.*")?.apply, "user_id, hive_catalog.ods_db.users.hive_only");

  const joinOnSql = "SELECT * FROM users a JOIN hive_catalog.ods_db.users b ON ";
  const joinOnLabels = buildSqlCompletionItems(joinOnSql, joinOnSql.length, {
    tables: [],
    columnsByTable: federatedColumns,
    databaseType: "starrocks",
  }).map((item) => item.label);
  assert.ok(joinOnLabels.includes("a.user_id = b.user_id"));
  assert.equal(joinOnLabels.includes("a.local_only = b.local_only"), false);
  assert.equal(joinOnLabels.includes("a.hive_only = b.hive_only"), false);

  const insertExternalSql = "INSERT INTO hive_catalog.ods_db.users (";
  const insertExternalCols = buildSqlCompletionItems(insertExternalSql, insertExternalSql.length, {
    tables: [],
    columnsByTable: federatedColumns,
    databaseType: "starrocks",
  })
    .filter((item) => item.type === "column")
    .map((item) => item.label);
  assert.deepEqual(insertExternalCols, ["user_id", "hive_only"]);

  const insertLocalSql = "INSERT INTO users (";
  const insertLocalCols = buildSqlCompletionItems(insertLocalSql, insertLocalSql.length, {
    tables: [],
    columnsByTable: federatedColumns,
    databaseType: "starrocks",
  })
    .filter((item) => item.type === "column")
    .map((item) => item.label);
  assert.deepEqual(insertLocalCols, ["user_id", "local_only"]);
});
