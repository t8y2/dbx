import { describe, expect, it } from "vitest";
import {
  MAX_QUERY_RESULT_MAX_ROWS,
  agentProtocolQueryResultMaxRows,
  capQueryResultTotal,
  capSinglePagePaginationLimit,
  continuousQueryResultMaxRows,
  effectiveDataGridPageSize,
  effectiveQueryResultMaxRows,
  limitQueryPagination,
  normalizeQueryResultMaxRows,
  queryResultLimitReached,
  resolveDiscreteQueryPaginationMaxRows,
  resolveQueryResultMaxRows,
} from "../queryResultRowLimit";

describe("query result row limits", () => {
  it("preserves the legacy 100,000-row default", () => {
    expect(effectiveQueryResultMaxRows(undefined, undefined)).toBe(100_000);
    expect(effectiveQueryResultMaxRows(true, 250_000)).toBe(250_000);
  });

  it("uses the Java signed-int boundary for unlimited Agent execution", () => {
    expect(effectiveQueryResultMaxRows(false, 100_000)).toBeUndefined();
    expect(agentProtocolQueryResultMaxRows(undefined)).toBe(MAX_QUERY_RESULT_MAX_ROWS);
    expect(continuousQueryResultMaxRows(false, 100_000)).toBe(MAX_QUERY_RESULT_MAX_ROWS);
    expect(continuousQueryResultMaxRows(true, 250_000)).toBe(250_000);
    expect(normalizeQueryResultMaxRows(MAX_QUERY_RESULT_MAX_ROWS + 1)).toBe(MAX_QUERY_RESULT_MAX_ROWS);
  });

  it("limits the final page and caps totals", () => {
    expect(limitQueryPagination({ limit: 100, offset: 950 }, 1_000)).toEqual({ limit: 50, offset: 950 });
    expect(limitQueryPagination({ limit: 100, offset: 2_000 }, 1_000)).toEqual({ limit: 100, offset: 900 });
    expect(queryResultLimitReached(950, 50, 1_000)).toBe(true);
    expect(queryResultLimitReached(900, 50, 1_000)).toBe(false);
    expect(capQueryResultTotal(1_500, 1_000)).toBe(1_000);
    expect(capQueryResultTotal(1_500, undefined)).toBe(1_500);
  });

  it("keeps the configured page size when a last-page jump exceeds the row cap", () => {
    expect(limitQueryPagination({ limit: 100, offset: 2_952_900 }, 100_000)).toEqual({ limit: 100, offset: 99_900 });
    expect(limitQueryPagination({ limit: 100, offset: 2_952_900 }, undefined)).toEqual({ limit: 100, offset: 2_952_900 });
    expect(limitQueryPagination({ limit: 100, offset: 2_000 }, 1_050)).toEqual({ limit: 50, offset: 1_000 });
    expect(limitQueryPagination({ limit: 100, offset: 2_000 }, 50)).toEqual({ limit: 50, offset: 0 });
  });

  it("exempts discrete server-side SQL pagination and explicit totals from the cumulative row cap (#16521)", () => {
    expect(resolveDiscreteQueryPaginationMaxRows({ isResultsContext: true, maxRows: 100_000, hasServerSqlPagination: true })).toBeUndefined();
    expect(resolveDiscreteQueryPaginationMaxRows({ isResultsContext: true, maxRows: 100_000, hasServerSqlPagination: false, hasExplicitPaginationTotal: true })).toBeUndefined();
    expect(resolveDiscreteQueryPaginationMaxRows({ isResultsContext: false, maxRows: 100_000, hasServerSqlPagination: false })).toBeUndefined();
    expect(resolveDiscreteQueryPaginationMaxRows({ isResultsContext: true, maxRows: undefined, hasServerSqlPagination: false })).toBeUndefined();
    // Cumulative Agent cursor sessions without server-side SQL paging stay capped.
    expect(resolveDiscreteQueryPaginationMaxRows({ isResultsContext: true, maxRows: 100_000, hasServerSqlPagination: false })).toBe(100_000);
  });

  it("honors explicit per-query row-cap overrides without raising an enabled cap implicitly (#16273)", () => {
    expect(resolveQueryResultMaxRows(true, 500)).toBe(500);
    expect(resolveQueryResultMaxRows(true, 500, undefined)).toBe(500);
    expect(resolveQueryResultMaxRows(true, 500, 100)).toBe(500);
    expect(resolveQueryResultMaxRows(true, 500, 0)).toBe(500);
    expect(resolveQueryResultMaxRows(true, 100_000, 200_000)).toBe(200_000);
    expect(resolveQueryResultMaxRows(true, 100_000, MAX_QUERY_RESULT_MAX_ROWS + 10)).toBe(MAX_QUERY_RESULT_MAX_ROWS);
    expect(resolveQueryResultMaxRows(false, 500, 200_000)).toBeUndefined();
  });

  it("caps single-page size and pagination limit against an enabled row cap while preserving discrete SQL offsets", () => {
    expect(effectiveDataGridPageSize(1_000, 500)).toBe(500);
    expect(effectiveDataGridPageSize(500, 1_000)).toBe(500);
    expect(effectiveDataGridPageSize(200_000, undefined)).toBe(200_000);
    expect(capSinglePagePaginationLimit({ limit: 1_000, offset: 0 }, 500)).toEqual({ limit: 500, offset: 0 });
    expect(capSinglePagePaginationLimit({ limit: 1_000, offset: 100_000 }, 100_000)).toEqual({ limit: 1_000, offset: 100_000 });
    expect(capSinglePagePaginationLimit({ limit: 200_000, offset: 0 }, undefined)).toEqual({ limit: 200_000, offset: 0 });
  });
});
