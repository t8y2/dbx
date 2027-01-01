import { describe, expect, it } from "vitest";
import { formatDdlForDisplay } from "@/lib/sql/ddlDisplay";
import { formatSqlForDisplay } from "@/lib/sql/sqlFormatter";

const options = { dialect: "postgres", databaseType: "postgres", quoteIdentifiers: true, includeDatabaseName: true } as const;

describe("PostgreSQL schema-qualified CREATE TABLE layout (#18227)", () => {
  it.each([true, false])("places all columns at the same left indent with includeDatabaseName=%s", async (includeDatabaseName) => {
    const ddl = [
      'CREATE TABLE "public"."orders" (',
      '  "id" bigint GENERATED ALWAYS AS IDENTITY NOT NULL,',
      '  "cust" character varying(120) NOT NULL,',
      "  \"customer_name\" character varying(255) DEFAULT 'x,y'::character varying,",
      '  "created_at" timestamp without time zone DEFAULT now(),',
      '  CONSTRAINT "orders_pkey" PRIMARY KEY ("id")',
      ");",
      'COMMENT ON COLUMN "public"."orders"."customer_name" IS \'User\'\'s name\';',
    ].join("\n");
    const sql = await formatDdlForDisplay(ddl, { ...options, includeDatabaseName });
    const target = includeDatabaseName ? '"public"."orders"' : '"orders"';
    const rows = sql.split("\n");
    expect(rows[0]).toBe("CREATE TABLE " + target);
    expect(rows[1]).toBe("(");
    expect(rows.slice(2, 7).every((line) => /^  \S/.test(line))).toBe(true);
    expect(rows[7]).toBe(");");
    expect(rows[2]).toMatch(/"id"\s+BIGINT/);
    expect(rows[5]).toMatch(/"created_at"\s+TIMESTAMP WITHOUT TIME ZONE/);
    expect(sql).toContain("DEFAULT 'x,y'::character varying");
    expect(sql).toContain("COMMENT ON COLUMN " + target + ".\"customer_name\" IS 'User''s name';");
  });

  it.each(["public.orders", '"crm.eu"."Order""Items"', '"' + "s".repeat(63) + '"."' + "t".repeat(63) + '"'])("reuses the single-name layout with %s", async (target) => {
    const ddl = 'CREATE TABLE IF NOT EXISTS "orders" (id bigint NOT NULL, total numeric(12, 3) DEFAULT 0, CHECK (total BETWEEN 0 AND 7));';
    const base = await formatSqlForDisplay(ddl, "postgres", { tabWidth: 4 });
    const formatted = await formatSqlForDisplay(ddl.replace('"orders"', target), "postgres", { tabWidth: 4 });
    expect(formatted).toBe(base.replace('"orders"', target));
    expect(formatted).toMatch(/\n    id\s+bigint/i);
  });

  it("keeps nested expressions, quoted dots, comments and foreign references intact", async () => {
    const sql = await formatDdlForDisplay('CREATE TABLE "sales"."order.items" ("a,b" bigint NOT NULL, /* cost */ "price" numeric(15, 2) DEFAULT round(1.12, 2), "note" text DEFAULT \'(hi), there\'::text, FOREIGN KEY ("a,b") REFERENCES "crm"."users" ("id"));', options);
    expect(sql).toContain('"sales"."order.items"');
    expect(sql).toContain("/* cost */");
    expect(sql).toContain("'(hi), there'::text");
    expect(sql).toMatch(/round\(1.12,\s*2\)/i);
    expect(sql).toMatch(/REFERENCES "crm"\."users"\s*\("id"\)/i);
    expect(sql.match(/"a,b"/g)).toHaveLength(2);
  });

  it("does not turn a following definition into a line comment or lose a default during reformatting", async () => {
    const ddl = 'CREATE TABLE public.items ("key" text NOT NULL, -- display note\n "body" text DEFAULT \'O\'\'Reilly, Inc.\'::text, "cost" numeric(5,2) DEFAULT 1.50);';
    const result = await formatDdlForDisplay(ddl, options);
    expect(result).toMatch(/\n  -- display note\n  "body"\s+TEXT/);
    expect(result).toContain("'O''Reilly, Inc.'::text");
    expect(result).toMatch(/"cost"\s+NUMERIC\(5,\s*2\)\s+DEFAULT 1.50/);
    expect(await formatDdlForDisplay(result, options)).toBe(result);
  });

  it.each(["after", "before"] as const)("aligns commented columns and constraints with commas %s definitions", async (commaPosition) => {
    const ddl = 'CREATE TABLE public.items (id bigint, /* size */ -- first\n -- second\n long_name numeric(12,2) NOT NULL, -- guard\n CONSTRAINT "positive" CHECK (id > 0));';
    const settings = { commaPosition, tabWidth: 2 } as const;
    const sql = await formatSqlForDisplay(ddl, "postgres", settings);
    const indent = commaPosition === "before" ? "    " : "  ";
    expect(sql).toContain(`/* size */\n${indent}-- first\n${indent}-- second\n${indent}long_name numeric(12, 2) NOT NULL`);
    expect(sql).toContain(`${indent}id        bigint`);
    expect(sql).toContain(`-- guard\n${indent}CONSTRAINT "positive"`);
    expect(await formatSqlForDisplay(ddl.replace("public.", ""), "postgres", settings)).toBe(sql.replace("public.", ""));
    expect(await formatSqlForDisplay(sql, "postgres", settings)).toBe(sql);
  });

  it("preserves literal whitespace after a line comment", async () => {
    const ddl = "CREATE TABLE items (id bigint, -- note\n body text DEFAULT 'multi\n line', other int);";
    const sql = await formatDdlForDisplay(ddl, options);
    expect(sql).toMatch(/-- note\n  body\s+TEXT\s+DEFAULT 'multi\n line'/);
    expect(await formatDdlForDisplay(sql, options)).toBe(sql);
  });

  it.each([
    ['PARTITION BY RANGE ("id")', /PARTITION BY RANGE\s*\("id"\)/i],
    ['PARTITION BY LIST (lower("note"))', /PARTITION BY LIST\s*\(lower\("note"\)\)/i],
    ["WITH (fillfactor = 90)", /WITH\s*\(fillfactor = 90\)/i],
    ["WITH (fillfactor = 90) TABLESPACE ts", /WITH\s*\(fillfactor = 90\) TABLESPACE ts/i],
  ] as const)("aligns the complete definition before %s", async (suffix, pattern) => {
    const ddl = 'CREATE TABLE "public"."orders" ("id" bigint, "note" character varying(100) NOT NULL, "other" text DEFAULT \'a\') ' + suffix + ";";
    const sql = await formatDdlForDisplay(ddl, options);
    expect(sql).toMatch(/\n  "id"\s+BIGINT,/);
    expect(sql).toMatch(/\n  "note"\s+CHARACTER VARYING\(100\)/);
    expect(sql).toMatch(/\n  "other"\s+TEXT\s+DEFAULT 'a'\n\)/);
    expect(sql).toMatch(pattern);
    const unqualified = await formatDdlForDisplay(ddl.replace('"public".', ""), options);
    expect(unqualified).toBe(sql.replace('"public".', ""));
    expect(sql.endsWith(";")).toBe(true);
  });

  it("aligns plain tables without extra spaces before commas", async () => {
    const sql = await formatSqlForDisplay("CREATE TABLE target (id bigint, label varchar(20));", "postgres");
    expect(sql).toMatch(/bigint,/i);
  });

  it("leaves CTAS column aliases and the parenthesized query outside the definition layout", async () => {
    const sql = await formatSqlForDisplay('CREATE TABLE public.target ("key", "name") AS (SELECT source.key, source.name FROM public.source);', "postgres", { expressionWidth: 40 });
    const plain = await formatSqlForDisplay('CREATE TABLE target ("key", "name") AS (SELECT source.key, source.name FROM public.source);', "postgres", { expressionWidth: 40 });
    expect(plain).toMatch(/target\s*\("key",\s*"name"\)\s+AS/i);
    expect(sql).toMatch(/public\.target\s*\("key",\s*"name"\)\s+AS/i);
    expect(sql).toContain("public.source");
  });

  it("keeps CREATE TABLE AS SELECT on the query path", async () => {
    const sql = await formatSqlForDisplay("CREATE TABLE public.target AS SELECT avg(a) FROM public.source;", "postgres");
    expect(sql).toMatch(/CREATE TABLE public\.target\s+AS\s+SELECT avg\(a\)/i);
    expect(sql).toContain("public.source");
  });
});
