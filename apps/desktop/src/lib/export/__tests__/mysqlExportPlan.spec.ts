import { describe, expect, it, vi } from "vitest";
import { MYSQL_EXPORT_LIMIT, mysqlDerivedTableCandidate, recommendMysqlExport } from "../mysqlExportPlan";
import type { QueryResultExportRequest } from "@/lib/backend/tauri";

const sql = "SELECT a.id, a.label, b.payload FROM a LEFT JOIN (SELECT k, payload FROM b WHERE id < 57000) AS b ON a.id = b.k";
const request = { sql, queryBaseSql: sql, databaseType: "mysql", format: "xlsx", sourceClientSessionId: "tab-1", sourceClientSessionToken: "physical-a" } as QueryResultExportRequest;
const columns = ["select_type", "table", "type", "key", "rows", "filtered"];
// MySQL 8.4.10, 40k left rows and 10M right rows. Keep only fields used by the decision.
function original(rows = 40468) {
  return {
    mysql_source_session_token: "physical-a",
    columns,
    rows: [
      ["SIMPLE", "a", "ALL", null, rows, "100.00"],
      ["SIMPLE", "b", "ref", "k", "288", "100.00"],
    ],
  };
}
function materialized(rows = 115746, filtered = 100, matches = 10) {
  return {
    mysql_source_session_token: "physical-a",
    columns,
    rows: [
      ["PRIMARY", "a", "ALL", null, 40468, 100],
      ["PRIMARY", "<derived2>", "ref", "<auto_key0>", matches, 100],
      ["DERIVED", "b", rows === 115746 ? "range" : "ALL", "PRIMARY", rows, filtered],
    ],
  };
}
describe("MySQL export recommendation", () => {
  it("only inserts the limit at the end of the right subquery", () => {
    const input = sql.replace("id < 57000", "label = 'join (limit)'\n").replace("FROM a", "FROM `a`") + ";";
    expect(mysqlDerivedTableCandidate(input)?.optimized).toBe(input.replace("\n)", " " + MYSQL_EXPORT_LIMIT + "\n)"));
  });
  it("keeps SUBSTRING_INDEX projections intact and declines unknown functions", () => {
    const input = sql.replace("a.id, a.label", "SUBSTRING_INDEX(a.label, '-', 1) AS prefix");
    expect(mysqlDerivedTableCandidate(input)?.optimized).toBe(input.replace("57000)", "57000 " + MYSQL_EXPORT_LIMIT + ")"));
    expect(mysqlDerivedTableCandidate(input.replace("SUBSTRING_INDEX", "my_function"))).toBeUndefined();
  });
  it.each([" LIMIT 2", "; DELETE FROM a", " UNION SELECT 1", " FOR UPDATE", " ORDER BY a.id", " /* comment */", " WHERE a.id = @x", " WHERE sleep(1)", " WHERE 'unterminated"])("declines unsupported SQL %s", (suffix) => {
    expect(mysqlDerivedTableCandidate(sql + suffix)).toBeUndefined();
  });
  it.each([{ sourceClientSessionToken: undefined }, { sourceClientSessionId: undefined }, { txnSessionId: "tx" }, { rowLimit: 10 }, { setupSql: ["SET @x=1"] }, { databaseType: "postgres" }, { queryBaseSql: "SELECT 1" }, { useAgentCursor: true }, { format: "sql" }] as const)(
    "avoids extra queries for %j",
    async (extra) => {
      const explain = vi.fn();
      expect(await recommendMysqlExport({ ...request, ...extra } as QueryResultExportRequest, explain)).toBeUndefined();
      expect(explain).not.toHaveBeenCalled();
    },
  );
  it("compares two estimates without running the SELECT", async () => {
    const explain = vi.fn().mockResolvedValueOnce(original()).mockResolvedValueOnce(materialized());
    const plan = await recommendMysqlExport(request, explain);
    expect(plan).toMatchObject({ originalReads: 11654784, optimizedReads: 520426, probes: 40468 });
    expect(explain.mock.calls).toEqual([["EXPLAIN FORMAT=TRADITIONAL " + sql], ["EXPLAIN FORMAT=TRADITIONAL " + sql.replace("57000)", "57000 " + MYSQL_EXPORT_LIMIT + ")")]]);
  });
  it("accepts a selective filter with much lower fan-out", async () => {
    const sparse = sql.replace("id < 57000", "flag = 1");
    expect(
      await recommendMysqlExport(
        { ...request, sql: sparse, queryBaseSql: sparse },
        vi
          .fn()
          .mockResolvedValueOnce(original())
          .mockResolvedValueOnce(materialized(9747684, 10, 24)),
      ),
    ).toBeDefined();
  });
  it("does not materialize 10M rows for 100 outer keys", async () => {
    const explain = vi.fn().mockResolvedValue(original(100));
    expect(await recommendMysqlExport(request, explain)).toBeUndefined();
    expect(explain).toHaveBeenCalledTimes(1);
  });
  it.each([original(), materialized(15000000, 1), materialized(2000000), materialized(10000, 100, 200), { ...materialized(), truncated: true }])("declines unchanged, costly or incomplete plans", async (after) => {
    expect(await recommendMysqlExport(request, vi.fn().mockResolvedValueOnce(original()).mockResolvedValueOnce(after))).toBeUndefined();
  });
  it.each([undefined, "physical-b"])("rejects a probe on a missing or replaced connection (%s)", async (token) => {
    const first = vi.fn().mockResolvedValueOnce({ ...original(), mysql_source_session_token: token });
    expect(await recommendMysqlExport(request, first)).toBeUndefined();
    expect(first).toHaveBeenCalledTimes(1);
    const second = vi
      .fn()
      .mockResolvedValueOnce(original())
      .mockResolvedValueOnce({ ...materialized(), mysql_source_session_token: token });
    expect(await recommendMysqlExport(request, second)).toBeUndefined();
  });
  it("declines a transaction observed during either probe", async () => {
    const first = vi.fn().mockResolvedValueOnce({ ...original(), auto_commit_open_transaction: true });
    expect(await recommendMysqlExport(request, first)).toBeUndefined();
    expect(first).toHaveBeenCalledTimes(1);
    const second = vi
      .fn()
      .mockResolvedValueOnce(original())
      .mockResolvedValueOnce({ ...materialized(), auto_commit_open_transaction: true });
    expect(await recommendMysqlExport(request, second)).toBeUndefined();
  });
  it("does not recommend when derived_merge is already off", async () => {
    const explain = vi.fn().mockResolvedValue(materialized());
    expect(await recommendMysqlExport(request, explain)).toBeUndefined();
    expect(explain).toHaveBeenCalledTimes(1);
  });
  it("keeps the original export when EXPLAIN fails", async () => {
    expect(await recommendMysqlExport(request, vi.fn().mockRejectedValue(new Error("timeout")))).toBeUndefined();
  });
});
