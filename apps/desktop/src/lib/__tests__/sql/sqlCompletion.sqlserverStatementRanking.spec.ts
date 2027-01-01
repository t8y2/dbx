import { describe, expect, it } from "vitest";
import { buildSqlCompletionItemsFromContext } from "@/lib/sql/sqlCompletion";
import { analyzeSqlCompletion } from "@/lib/sql/sqlCompletionAnalysis";

describe.each([false, true])("SQL Server keyword and alias completion, semantic=%s (#7788)", (semanticCompletionEnabled) => {
  function complete(sql: string, custom = false) {
    const { completionContext, positionalEligible } = analyzeSqlCompletion({ sql, cursor: sql.length, databaseType: "sqlserver", semanticCompletionEnabled });
    const items = buildSqlCompletionItemsFromContext(completionContext, {
      databaseType: "sqlserver",
      keywordCase: "upper",
      tables: [{ name: "table1" }, { name: "table2" }],
      columnsByTable: new Map([
        [
          "table1",
          [
            { name: "section", table: "table1" },
            { name: "order_id", table: "table1" },
          ],
        ],
      ]),
      ...(custom ? { snippets: [{ id: "personal", label: "Saved query", prefix: "se", body: "SELECT 42" }] } : {}),
    });
    return { items, positionalEligible };
  }
  it.each(["se", "   SE", "SELECT 1;\nse", "-- sample\nsE", "SELECT 1\nGO\nse", "SELECT 1\n  go 2 -- repeat\nse"])("ranks SELECT and SET above fuzzy matches at the start of %s", (sql) => {
    expect(
      complete(sql)
        .items.slice(0, 2)
        .map((i) => i.label),
    ).toEqual(["SELECT", "SET"]);
  });
  it("preserves exact user and built-in snippet triggers, column references and SET", () => {
    expect(complete("SELECT go se").items[0]?.label).not.toBe("SELECT");
    expect(complete("se", true).items[0]?.label).toBe("Saved query");
    expect(complete("sel").items[0]?.type).toBe("snippet");
    expect(complete("SELECT * FROM table1 t WHERE t.se").items[0]?.type).toBe("column");
    expect(complete("set").items[0]?.label).toBe("SET");
  });
  it.each(["SELECT * FROM table1 a", "SELECT * FROM table1 AS a", "SELECT * FROM table1 a JOIN table2 b", "SELECT * FROM table1 x JOIN table2 a"])("does not open over a single-letter alias in %s", (sql) => {
    const result = complete(sql);
    expect(result.items).toEqual([]);
    expect(result.positionalEligible).toBe(false);
  });
  it("continues the predicate once ON is complete", () => {
    expect(complete("SELECT * FROM table1 a JOIN table2 b ON o").items[0]?.type).toBe("column");
  });
  it("still offers clause prefixes and only prioritizes ON in a pending join", () => {
    expect(complete("SELECT * FROM table1 as").items[0]?.label).toBe("AS");
    expect(complete("SELECT * FROM table1 wh").items[0]?.label).toBe("WHERE");
    expect(complete("SELECT * FROM table1 a o").items[0]?.label).toBe("ORDER");
    expect(complete("SELECT * FROM table1 a JOIN table2 b o").items[0]?.label).toBe("ON");
    expect(complete("SELECT * FROM table1 a JOIN table2 b /* alias */ o").items[0]?.label).toBe("ON");
    expect(complete("SELECT * FROM table1 a CROSS JOIN table2 b o").items[0]?.label).toBe("ORDER");
    expect(complete("SELECT * FROM table1 a JOIN table2 b ON a.").items.some((i) => i.type === "column")).toBe(true);
  });
});
