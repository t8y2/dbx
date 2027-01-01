import { describe, it, expect } from "vitest";
import { buildSnippetItemsForTest, buildSnippetMenuItems, buildSqlCompletionItems } from "@/lib/sql/sqlCompletion";
import { DEFAULT_SQL_SNIPPETS, MANTICORESEARCH_SQL_SNIPPETS } from "@/lib/sql/sqlSnippetTemplates";
import type { DatabaseType, SqlSnippet } from "@/types/database";

const TEST_SNIPPETS: SqlSnippet[] = [
  { id: "1", label: "select all", prefix: "sel", body: "SELECT *\nFROM my_table;" },
  { id: "2", label: "insert row", prefix: "ins", body: "INSERT INTO my_table VALUES (1);" },
];

const BUILTIN_SELECT: SqlSnippet = { id: "builtin-sel", label: "select *", prefix: "sel", body: "SELECT *\nFROM table\nLIMIT 100;" };
const BUILTIN_CREATE_TABLE: SqlSnippet = { id: "builtin-ct", label: "create table", prefix: "ct", body: "CREATE TABLE table (\n  column type\n);" };
const BUILTIN_UPDATE: SqlSnippet = { id: "builtin-upd", label: "update set", prefix: "upd", body: "UPDATE table\nSET column = value\nWHERE condition;" };
const BUILTIN_CTE: SqlSnippet = { id: "builtin-cte", label: "common table expression", prefix: "cte", body: "WITH name AS (\n  SELECT columns\n  FROM table\n)\nSELECT *\nFROM name;" };
const BUILTIN_INSERT: SqlSnippet = { id: "builtin-ins", label: "insert into", prefix: "ins", body: "INSERT INTO table (columns)\nVALUES (values);" };
const BUILTIN_JOIN: SqlSnippet = { id: "builtin-join", label: "join", prefix: "join", body: "JOIN table ON left_column = right_column" };
const BUILTIN_CASE: SqlSnippet = { id: "builtin-case", label: "case when", prefix: "case", body: "CASE\n  WHEN condition THEN value\n  ELSE default\nEND" };
const BUILTIN_ALTER_TABLE: SqlSnippet = { id: "builtin-at", label: "alter table add column", prefix: "at", body: "ALTER TABLE table\nADD COLUMN column type;" };
const BUILTIN_CREATE_INDEX: SqlSnippet = { id: "builtin-ci", label: "create index", prefix: "ci", body: "CREATE INDEX idx_name\nON table (column);" };

function singleLineCompletion(snippet: SqlSnippet, databaseType: DatabaseType = "mysql") {
  return buildSqlCompletionItems(snippet.prefix, snippet.prefix.length, {
    tables: [],
    columnsByTable: new Map(),
    databaseType,
    snippets: [snippet],
    snippetSingleLine: true,
  }).find((item) => item.type === "snippet" && item.label === snippet.label);
}

describe("single-line snippet completion", () => {
  it("joins the preview and insertion of $id", () => {
    for (const snippet of DEFAULT_SQL_SNIPPETS) {
      const item = singleLineCompletion(snippet);
      expect(item?.detail).toEqual(expect.any(String));
      expect(item?.detail).not.toMatch(/[\r\n]/);
      expect(item?.apply).not.toMatch(/[\r\n]/);
    }
  });

  it("preserves placeholder boundaries and keyword case", () => {
    const items = buildSqlCompletionItems("cte", 3, { tables: [], columnsByTable: new Map(), keywordCase: "lower", snippetSingleLine: true });
    expect(items.find((item) => item.type === "snippet" && item.filterText === "cte")).toMatchObject({
      detail: "with name as (select columns from table) select * from name;",
      apply: "with ${name} as (select ${columns} from ${table}) select * from ${name};",
    });
  });

  it("joins the ClickHouse update template after dialect selection", () => {
    expect(singleLineCompletion(BUILTIN_UPDATE, "clickhouse")?.apply).toBe("ALTER TABLE ${table} UPDATE ${column} = ${value} WHERE ${condition};");
  });

  it("leaves edits under a built-in id unchanged: %s", () => {
    for (const body of ["SELECT * -- keep this comment\nFROM t;", "SELECT 'first\nsecond' AS note\nFROM t;", 'SELECT "first\nsecond"\nFROM t;', "SELECT *\n  FROM table\nLIMIT 100;", "SELECT '(  )'\nFROM t;"]) {
      const snippet = { ...BUILTIN_SELECT, body };
      expect(singleLineCompletion(snippet)).toMatchObject({ detail: body, apply: buildSnippetItemsForTest("sel", [snippet])[0].apply });
    }
  });

  it("preserves custom snippets even when their body matches a template", () => {
    const snippet = { ...BUILTIN_SELECT, id: "custom" };
    expect(singleLineCompletion(snippet)).toMatchObject({ detail: snippet.body, apply: snippet.body });
  });
});

describe("buildSnippetItems", () => {
  it("keeps the global and Manticore-only built-in snippet inventories explicit", () => {
    expect(DEFAULT_SQL_SNIPPETS.map(({ id, prefix }) => [id, prefix])).toEqual([
      ["builtin-sel", "sel"],
      ["builtin-ins", "ins"],
      ["builtin-upd", "upd"],
      ["builtin-cte", "cte"],
      ["builtin-join", "join"],
      ["builtin-case", "case"],
      ["builtin-ct", "ct"],
      ["builtin-ex", "ex"],
      ["builtin-nex", "nex"],
      ["builtin-at", "at"],
      ["builtin-ci", "ci"],
    ]);
    expect(MANTICORESEARCH_SQL_SNIPPETS.map(({ id, prefix }) => [id, prefix])).toEqual([
      ["builtin-manticore-match", "match"],
      ["builtin-manticore-facet", "facet"],
      ["builtin-manticore-show-meta", "m"],
      ["builtin-manticore-show-tables", "tab"],
      ["builtin-manticore-call-pq", "p"],
    ]);
  });

  it("returns matching snippet by prefix", () => {
    const items = buildSnippetItemsForTest("sel", TEST_SNIPPETS);
    expect(items).toHaveLength(1);
    expect(items[0].label).toBe("select all");
    expect(items[0].detail).toBe("SELECT *\nFROM my_table;");
    expect(items[0].apply).toBe("SELECT *\nFROM my_table;");
  });

  it("keeps a distinct trigger available to CodeMirror filtering", () => {
    const items = buildSnippetItemsForTest("ssf", [{ id: "custom", label: "SELECT *", prefix: "ssf", body: "SELECT * FROM" }]);

    expect(items).toEqual([
      expect.objectContaining({
        label: "SELECT *",
        filterText: "ssf",
        type: "snippet",
      }),
    ]);
  });

  it("uses CodeMirror placeholders for the built-in select snippet", () => {
    const items = buildSnippetItemsForTest("sel", [BUILTIN_SELECT]);

    expect(items[0].detail).toBe("SELECT *\nFROM table\nLIMIT 100;");
    expect(items[0].apply).toBe("SELECT *\nFROM ${table}\nLIMIT 100;");
  });

  it("uses the %s row limit syntax in the built-in select snippet", () => {
    for (const [databaseType, detail, apply] of [
      ["mysql", "SELECT *\nFROM table\nLIMIT 100;", "SELECT *\nFROM ${table}\nLIMIT 100;"],
      ["oracle", "SELECT *\nFROM table\nWHERE ROWNUM <= 100;", "SELECT *\nFROM ${table}\nWHERE ROWNUM <= 100;"],
      ["oceanbase-oracle", "SELECT *\nFROM table\nWHERE ROWNUM <= 100;", "SELECT *\nFROM ${table}\nWHERE ROWNUM <= 100;"],
      ["oscar", "SELECT *\nFROM table\nWHERE ROWNUM <= 100;", "SELECT *\nFROM ${table}\nWHERE ROWNUM <= 100;"],
      ["xugu", "SELECT *\nFROM table\nLIMIT 100;", "SELECT *\nFROM ${table}\nLIMIT 100;"],
      ["yashandb", "SELECT *\nFROM table\nLIMIT 100;", "SELECT *\nFROM ${table}\nLIMIT 100;"],
      ["dameng", "SELECT *\nFROM table\nWHERE ROWNUM <= 100;", "SELECT *\nFROM ${table}\nWHERE ROWNUM <= 100;"],
      ["db2", "SELECT *\nFROM table\nFETCH FIRST 100 ROWS ONLY;", "SELECT *\nFROM ${table}\nFETCH FIRST 100 ROWS ONLY;"],
      ["h2", "SELECT *\nFROM table\nFETCH FIRST 100 ROWS ONLY;", "SELECT *\nFROM ${table}\nFETCH FIRST 100 ROWS ONLY;"],
      ["sqlserver", "SELECT TOP 100 *\nFROM table;", "SELECT TOP 100 *\nFROM ${table};"],
      ["access", "SELECT TOP 100 *\nFROM table;", "SELECT TOP 100 *\nFROM ${table};"],
      ["iris", "SELECT TOP 100 *\nFROM table;", "SELECT TOP 100 *\nFROM ${table};"],
      ["teradata", "SELECT TOP 100 *\nFROM table;", "SELECT TOP 100 *\nFROM ${table};"],
      ["informix", "SELECT FIRST 100 *\nFROM table;", "SELECT FIRST 100 *\nFROM ${table};"],
      ["firebird", "SELECT *\nFROM table\nROWS 100;", "SELECT *\nFROM ${table}\nROWS 100;"],
      ["jdbc", "SELECT *\nFROM table;", "SELECT *\nFROM ${table};"],
    ] as const) {
      const items = buildSnippetItemsForTest("sel", [BUILTIN_SELECT], undefined, databaseType);
      expect(singleLineCompletion(BUILTIN_SELECT, databaseType)).toMatchObject({ detail: detail.replaceAll("\n", " "), apply: apply.replaceAll("\n", " ") });

      expect(items[0].detail).toBe(detail);
      expect(items[0].apply).toBe(apply);
    }
  });

  it("passes the active database type through the SQL completion provider", () => {
    const items = buildSqlCompletionItems("sel", 3, {
      tables: [],
      columnsByTable: new Map(),
      databaseType: "oracle",
    });

    const snippet = items.find((item) => item.type === "snippet" && item.label === "select *");
    expect(snippet?.detail).toBe("SELECT *\nFROM table\nWHERE ROWNUM <= 100;");
    expect(snippet?.apply).toBe("SELECT *\nFROM ${table}\nWHERE ROWNUM <= 100;");
  });

  it("ranks an exact snippet prefix ahead of an exact function name", () => {
    const items = buildSqlCompletionItems("sf", 2, {
      databaseType: "oracle",
      snippets: [{ id: "custom-sf", label: "select * from table", prefix: "sf", body: "SELECT *\nFROM table;" }],
      objects: [{ name: "SF", type: "function" }],
      tables: [],
      columnsByTable: new Map(),
    });

    expect(items[0]).toEqual(expect.objectContaining({ label: "select * from table", type: "snippet", exactMatch: true }));
    expect(items.findIndex((item) => item.label === "SF" && item.type === "function")).toBeGreaterThan(0);
  });

  it("ranks an exact snippet prefix ahead of an exact keyword", () => {
    const items = buildSqlCompletionItems("select", 6, {
      snippets: [{ id: "custom-select", label: "select all rows", prefix: "select", body: "SELECT *\nFROM table;" }],
      tables: [],
      columnsByTable: new Map(),
    });

    expect(items[0]).toEqual(expect.objectContaining({ label: "select all rows", type: "snippet", exactMatch: true }));
    expect(items.findIndex((item) => item.label === "SELECT" && item.type === "keyword")).toBeGreaterThan(0);
  });

  it("keeps an exact custom snippet first when matching columns are preferred", () => {
    const sql = "SELECT * FROM users WHERE cc";
    const items = buildSqlCompletionItems(sql, sql.length, {
      snippets: [{ id: "custom-count", label: "count zero", prefix: "cc", body: "count(0)" }],
      tables: [{ name: "users", type: "table" }],
      columnsByTable: new Map([["users", [{ name: "country_code", table: "users" }]]]),
      databaseType: "mysql",
    });

    expect(items[0]).toEqual(
      expect.objectContaining({
        label: "count zero",
        filterText: "cc",
        type: "snippet",
        apply: "count(0)",
        exactMatch: true,
      }),
    );
  });

  it("keeps an exact custom snippet ahead of an exact table alias", () => {
    const sql = "SELECT * FROM country_codes cc WHERE cc";
    const items = buildSqlCompletionItems(sql, sql.length, {
      snippets: [{ id: "custom-count", label: "count zero", prefix: "cc", body: "count(0)" }],
      tables: [{ name: "country_codes", type: "table" }],
      columnsByTable: new Map(),
      databaseType: "mysql",
    });

    expect(items[0]).toEqual(expect.objectContaining({ label: "count zero", type: "snippet", exactMatch: true }));
  });

  it("offers custom snippets in preferred SQL value contexts", () => {
    const sql = "SELECT DATEADD(cc";
    const items = buildSqlCompletionItems(sql, sql.length, {
      snippets: [{ id: "custom-count", label: "count zero", prefix: "cc", body: "count(0)" }],
      tables: [],
      columnsByTable: new Map(),
      databaseType: "sqlserver",
    });

    expect(items[0]).toEqual(expect.objectContaining({ label: "count zero", type: "snippet", apply: "count(0)", exactMatch: true }));
  });

  it("keeps an exact database routine ahead of its generic function", () => {
    const sql = "SELECT COUNT";
    const items = buildSqlCompletionItems(sql, sql.length, {
      objects: [{ name: "COUNT", type: "function", signature: "value" }],
      tables: [],
      columnsByTable: new Map(),
      databaseType: "mysql",
    });

    expect(items.find((item) => item.label === "COUNT")?.apply).toBe("`COUNT`(${1:value})");
  });

  it("keeps the real keyword first after typing past a snippet prefix", () => {
    const items = buildSqlCompletionItems("sele", 4, {
      snippets: [{ id: "custom-sel", label: "select all rows", prefix: "sel", body: "SELECT *\nFROM table;" }],
      tables: [],
      columnsByTable: new Map(),
    });

    expect(items[0]).toEqual(expect.objectContaining({ label: "SELECT", type: "keyword" }));
    expect(items.find((item) => item.label === "select all rows" && item.type === "snippet")?.exactMatch).not.toBe(true);
  });

  it("preserves a customized built-in select body instead of replacing it with a dialect default", () => {
    const customized = { ...BUILTIN_SELECT, body: "SELECT *\nFROM table\nLIMIT 7;" };
    const items = buildSnippetItemsForTest("sel", [customized], undefined, "oracle");

    expect(items[0].detail).toBe("SELECT *\nFROM table\nLIMIT 7;");
    expect(items[0].apply).toBe("SELECT *\nFROM ${table}\nLIMIT 7;");
  });

  it("adapts a layout-only edit of a built-in snippet: %s", () => {
    for (const [_case, snippet, databaseType, detail, apply] of [
      ["single-line select for SQL Server", { ...BUILTIN_SELECT, body: "SELECT * FROM table LIMIT 100;" }, "sqlserver", "SELECT TOP 100 * FROM table;", "SELECT TOP 100 * FROM ${table};"],
      ["single-line select for MySQL", { ...BUILTIN_SELECT, body: "SELECT * FROM table LIMIT 100;" }, "mysql", "SELECT * FROM table LIMIT 100;", "SELECT * FROM ${table} LIMIT 100;"],
      ["re-wrapped select for Oracle", { ...BUILTIN_SELECT, body: "SELECT * FROM table\n  LIMIT 100;" }, "oracle", "SELECT *\nFROM table\nWHERE ROWNUM <= 100;", "SELECT *\nFROM ${table}\nWHERE ROWNUM <= 100;"],
      ["CRLF select for Oracle", { ...BUILTIN_SELECT, body: "SELECT *\r\nFROM table\r\nLIMIT 100;" }, "oracle", "SELECT *\nFROM table\nWHERE ROWNUM <= 100;", "SELECT *\nFROM ${table}\nWHERE ROWNUM <= 100;"],
      ["single-line update for ClickHouse", { ...BUILTIN_UPDATE, body: "UPDATE table SET column = value WHERE condition;" }, "clickhouse", "ALTER TABLE table UPDATE column = value WHERE condition;", "ALTER TABLE ${table} UPDATE ${column} = ${value} WHERE ${condition};"],
      [
        "re-indented CTE",
        { ...BUILTIN_CTE, body: "WITH name AS (\n    SELECT columns\n    FROM table\n)\nSELECT *\nFROM name;" },
        "oracle",
        "WITH name AS (\n    SELECT columns\n    FROM table\n)\nSELECT *\nFROM name;",
        "WITH ${name} AS (\n    SELECT ${columns}\n    FROM ${table}\n)\nSELECT *\nFROM ${name};",
      ],
    ] as const) {
      const items = buildSnippetItemsForTest(snippet.prefix, [snippet], undefined, databaseType);

      expect(items[0].detail).toBe(detail);
      expect(items[0].apply).toBe(apply);
    }
  });

  it("replaces placeholder words but preserves uppercase SQL keywords", () => {
    const items = buildSnippetItemsForTest("ct", [BUILTIN_CREATE_TABLE]);

    expect(items[0].apply).toBe("CREATE TABLE ${table} (\n  ${column} ${type}\n);");
  });

  it("adds placeholders across built-in update snippets", () => {
    const items = buildSnippetItemsForTest("upd", [BUILTIN_UPDATE]);

    expect(items[0].apply).toBe("UPDATE ${table}\nSET ${column} = ${value}\nWHERE ${condition};");
  });

  it("uses ALTER TABLE UPDATE for ClickHouse", () => {
    const items = buildSnippetItemsForTest("upd", [BUILTIN_UPDATE], undefined, "clickhouse");

    expect(items[0].detail).toBe("ALTER TABLE table\nUPDATE column = value\nWHERE condition;");
    expect(items[0].apply).toBe("ALTER TABLE ${table}\nUPDATE ${column} = ${value}\nWHERE ${condition};");
  });

  it("uses the %s ADD COLUMN syntax in the built-in alter-table snippet", () => {
    for (const [databaseType, detail, apply] of [
      ["mysql", "ALTER TABLE table\nADD COLUMN column type;", "ALTER TABLE ${table}\nADD COLUMN ${column} ${type};"],
      ["oracle", "ALTER TABLE table\nADD (column type);", "ALTER TABLE ${table}\nADD (${column} ${type});"],
      ["oceanbase-oracle", "ALTER TABLE table\nADD (column type);", "ALTER TABLE ${table}\nADD (${column} ${type});"],
      ["oscar", "ALTER TABLE table\nADD COLUMN column type;", "ALTER TABLE ${table}\nADD COLUMN ${column} ${type};"],
      ["yashandb", "ALTER TABLE table\nADD (column type);", "ALTER TABLE ${table}\nADD (${column} ${type});"],
      ["xugu", "ALTER TABLE table\nADD (column type);", "ALTER TABLE ${table}\nADD (${column} ${type});"],
      ["dameng", "ALTER TABLE table\nADD (column type);", "ALTER TABLE ${table}\nADD (${column} ${type});"],
      ["iris", "ALTER TABLE table\nADD (column type);", "ALTER TABLE ${table}\nADD (${column} ${type});"],
      ["informix", "ALTER TABLE table\nADD (column type);", "ALTER TABLE ${table}\nADD (${column} ${type});"],
      ["sqlserver", "ALTER TABLE table\nADD column type;", "ALTER TABLE ${table}\nADD ${column} ${type};"],
      ["kingbase", "ALTER TABLE table\nADD column type;", "ALTER TABLE ${table}\nADD ${column} ${type};"],
      ["cassandra", "ALTER TABLE table\nADD column type;", "ALTER TABLE ${table}\nADD ${column} ${type};"],
      ["teradata", "ALTER TABLE table\nADD column type;", "ALTER TABLE ${table}\nADD ${column} ${type};"],
    ] as const) {
      const items = buildSnippetItemsForTest("at", [BUILTIN_ALTER_TABLE], undefined, databaseType);
      expect(singleLineCompletion(BUILTIN_ALTER_TABLE, databaseType)).toMatchObject({ detail: detail.replaceAll("\n", " "), apply: apply.replaceAll("\n", " ") });

      expect(items[0].detail).toBe(detail);
      expect(items[0].apply).toBe(apply);
    }
  });

  it("keeps keyword casing separate from editable placeholders", () => {
    const items = buildSnippetItemsForTest("sel", [BUILTIN_SELECT], "lower");

    expect(items[0].detail).toBe("select *\nfrom table\nlimit 100;");
    expect(items[0].apply).toBe("select *\nfrom ${table}\nlimit 100;");
  });

  it("determines placeholders from original casing even when keywords are lowercased", () => {
    const items = buildSnippetItemsForTest("ct", [BUILTIN_CREATE_TABLE], "lower");

    expect(items[0].detail).toBe("create table table (\n  column type\n);");
    expect(items[0].apply).toBe("create table ${table} (\n  ${column} ${type}\n);");
  });

  it("wraps repeated placeholder words in CTE snippets", () => {
    const items = buildSnippetItemsForTest("cte", [BUILTIN_CTE]);

    expect(items[0].apply).toBe("WITH ${name} AS (\n  SELECT ${columns}\n  FROM ${table}\n)\nSELECT *\nFROM ${name};");
  });

  it("adds placeholders for built-in %s snippet", () => {
    for (const [snippet, expectedApply] of [
      [BUILTIN_INSERT, "INSERT INTO ${table} (${columns})\nVALUES (${values});"],
      [BUILTIN_JOIN, "JOIN ${table} ON ${left_column} = ${right_column}"],
      [BUILTIN_CASE, "CASE\n  WHEN ${condition} THEN ${value}\n  ELSE ${default}\nEND"],
      [BUILTIN_CREATE_INDEX, "CREATE INDEX ${idx_name}\nON ${table} (${column});"],
    ]) {
      const items = buildSnippetItemsForTest(snippet.prefix, [snippet]);

      expect(items[0].apply).toBe(expectedApply);
    }
  });

  it("returns matching snippet by label substring", () => {
    const items = buildSnippetItemsForTest("select", TEST_SNIPPETS);
    expect(items).toHaveLength(1);
    expect(items[0].label).toBe("select all");
  });

  it("does not return disabled snippets", () => {
    const items = buildSnippetItemsForTest("sel", [{ ...TEST_SNIPPETS[0], enabled: false }, TEST_SNIPPETS[1]]);
    expect(items).toEqual([]);
  });

  it("does not keep matching a renamed snippet by its old short label prefix", () => {
    const items = buildSnippetItemsForTest("sel", [{ id: "1", label: "select all", prefix: "fff", body: "SELECT *\nFROM my_table;" }]);
    expect(items).toEqual([]);
  });

  it("still matches a renamed snippet by label when typing a longer descriptive query", () => {
    const items = buildSnippetItemsForTest("select", [{ id: "1", label: "select all", prefix: "fff", body: "SELECT *\nFROM my_table;" }]);
    expect(items).toHaveLength(1);
    expect(items[0].label).toBe("select all");
  });

  it("returns empty for no match", () => {
    const items = buildSnippetItemsForTest("zzz", TEST_SNIPPETS);
    expect(items).toEqual([]);
  });

  it("returns empty for empty prefix", () => {
    const items = buildSnippetItemsForTest("", TEST_SNIPPETS);
    expect(items).toEqual([]);
  });

  it("renumbers a VSCode-style $0 final cursor past the last tabstop", () => {
    const items = buildSnippetItemsForTest("ssf", [{ id: "1", label: "select", prefix: "ssf", body: "SELECT *\nFROM ${1:table}\nWHERE $0" }]);

    // CodeMirror has no $0: it is renumbered to max tabstop + 1 so Tab walks
    // ${1} and then lands on the $0 position as the final field.
    expect(items[0].apply).toBe("SELECT *\nFROM ${1:table}\nWHERE ${2}");
    // The completion detail keeps showing the body as typed.
    expect(items[0].detail).toBe("SELECT *\nFROM ${1:table}\nWHERE $0");
  });

  it("keeps $0 as the only field when the snippet has no other tabstops", () => {
    const items = buildSnippetItemsForTest("ssf", [{ id: "1", label: "select", prefix: "ssf", body: "SELECT * FROM $0;" }]);

    expect(items[0].apply).toBe("SELECT * FROM ${1};");
  });

  it("renumbers the braced %s final cursor form", () => {
    for (const [cursor, expected] of [
      ["${0}", "SELECT * FROM ${1:table} ${2};"],
      ["${0:value}", "SELECT * FROM ${1:table} ${2:value};"],
    ] as const) {
      const items = buildSnippetItemsForTest("ssf", [{ id: "1", label: "select", prefix: "ssf", body: `SELECT * FROM \${1:table} ${cursor};` }]);

      expect(items[0].apply).toBe(expected);
    }
  });

  it("mirrors repeated $0 positions into one final field", () => {
    const items = buildSnippetItemsForTest("jf", [{ id: "1", label: "join", prefix: "jf", body: "$0 JOIN $0" }]);

    expect(items[0].apply).toBe("${1} JOIN ${1}");
  });

  it("does not interpret a longer numeric token as the final cursor", () => {
    const items = buildSnippetItemsForTest("pf", [{ id: "1", label: "prepared", prefix: "pf", body: "SELECT $01, $0" }]);
    expect(items[0].apply).toBe("SELECT $01, ${2}");
  });

  it("keeps escaped and PostgreSQL bind-parameter dollars literal", () => {
    const items = buildSnippetItemsForTest("pf", [{ id: "1", label: "prepared", prefix: "pf", body: "EXECUTE stmt($1, $2) -- \\$0 stays" }]);

    // $1/$2 are valid PostgreSQL bind parameters, not tabstops; \$0 is escaped.
    expect(items[0].apply).toBe("EXECUTE stmt($1, $2) -- \\$0 stays");
  });
});

describe("buildSnippetMenuItems", () => {
  // The explicit snippet menu (Ctrl+Alt+Space) has no typed prefix to match:
  // it lists everything enabled and lets CodeMirror filter as the user types.
  it("lists every enabled snippet ungated by a typed prefix", () => {
    const items = buildSnippetMenuItems(TEST_SNIPPETS);

    expect(items.map((item) => item.label)).toEqual(["select all", "insert row"]);
    expect(items[0]).toEqual(expect.objectContaining({ filterText: "sel", type: "snippet", apply: "SELECT *\nFROM my_table;" }));
  });

  it("drops disabled snippets and falls back to the built-ins when none are configured", () => {
    expect(buildSnippetMenuItems([{ ...TEST_SNIPPETS[0], enabled: false }])).toEqual([]);

    const defaults = buildSnippetMenuItems(undefined);
    expect(defaults).toHaveLength(DEFAULT_SQL_SNIPPETS.length);
    expect(defaults.every((item) => item.type === "snippet")).toBe(true);
  });

  it("applies built-in placeholders and database syntax in the menu items", () => {
    const items = buildSnippetMenuItems([BUILTIN_SELECT], undefined, "oracle");

    expect(items[0].detail).toBe("SELECT *\nFROM table\nWHERE ROWNUM <= 100;");
    expect(items[0].apply).toBe("SELECT *\nFROM ${table}\nWHERE ROWNUM <= 100;");
  });

  it("boosts the snippet whose full trigger is typed above longer-trigger siblings", () => {
    const snippets: SqlSnippet[] = [
      { id: "scgb", label: "Select Customer Group By", prefix: "scgb", body: "GROUP BY customer;" },
      { id: "sc", label: "Select Customers", prefix: "sc", body: "SELECT *\nFROM customers;" },
    ];

    const items = buildSnippetMenuItems(snippets, undefined, undefined, "sc");

    expect(items.find((item) => item.filterText === "sc")?.boost).toBeGreaterThan(0);
    expect(items.find((item) => item.filterText === "scgb")?.boost).toBe(0);
  });

  it("matches the exact trigger case-insensitively", () => {
    const items = buildSnippetMenuItems([{ id: "case", label: "Case Snippet", prefix: "SC1001", body: "SELECT 1001;" }], undefined, undefined, "sc1001");

    expect(items[0].boost).toBeGreaterThan(0);
  });

  // The label is the text the menu shows and the user imitates; a snippet can
  // carry an empty or descriptive trigger, so the exact-match boost must fire
  // on the label too, not just the trigger.
  it("boosts a label-only exact match when the trigger is empty", () => {
    const items = buildSnippetMenuItems([{ id: "sc", label: "sc", prefix: "", body: "SELECT * FROM customers;" }], undefined, undefined, "SC");

    expect(items.find((item) => item.label === "sc")?.boost).toBeGreaterThan(0);
  });

  it("boosts a label exact match even when the trigger differs", () => {
    const items = buildSnippetMenuItems([{ id: "sc", label: "sc", prefix: "customers", body: "SELECT * FROM customers;" }], undefined, undefined, "sc");

    expect(items.find((item) => item.label === "sc")?.boost).toBeGreaterThan(0);
  });

  it("keeps ranking neutral while the typed word is not a full trigger", () => {
    const items = buildSnippetMenuItems(TEST_SNIPPETS, undefined, undefined, "se");

    expect(items.every((item) => item.boost === 0)).toBe(true);
  });
});

describe("snippet ranking", () => {
  const SEQUENCE_OBJECTS = [
    { name: "SEQ_SEL_A", type: "sequence" as const },
    { name: "SEQ_SEL_B", type: "sequence" as const },
  ];

  // Regression for #13115: sequences pin themselves to the top of the list while
  // no columns are expected, so on an Oracle-family connection (Dameng here)
  // typing the `sel` trigger listed every `SEL*` sequence above `select *` and
  // Tab expanded a sequence instead of the snippet.
  it("ranks an exactly matched snippet above sequences without a column context", () => {
    const items = buildSqlCompletionItems("sel", 3, {
      databaseType: "dameng",
      tables: [],
      columnsByTable: new Map(),
      objects: SEQUENCE_OBJECTS,
    });

    expect(items[0]).toMatchObject({ type: "snippet", label: "select *", filterText: "sel" });
    expect(items.filter((item) => item.type === "sequence").map((item) => item.label)).toEqual(["SEQ_SEL_A", "SEQ_SEL_B"]);
  });

  it("keeps sequences ahead of ordinary candidates when the prefix is only a partial match", () => {
    const items = buildSqlCompletionItems("se", 2, {
      databaseType: "dameng",
      tables: [],
      columnsByTable: new Map(),
      objects: SEQUENCE_OBJECTS,
    });

    const firstSequence = items.findIndex((item) => item.type === "sequence");
    const firstNonSequence = items.findIndex((item) => item.type !== "sequence");
    expect(firstSequence).toBeGreaterThanOrEqual(0);
    expect(firstSequence).toBeLessThan(firstNonSequence);
  });
});

describe("snippets that only match loosely (#15292)", () => {
  const HAN_SNIPPETS: SqlSnippet[] = [
    { id: "han-1", label: "cx企微活码数据", prefix: "cx企微活码数据", body: "SELECT 1;" },
    { id: "han-2", label: "cx企微工作时间欢迎语调整", prefix: "cx企微工作时间欢迎语调整", body: "SELECT 2;" },
  ];

  it("keeps the real keyword ahead of a snippet matched only by scattered pinyin initials", () => {
    const items = buildSqlCompletionItems("SELECT * FROM t wh", 18, {
      snippets: HAN_SNIPPETS,
      tables: [{ name: "t", type: "table" }],
      columnsByTable: new Map(),
      databaseType: "mysql",
    });

    const keywordIndex = items.findIndex((item) => item.type === "keyword" && item.label === "WHERE");
    const snippetIndex = items.findIndex((item) => item.type === "snippet");
    expect(keywordIndex).toBeGreaterThanOrEqual(0);
    expect(snippetIndex).toBeGreaterThanOrEqual(0);
    expect(keywordIndex).toBeLessThan(snippetIndex);
  });

  it("still ranks a snippet first when the typed letters are its pinyin prefix", () => {
    const items = buildSnippetItemsForTest("qw", [{ id: "han-3", label: "企微活码", prefix: "企微活码", body: "SELECT 3;" }], undefined, "mysql");

    expect(items).toHaveLength(1);
    expect(items[0]!.boost).toBeGreaterThan(4000);
  });

  it("still ranks a snippet whose prefix starts with the typed letters ahead of keywords", () => {
    const items = buildSqlCompletionItems("wh", 2, {
      snippets: [{ id: "wh-1", label: "where helper", prefix: "wh", body: "WHERE 1 = 1" }],
      tables: [],
      columnsByTable: new Map(),
      databaseType: "mysql",
    });

    expect(items[0]).toEqual(expect.objectContaining({ type: "snippet", label: "where helper" }));
  });
});
