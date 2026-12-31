import * as langSql from "@codemirror/lang-sql";
import { ensureSyntaxTree, foldable, foldService } from "@codemirror/language";
import { Compartment, EditorState } from "@codemirror/state";
import { describe, expect, it, vi } from "vitest";
import { analyzeSqlStatements } from "@/lib/sql/sqlStatementAnalysis";
import { createDbxCodeMirrorSqlDialect } from "@/lib/editor/codemirrorSqlDialect";
import { collectUnionBranchFoldRanges, computeBlockFoldRanges, createSqlBlockFoldService, sqlBlockFoldService } from "@/lib/editor/codemirrorSqlBlockFolding";

function stateFor(doc: string, dialectName: "mysql" | "postgres" | "sqlserver" = "mysql", folding = sqlBlockFoldService): EditorState {
  const state = EditorState.create({
    doc,
    extensions: [langSql.sql({ dialect: createDbxCodeMirrorSqlDialect(langSql, dialectName) }), folding],
  });
  expect(ensureSyntaxTree(state, doc.length, 5_000)).not.toBeNull();
  return state.update({}).state;
}

function foldedTextAtLine(state: EditorState, lineNumber: number): string | null {
  const line = state.doc.line(lineNumber);
  const range = foldable(state, line.from, line.to);
  return range ? state.sliceDoc(range.from, range.to) : null;
}

describe("sqlBlockFoldService", () => {
  it.each(["$$", "$body$"])("folds a complete PostgreSQL DO %s block separately from its following query", (tag) => {
    const block = ["DO /* anonymous block */ " + tag, "DECLARE n integer;", "BEGIN", "  FOR n IN 1..2 LOOP", "    PERFORM n;", "  END LOOP;", "END;", tag + " LANGUAGE plpgsql"].join("\n");
    const sql = `SELECT 1;\n${block};\nSELECT 2;`;
    const state = stateFor(sql, "postgres", createSqlBlockFoldService("postgres"));

    expect(foldedTextAtLine(state, 2)).toBe("\nDECLARE n integer;\nBEGIN\n  FOR n IN 1..2 LOOP\n    PERFORM n;\n  END LOOP;\nEND;\n");
    expect(foldedTextAtLine(state, 4)).toContain("END LOOP;");
    expect(foldedTextAtLine(state, 10)).toBeNull();

    const analysis = analyzeSqlStatements({ sql, databaseType: "postgres", syntaxDialect: "postgres", includeFolds: true });
    expect(analysis.ranges.map((range) => range.sql)).toEqual(["SELECT 1", block, "SELECT 2"]);
    expect(analysis.folds?.get(2)).toEqual(computeBlockFoldRanges(state, "postgres").get(2));
  });

  it("only adds a DO fold for a closed PostgreSQL body", () => {
    const dialect = createSqlBlockFoldService("postgres");
    const prefix = "DO LANGUAGE plpgsql $tag$\nBEGIN\n  NULL;\nEND;\n";
    const unfinished = stateFor(prefix + "$other$", "postgres", dialect);
    const closed = stateFor(prefix + "$tag$;", "postgres", dialect);
    const literal = stateFor("SELECT $$\nDO $$;", "postgres", dialect);

    expect(computeBlockFoldRanges(unfinished, "postgres").has(1)).toBe(false);
    expect(foldedTextAtLine(closed, 1)).toBe("\nBEGIN\n  NULL;\nEND;\n");
    expect(computeBlockFoldRanges(literal, "postgres").has(2)).toBe(false);
  });

  it("does not flatten SQL documents for REST request detection", () => {
    const state = stateFor("BEGIN\n SELECT 1;\nEND", "mysql", createSqlBlockFoldService("mysql"));
    const flatten = vi.spyOn(state.doc, "toString");
    expect(foldedTextAtLine(state, 1)).toBe("\n SELECT 1;\n");
    expect(flatten).not.toHaveBeenCalled();
  });

  it("uses background ranges without falling back to a synchronous scan", () => {
    const cached = vi.fn(() => null);
    const state = stateFor("BEGIN\n SELECT 1;\nEND", "mysql", createSqlBlockFoldService("mysql", cached));
    const service = state.facet(foldService)[0];
    expect(service(state, 0, state.doc.line(1).to)).toBeNull();
    expect(cached).toHaveBeenCalled();
  });
  it.each(["elasticsearch", "easysearch", "meilisearch"] as const)("folds one %s REST request without a semicolon", (databaseType) => {
    const sql = `POST /orders/_search
{
  "query": { "match_all": {} }
}`;
    const state = stateFor(sql, "mysql", createSqlBlockFoldService(databaseType));

    expect(sql).not.toContain(";");
    expect(foldedTextAtLine(state, 1)).toBe('\n{\n  "query": { "match_all": {} }\n}');
  });

  it("folds multiple REST requests independently", () => {
    const sql = `POST /orders/_search
{
  "query": { "match_all": {} }
}

GET /orders/_count
{
  "query": { "term": { "status": "paid" } }
}`;
    const state = stateFor(sql);

    expect(sql).not.toContain(";");
    expect(foldedTextAtLine(state, 1)).toBe('\n{\n  "query": { "match_all": {} }\n}');
    expect(foldedTextAtLine(state, 6)).toBe('\n{\n  "query": { "term": { "status": "paid" } }\n}');
  });

  it("keeps REST request comments and blank lines outside individual folds", () => {
    const sql = `# first request
POST /orders/_search
{
  "query": { "match_all": {} }
}

// second request
POST /orders/_search
{
  "query": { "term": { "status": "paid" } }
}`;
    const state = stateFor(sql);

    expect(foldedTextAtLine(state, 2)).toBe('\n{\n  "query": { "match_all": {} }\n}');
    expect(foldedTextAtLine(state, 8)).toBe('\n{\n  "query": { "term": { "status": "paid" } }\n}');
  });

  it("keeps ordinary SQL block and CASE folding unchanged", () => {
    const sql = `BEGIN
  SELECT CASE
    WHEN status = 'paid' THEN 1
    ELSE 0
  END;
END`;
    const state = stateFor(sql);

    expect(foldedTextAtLine(state, 1)).toContain("SELECT CASE");
    expect(foldedTextAtLine(state, 2)).toBe("\n    WHEN status = 'paid' THEN 1\n    ELSE 0\n  ");
  });

  it("folds a BEGIN...END block, from the end of the BEGIN line to the start of END", () => {
    const sql = "CREATE PROCEDURE p()\nBEGIN\n  SELECT 1;\nEND";
    const state = stateFor(sql);

    expect(foldedTextAtLine(state, 2)).toBe("\n  SELECT 1;\n");
  });

  it("does not fold IF...END IF (issue #6574's original complaint) -- no node exists for it, and folds nothing else either", () => {
    const sql = "BEGIN\n  IF 1 = 1 THEN\n    SELECT 1;\n  END IF;\nEND";
    const state = stateFor(sql);

    // Line 2 ("IF 1 = 1 THEN") is not opened by this service, so no BEGIN/CASE-block fold starts there.
    expect(foldedTextAtLine(state, 2)).toBeNull();
  });

  it("regression: a bare END followed by a next-line IF statement is not read as END IF (dbx#15561)", () => {
    // T-SQL writes the next `IF` on the line(s) right after a block's `END`. The continuation
    // lookahead only skipped whitespace/comments and a line break is whitespace, so
    // "END\n\nIF @b = 2" was taken for MySQL's `END IF`: that END never popped, the first block's
    // `BEGIN` stayed on the stack, and its fold marker and BEGIN/END match highlight vanished as
    // soon as the second block was added below it.
    const sql = `IF @a = 1
BEGIN
  IF EXISTS (SELECT 1)
  BEGIN
    SELECT 1;
  END
END

IF @b = 2
BEGIN
  SELECT 2;
END`;
    const state = stateFor(sql, "sqlserver");

    expect(foldedTextAtLine(state, 4)).toBe("\n    SELECT 1;\n  ");
    expect(foldedTextAtLine(state, 2)).toBe("\n  IF EXISTS (SELECT 1)\n  BEGIN\n    SELECT 1;\n  END\n");
    expect(foldedTextAtLine(state, 10)).toBe("\n  SELECT 2;\n");
  });

  it("regression: a labeled END WHILE closer must not pop the enclosing BEGIN (MySQL `LEAVE lbl` idiom)", () => {
    // `endsStatement` used to require `;`/end-of-document directly after the continuation word, so
    // the label identifier in `END WHILE lbl;` made it return false and that `END` popped the
    // enclosing `BEGIN...END` pair, desyncing every later pair (same mechanism as dbx#15561).
    const sql = `BEGIN
  WHILE done = 0 DO
    SET done = 1;
  END WHILE outer_loop;
  SELECT 2;
END`;
    const state = stateFor(sql);

    expect(foldedTextAtLine(state, 1)).toContain("END WHILE outer_loop;");
  });

  it("regression: a labeled END LOOP closer still skips the whole statement", () => {
    const sql = `BEGIN
  LOOP
    LEAVE main_loop;
  END LOOP main_loop;
  SELECT 2;
END`;
    const state = stateFor(sql);

    const folded = foldedTextAtLine(state, 1);
    expect(folded).not.toBeNull();
    expect(folded).toContain("END LOOP main_loop;");
  });

  it("regression: a same-line IF statement after a bare END still closes the block (dbx#15561)", () => {
    // A one-line T-SQL script puts the next statement's `IF` in the slot right after the block's
    // `END` ("END IF @b = 2 BEGIN"), which reads like `END IF` unless the `;` requirement is
    // applied on top of the same-line check.
    const sql = `IF @a = 1
BEGIN
  SELECT 1;
END IF @b = 2
BEGIN
  SELECT 2;
END`;
    const state = stateFor(sql, "sqlserver");

    expect(foldedTextAtLine(state, 2)).toBe("\n  SELECT 1;\n");
    expect(foldedTextAtLine(state, 5)).toBe("\n  SELECT 2;\n");
  });

  it("regression: END IF with a trailing line comment before its terminator is still a closer", () => {
    const sql = "BEGIN\n  IF 1 = 1 THEN\n    SELECT 1;\n  END IF -- done\n  ;\nEND";
    const state = stateFor(sql);

    expect(foldedTextAtLine(state, 1)).toContain("END IF -- done");
  });

  it("regression: END IF inside a BEGIN block must not be mistaken for BEGIN's own closer", () => {
    // Before the fix, the first `END` (of "END IF") popped the BEGIN entry off the stack early,
    // so the BEGIN fold ended at "END IF" instead of the real outer END, and the final bare
    // `END` was left unmatched.
    const sql = "BEGIN\n  IF 1 = 1 THEN\n    SELECT 1;\n  END IF;\nEND";
    const state = stateFor(sql);

    const folded = foldedTextAtLine(state, 1);
    expect(folded).not.toBeNull();
    expect(folded).toContain("END IF;"); // the real outer END must swallow the inner "END IF;" too
    expect(state.sliceDoc(0, foldable(state, state.doc.line(1).from, state.doc.line(1).to)!.to)).toBe("BEGIN\n  IF 1 = 1 THEN\n    SELECT 1;\n  END IF;\n");
  });

  it("folds nested BEGIN...END blocks independently", () => {
    const sql = "BEGIN\n  BEGIN\n    SELECT 1;\n  END;\n  SELECT 2;\nEND";
    const state = stateFor(sql);

    expect(foldedTextAtLine(state, 2)).toBe("\n    SELECT 1;\n  ");
    expect(foldedTextAtLine(state, 1)).toBe("\n  BEGIN\n    SELECT 1;\n  END;\n  SELECT 2;\n");
  });

  it("folds CASE...END (expression form, bare END)", () => {
    const sql = "SELECT CASE\n  WHEN a THEN 1\n  ELSE 2\nEND FROM t";
    const state = stateFor(sql);

    expect(foldedTextAtLine(state, 1)).toBe("\n  WHEN a THEN 1\n  ELSE 2\n");
  });

  it("folds CASE...END CASE (procedural statement form) and does not treat the trailing CASE as a new opener", () => {
    const sql = "BEGIN\n  CASE v\n    WHEN 1 THEN SELECT 1;\n  END CASE;\nEND";
    const state = stateFor(sql);

    expect(foldedTextAtLine(state, 2)).toBe("\n    WHEN 1 THEN SELECT 1;\n  ");
  });

  it("regression: END TRY / END CATCH must not be treated as closing an enclosing BEGIN", () => {
    const sql = "BEGIN\n  BEGIN TRY\n    SELECT 1;\n  END TRY\n  BEGIN CATCH\n    SELECT 2;\n  END CATCH;\nEND";
    const state = stateFor(sql, "sqlserver");

    const folded = foldedTextAtLine(state, 1);
    expect(folded).not.toBeNull();
    expect(folded).toContain("END CATCH;"); // outer BEGIN must extend all the way to the real outer END
  });

  it.each(["BEGIN TRAN", "begin transaction", "BeGiN DiStRiBuTeD TrAnSaCtIoN"])("does not treat SQL Server %s as a block opener inside BEGIN...END", (transactionBegin) => {
    const sql = `BEGIN
  ${transactionBegin};
  SELECT CASE
    WHEN 1 = 1 THEN 1
    ELSE 0
  END;
  COMMIT TRAN;
END`;
    const state = stateFor(sql, "sqlserver");

    expect(foldedTextAtLine(state, 2)).toBeNull();
    expect(foldedTextAtLine(state, 3)).toBe("\n    WHEN 1 = 1 THEN 1\n    ELSE 0\n  ");
    const folded = foldedTextAtLine(state, 1);
    expect(folded).not.toBeNull();
    expect(folded).toContain("COMMIT TRAN;");
  });

  it("keeps a similarly prefixed BEGIN word as an ordinary block opener", () => {
    const sql = "BEGIN TRANS\n  SELECT CASE\n    WHEN 1 = 1 THEN 1\n  END;\nEND";
    const state = stateFor(sql, "sqlserver");

    expect(foldedTextAtLine(state, 1)).toContain("SELECT CASE");
    expect(foldedTextAtLine(state, 2)).toBe("\n    WHEN 1 = 1 THEN 1\n  ");
  });

  it("ignores keywords inside string/identifier/comment text", () => {
    const sql = "BEGIN\n  SELECT 'BEGIN END CASE', \"END\";\n  /* BEGIN nested comment END */\nEND";
    const state = stateFor(sql);

    expect(foldedTextAtLine(state, 1)).toBe("\n  SELECT 'BEGIN END CASE', \"END\";\n  /* BEGIN nested comment END */\n");
  });

  it("folds a multiline top-level SELECT through its statement terminator", () => {
    const sql = `SELECT customer_id,
  total_amount
FROM customer_order_summary
WHERE total_amount > 0
ORDER BY total_amount DESC;`;
    const state = stateFor(sql);

    expect(foldedTextAtLine(state, 1)).toBe("\n  total_amount\nFROM customer_order_summary\nWHERE total_amount > 0\nORDER BY total_amount DESC");
  });

  it.each([
    [
      "UPDATE",
      `UPDATE customer_order_summary
SET total_amount = 1
WHERE customer_id = 2;`,
      "\nSET total_amount = 1\nWHERE customer_id = 2",
    ],
    [
      "INSERT",
      `INSERT INTO customer_order_summary (customer_id)
VALUES (2);`,
      "\nVALUES (2)",
    ],
    [
      "DELETE",
      `DELETE FROM customer_order_summary
WHERE customer_id = 2;`,
      "\nWHERE customer_id = 2",
    ],
  ] as const)("folds a multiline top-level %s through its statement terminator", (_keyword, sql, expected) => {
    const state = stateFor(sql, "mysql", createSqlBlockFoldService("mysql"));

    expect(foldedTextAtLine(state, 1)).toBe(expected);
  });

  it("returns null for a line with no block opener", () => {
    const sql = "SELECT 1;\nSELECT 2;";
    const state = stateFor(sql);

    expect(foldedTextAtLine(state, 1)).toBeNull();
    expect(foldedTextAtLine(state, 2)).toBeNull();
  });

  it("folds each CTE and nested FROM subquery in the reported PostgreSQL structure", () => {
    const sql = `WITH t1 AS (
    SELECT fee_code
    FROM fact_activity
)
, t2 AS (
    SELECT fee_code
    FROM fact_verification
)
, t3 AS (
    SELECT fee_code
    FROM (
        SELECT fee_code
        FROM fact_extract
    ) extracted
)
SELECT *
FROM t1
LEFT JOIN t2 ON t1.fee_code = t2.fee_code
LEFT JOIN t3 ON t1.fee_code = t3.fee_code;`;
    const state = stateFor(sql, "postgres");

    expect(foldedTextAtLine(state, 1)).toBe("\n    SELECT fee_code\n    FROM fact_activity\n");
    expect(foldedTextAtLine(state, 5)).toBe("\n    SELECT fee_code\n    FROM fact_verification\n");
    expect(foldedTextAtLine(state, 9)).toContain("FROM (\n");
    expect(foldedTextAtLine(state, 11)).toBe("\n        SELECT fee_code\n        FROM fact_extract\n    ");
  });

  it("folds a LEFT JOIN subquery from its opening line", () => {
    const sql = `SELECT account.id
FROM account
LEFT JOIN (
  SELECT account_id, SUM(amount) AS total
  FROM fee
  GROUP BY account_id
) summary ON summary.account_id = account.id;`;
    const state = stateFor(sql, "postgres");

    expect(foldedTextAtLine(state, 3)).toBe("\n  SELECT account_id, SUM(amount) AS total\n  FROM fee\n  GROUP BY account_id\n");
  });

  it("folds multiline parenthesized IN lists while keeping the surrounding SQL visible", () => {
    const sql = `SELECT *
FROM account
WHERE account_id IN (
  '7687402546616451098',
  '7687402818521628718',
  '7687402206655496235'
)
AND status = 'active';`;
    const state = stateFor(sql);

    expect(foldedTextAtLine(state, 3)).toBe("\n  '7687402546616451098',\n  '7687402818521628718',\n  '7687402206655496235'\n");
  });

  it("folds SELECT branches around UNION ALL at the same query level", () => {
    const sql = `WITH combined AS (
  SELECT id, amount
  FROM current_fees
  UNION ALL
  SELECT id, amount
  FROM archived_fees
)
SELECT *
FROM combined
UNION ALL
SELECT *
FROM manual_fees;`;
    const state = stateFor(sql, "postgres");

    expect(foldedTextAtLine(state, 2)).toBe("\n  FROM current_fees\n  ");
    expect(foldedTextAtLine(state, 5)).toBe("\n  FROM archived_fees\n");
    expect(foldedTextAtLine(state, 8)).toBe("\nFROM combined\n");
    expect(foldedTextAtLine(state, 11)).toBe("\nFROM manual_fees");
  });

  it("precomputes UNION branch boundaries with one token-position read per token", () => {
    const branchCount = 1_000;
    let positionReads = 0;
    const tokens: Array<{ readonly from: number; readonly keyword: "SELECT" | "UNION" }> = Array.from({ length: branchCount * 2 - 1 }, (_, index) => ({
      keyword: index % 2 === 0 ? "SELECT" : "UNION",
      get from() {
        positionReads++;
        return index * 10;
      },
    }));
    const scopeEnd = tokens.length * 10;

    const ranges = collectUnionBranchFoldRanges(tokens, scopeEnd);

    expect(ranges).toHaveLength(branchCount);
    expect(ranges[0]).toEqual({ from: 0, to: 10 });
    expect(ranges.at(-1)).toEqual({ from: (tokens.length - 1) * 10, to: scopeEnd });
    expect(positionReads).toBe(tokens.length);
  });

  it("does not create query folds for keywords in strings, comments, or same-line subqueries", () => {
    const sql = `SELECT '(SELECT fake)' AS text_value;
-- LEFT JOIN (SELECT fake)
SELECT * FROM (SELECT 1 AS value) one_line;`;
    const state = stateFor(sql, "postgres");

    expect(foldedTextAtLine(state, 1)).toBeNull();
    expect(foldedTextAtLine(state, 2)).toBeNull();
    expect(foldedTextAtLine(state, 3)).toBeNull();
  });

  it("regression: a BEGIN...END block entirely on one line must not produce an inverted fold range", () => {
    // `from`/`to` were both derived from the shared line, and `from` (end of line) fell after
    // `to` (start of END) -- CodeMirror's foldable() must not surface that as a range at all.
    const sql = "PROCEDURE p() BEGIN END";
    const state = stateFor(sql);

    expect(foldedTextAtLine(state, 1)).toBeNull();
  });

  it.each(["/* comment */", "/* outer /* inner */ note */"])("regression: a comment between END and CASE/TRY/CATCH must not break continuation detection (%s)", (comment) => {
    // Before the fix, the gap check required pure whitespace, so a comment there made `END`
    // look like a bare closer; the literal `CASE`/`TRY`/`CATCH` word right after was then
    // pushed as an unmatched new opener, desyncing every fold pairing after it.
    const sql = `BEGIN\n  CASE v\n    WHEN 1 THEN SELECT 1;\n  END ${comment} CASE;\nEND`;
    const state = stateFor(sql);

    expect(foldedTextAtLine(state, 2)).toBe("\n    WHEN 1 THEN SELECT 1;\n  ");
    const folded = foldedTextAtLine(state, 1);
    expect(folded).not.toBeNull();
    expect(folded).toContain(`END ${comment} CASE;`);
  });

  it("keeps the enclosing block fold when nested comments separate transaction keywords", () => {
    const sql = "BEGIN\n  BEGIN /* outer /* inner */ note */ DISTRIBUTED /* outer /* inner */ note */ TRANSACTION;\n  SELECT 1;\n  COMMIT;\nEND";
    const state = stateFor(sql, "sqlserver", createSqlBlockFoldService("sqlserver"));

    expect(foldedTextAtLine(state, 1)).toBe(sql.slice(sql.indexOf("\n"), sql.lastIndexOf("END")));
  });

  it.each(["\n", "\r\n"])("bounds folding time when a separator comment precedes a procedure label (%j)", (newline) => {
    const sql = ["BEGIN", "  SELECT 1;", "END", "-".repeat(47), "next_label:", "SELECT 2;"].join(newline);
    const state = stateFor(sql, "sqlserver", createSqlBlockFoldService("sqlserver"));
    const start = performance.now();

    // EditorState normalizes CRLF input to its default LF line separator.
    expect(foldedTextAtLine(state, 1)).toBe("\n  SELECT 1;\n");
    expect(performance.now() - start).toBeLessThan(500);
  });

  it("keeps END CASE paired across long same-line separator comments", () => {
    // `END` and its continuation must share a line (dbx#15561), so the comment that separates them
    // has to be a block comment here; the gap scan still has to stay linear on a 1000-dash body.
    const dashes = "-".repeat(1000);
    const sql = `BEGIN\n  CASE v\n    WHEN 1 THEN SELECT 1;\n  END /* ${dashes} */ CASE;\nEND`;
    const state = stateFor(sql, "mysql", createSqlBlockFoldService("mysql"));
    const start = performance.now();

    expect(foldedTextAtLine(state, 2)).toBe("\n    WHEN 1 THEN SELECT 1;\n  ");
    expect(foldedTextAtLine(state, 1)).toContain(`/* ${dashes} */ CASE;`);
    expect(performance.now() - start).toBeLessThan(500);
  });

  it("still folds correctly after a dialect reconfigure with the document unchanged", () => {
    // QueryEditor.vue's databaseType/dialect watcher reconfigures the language extension in a
    // Compartment, via a dispatch with no doc `changes`, whenever the user switches a tab's
    // connection dialect without editing text -- exercise that same sequence here.
    const languageComp = new Compartment();
    const sql = "BEGIN\n  BEGIN TRY\n    SELECT 1;\n  END TRY\nEND";
    let state = EditorState.create({
      doc: sql,
      extensions: [languageComp.of(langSql.sql({ dialect: createDbxCodeMirrorSqlDialect(langSql, "mysql") })), sqlBlockFoldService],
    });
    ensureSyntaxTree(state, sql.length, 5_000);
    expect(foldedTextAtLine(state, 1)).toContain("END TRY");

    // Reconfigure only -- no `changes`, so `state.doc` (the `Text` instance) stays identical.
    const before = state.doc;
    state = state.update({
      effects: languageComp.reconfigure(langSql.sql({ dialect: createDbxCodeMirrorSqlDialect(langSql, "sqlserver") })),
    }).state;
    expect(state.doc).toBe(before);
    ensureSyntaxTree(state, sql.length, 5_000);

    expect(foldedTextAtLine(state, 1)).toContain("END TRY");
  });

  it("folds -- region / -- endregion code blocks alongside nested SQL blocks without calling doc.toString()", () => {
    const sql = ["-- region Outer", "SET @a = 1;", "-- region Inner", "BEGIN", "  SELECT 1;", "END;", "-- endregion", "-- endregion"].join("\n");
    const state = stateFor(sql, "mysql", createSqlBlockFoldService("mysql"));
    const flatten = vi.spyOn(state.doc, "toString");

    expect(foldedTextAtLine(state, 1)).toBe("\nSET @a = 1;\n-- region Inner\nBEGIN\n  SELECT 1;\nEND;\n-- endregion\n-- endregion");
    expect(foldedTextAtLine(state, 3)).toBe("\nBEGIN\n  SELECT 1;\nEND;\n-- endregion");
    expect(foldedTextAtLine(state, 4)).toBe("\n  SELECT 1;\n");
    expect(flatten).not.toHaveBeenCalled();
  });
});
