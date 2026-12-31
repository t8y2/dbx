import { describe, expect, it } from "vitest";
import { alignDdlColumnDefinitions, applyDdlDisplayPreferences, applyTableDdlPreviewPreferences, uppercaseDdlColumnTypes } from "@/lib/sql/ddlDisplay";

describe("alignDdlColumnDefinitions", () => {
  it("aligns column names, types, nullability, defaults, and comments", () => {
    const sql = `CREATE TABLE events (
  id bigint NOT NULL AUTO_INCREMENT COMMENT 'primary id',
  project_id bigint unsigned NOT NULL COMMENT 'project default NOT NULL',
  status varchar(24) DEFAULT NULL COMMENT 'status DEFAULT',
  active tinyint DEFAULT 1 NOT NULL COMMENT 'enabled',
  PRIMARY KEY (id)
);`;

    const formatted = alignDdlColumnDefinitions(sql, "mysql");
    const lines = formatted.split("\n");
    const columnLines = lines.filter((line) => /^\s+(?:id|project_id|status|active)\s/.test(line));
    const typePositions = columnLines.map((line) => line.search(/\b(?:bigint|varchar|tinyint)\b/));
    const nullablePositions = columnLines.filter((line) => line.includes("NOT NULL")).map((line) => line.indexOf("NOT NULL"));
    const defaultPositions = columnLines.filter((line) => line.includes("DEFAULT")).map((line) => line.indexOf("DEFAULT"));
    const commentPositions = columnLines.map((line) => line.indexOf("COMMENT"));

    expect(columnLines).toHaveLength(4);
    expect(new Set(typePositions).size).toBe(1);
    expect(new Set(nullablePositions).size).toBe(1);
    expect(new Set(defaultPositions).size).toBe(1);
    expect(new Set(commentPositions).size).toBe(1);
    expect(lines.find((line) => line.includes("PRIMARY KEY"))).toBe("  PRIMARY KEY (id)");
    expect(formatted).toContain("'project default NOT NULL'");
  });

  it("leaves non-table SQL unchanged", () => {
    const sql = "SELECT id, name FROM customers;";

    expect(alignDdlColumnDefinitions(sql, "mysql")).toBe(sql);
  });

  it("leaves view definitions unchanged", () => {
    const sql = `CREATE VIEW customer_summary AS
SELECT customer_id, COUNT(*) AS total
FROM customer_events
GROUP BY customer_id;`;

    expect(alignDdlColumnDefinitions(sql, "mysql")).toBe(sql);
  });

  it("normalizes and aligns multiline CREATE TABLE columns sharing lines with parentheses (#18310)", () => {
    const sql = `CREATE TABLE "AA_AESTQ" ("ID" VARCHAR2(50),
                         "CUSTID" VARCHAR2(36),
                         "RIX_RT" VARCHAR2(36),
                         "UPDATE_TIME" DATE) NOCOMPRESS;`;

    const formatted = alignDdlColumnDefinitions(sql, "oracle");
    expect(formatted).toBe(
      `CREATE TABLE "AA_AESTQ" (
  "ID"           VARCHAR2(50),
  "CUSTID"       VARCHAR2(36),
  "RIX_RT"       VARCHAR2(36),
  "UPDATE_TIME"  DATE
) NOCOMPRESS;`,
    );
    expect(alignDdlColumnDefinitions(formatted, "oracle")).toBe(formatted);
  });

  it("aligns the first column when it shares a line with the opening parenthesis (#18310)", () => {
    const sql = `CREATE TABLE "AA_AESTQ"
   (\t"ID" VARCHAR2(50),
\t"CUSTID" VARCHAR2(36),
\t"RIX_RT" VARCHAR2(36),
\t"UPDATE_TIME" DATE
   ) NOCOMPRESS;`;

    const formatted = alignDdlColumnDefinitions(sql, "oracle");
    expect(formatted).toBe(
      `CREATE TABLE "AA_AESTQ"
   (
     "ID"           VARCHAR2(50),
     "CUSTID"       VARCHAR2(36),
     "RIX_RT"       VARCHAR2(36),
     "UPDATE_TIME"  DATE
   ) NOCOMPRESS;`,
    );
    expect(alignDdlColumnDefinitions(formatted, "oracle")).toBe(formatted);
  });

  it("leaves single-line CREATE TABLE definitions unchanged", () => {
    const sql = 'CREATE TABLE "T_USER" ("ID" integer, "NAME" text);';
    expect(alignDdlColumnDefinitions(sql, "postgres")).toBe(sql);
  });

  it("preserves multiline literals and comment-only opening lines (#18310)", () => {
    const withComment = `CREATE TABLE "T" ( -- table columns
  "ID" NUMBER,
  "NAME" VARCHAR2(20)
);`;
    expect(alignDdlColumnDefinitions(withComment, "oracle")).toBe(`CREATE TABLE "T" ( -- table columns
  "ID"    NUMBER,
  "NAME"  VARCHAR2(20)
);`);

    const withLiteral = `CREATE TABLE "T" ("ID" VARCHAR2(50) DEFAULT 'keep
  indent',
                  "NAME" VARCHAR2(20));`;
    expect(alignDdlColumnDefinitions(withLiteral, "oracle")).toBe(`CREATE TABLE "T" (
  "ID"    VARCHAR2(50) DEFAULT 'keep
  indent',
  "NAME"  VARCHAR2(20)
);`);

    const withClosingLiteral = `CREATE TABLE "T" (
  "ID" NUMBER,
  "NOTE" VARCHAR2(50) DEFAULT 'a
b');`;
    expect(alignDdlColumnDefinitions(withClosingLiteral, "oracle")).toBe(`CREATE TABLE "T" (
  "ID"    NUMBER,
  "NOTE"  VARCHAR2(50) DEFAULT 'a
b'
);`);
  });
});

describe("uppercaseDdlColumnTypes", () => {
  it("uppercases table column types without changing identifiers, defaults, or comments", () => {
    const sql = `CREATE TABLE events (
  id bigint unsigned NOT NULL DEFAULT 0 COMMENT 'bigint not null',
  created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP,
  label varchar(40) DEFAULT 'varchar default'
);`;

    const formatted = uppercaseDdlColumnTypes(sql, "postgres");

    expect(formatted).toContain("id BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'bigint not null'");
    expect(formatted).toContain("created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP");
    expect(formatted).toContain("label VARCHAR(40) DEFAULT 'varchar default'");
  });

  it("uppercases and aligns first/last lowercase columns sharing paren lines (#18310)", () => {
    const sql = `CREATE TABLE "AA_AESTQ" ("ID" varchar2(50),
                         "CUSTID" varchar2(36),
                         "UPDATE_TIME" date) NOCOMPRESS;`;

    expect(uppercaseDdlColumnTypes(sql, "oracle")).toBe(`CREATE TABLE "AA_AESTQ" (
  "ID" VARCHAR2(50),
  "CUSTID" VARCHAR2(36),
  "UPDATE_TIME" DATE
) NOCOMPRESS;`);

    expect(
      applyDdlDisplayPreferences(sql, {
        dialect: "oracle",
        databaseType: "oracle",
        includeDatabaseName: false,
        quoteIdentifiers: true,
      }),
    ).toBe(`CREATE TABLE "AA_AESTQ" (
  "ID"           VARCHAR2(50),
  "CUSTID"       VARCHAR2(36),
  "UPDATE_TIME"  DATE
) NOCOMPRESS;`);
  });

  it("keeps a multiline default unchanged when its last line shares the closing parenthesis", () => {
    const sql = `CREATE TABLE notes (
  id int,
  note text DEFAULT 'kept
still lowercase');`;

    const aligned = alignDdlColumnDefinitions(sql, "postgres");
    const uppercased = uppercaseDdlColumnTypes(sql, "postgres");
    const displayed = applyDdlDisplayPreferences(sql, {
      dialect: "postgres",
      includeDatabaseName: false,
      quoteIdentifiers: true,
    });

    expect(aligned).toContain("  id    int,\n  note  text ");
    expect(uppercased).toContain("  id INT,\n  note TEXT ");
    expect(displayed).toContain("  id    INT,\n  note  TEXT ");
    for (const rendered of [aligned, uppercased, displayed]) {
      expect(rendered).toContain("DEFAULT 'kept\nstill lowercase'\n);");
    }
  });

  it("leaves non-table SQL unchanged", () => {
    const sql = "SELECT id bigint FROM events;";

    expect(uppercaseDdlColumnTypes(sql, "postgres")).toBe(sql);
  });
});

describe("applyDdlDisplayPreferences quote folding (#17260)", () => {
  const ddl = 'CREATE TABLE "T_USER" ("ID" integer);';

  it("removes optional quotes for a folding dialect that matches the mode", () => {
    expect(applyDdlDisplayPreferences(ddl, { dialect: "postgres", databaseType: "kingbase", includeDatabaseName: true, quoteIdentifiers: false, quoteFoldingDialect: "oracle" })).toContain("CREATE TABLE T_USER (ID integer);");
  });

  it("keeps quotes when the folding dialect would change identifier meaning", () => {
    expect(applyDdlDisplayPreferences(ddl, { dialect: "postgres", databaseType: "kingbase", includeDatabaseName: true, quoteIdentifiers: false })).toContain('CREATE TABLE "T_USER" ("ID" integer);');
    expect(applyDdlDisplayPreferences(ddl, { dialect: "postgres", databaseType: "kingbase", includeDatabaseName: true, quoteIdentifiers: false, quoteFoldingDialect: "postgres" })).toContain('CREATE TABLE "T_USER" ("ID" integer);');
  });
});

describe("Oracle table DDL previews (#16982)", () => {
  const preferences = { compactDdlSql: false, includeDdlStorage: true, separateDdlIndexes: true, includeDdlSchema: true };

  it("applies a table drawer's explicit owner to cached table, index and constraint DDL (#15020)", () => {
    const ddl = 'CREATE TABLE "First" ("ID" NUMBER);\nCREATE INDEX "IDX_1" ON "First" ("ID");\nALTER TABLE "First" ADD CONSTRAINT "PK_1" PRIMARY KEY ("ID") USING INDEX "IDX_1";';
    const context = { dialect: "oracle" as const, schema: "Exact Owner", quoteIdentifiers: true };
    const qualified = applyTableDdlPreviewPreferences(ddl, "oracle", preferences, context);
    expect(qualified).toBe('CREATE TABLE "Exact Owner"."First" ("ID" NUMBER);\nCREATE INDEX "Exact Owner"."IDX_1" ON "Exact Owner"."First" ("ID");\nALTER TABLE "Exact Owner"."First" ADD CONSTRAINT "PK_1" PRIMARY KEY ("ID") USING INDEX "Exact Owner"."IDX_1";');
    expect(applyTableDdlPreviewPreferences(qualified, "oracle", preferences, context)).toBe(qualified);
    expect(applyTableDdlPreviewPreferences(qualified, "oracle", { ...preferences, includeDdlSchema: false }, context)).toBe(ddl);
  });

  it("touches only top-level column whitespace, even with embedded commas, multiline literals and comments", () => {
    const ddl = `CREATE TABLE "A" ( "X" NUMBER(10, 2),\r\n "B,C" VARCHAR2(50) DEFAULT q'[a,\r\nkeep  this]',\r\n CHECK ("X" IN (1, 2))\r\n) TABLESPACE "DATA";\r\nCOMMENT ON TABLE "A" IS 'text  here';`;
    const result = applyTableDdlPreviewPreferences(ddl, "oracle", preferences);
    expect(result).toBe(ddl.replace('( "X" NUMBER', '(\r\n  "X"    NUMBER').replace(' "B,C" VARCHAR2', '  "B,C"  VARCHAR2'));
    expect(applyTableDdlPreviewPreferences(result, "oracle", preferences)).toBe(result);
    expect(applyTableDdlPreviewPreferences(ddl, "postgres", preferences)).toBe(ddl);
  });

  it.each(["oracle", "oceanbase-oracle"] as const)("aligns %s types by display width for mixed Chinese and ASCII names", (databaseType) => {
    const ddl = 'CREATE TABLE T ("ID" NUMBER, "姓名" VARCHAR2(20), "A组" NUMBER);';
    const result = applyTableDdlPreviewPreferences(ddl, databaseType, preferences);
    expect(result).toBe('CREATE TABLE T (\n  "ID"    NUMBER,\n  "姓名"  VARCHAR2(20),\n  "A组"   NUMBER\n);');
    expect(applyTableDdlPreviewPreferences(result, databaseType, preferences)).toBe(result);
  });

  it("leaves views and incomplete table definitions untouched", () => {
    for (const ddl of ["CREATE VIEW v AS SELECT a, b FROM t", "CREATE TABLE t (id NUMBER, customer_name VARCHAR2(10)"]) {
      expect(applyTableDdlPreviewPreferences(ddl, "oracle", preferences)).toBe(ddl);
    }
  });
});
