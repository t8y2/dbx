import { expect, it } from "vitest";
import { appendQueryResultSegment, withColumnsOfBothPages } from "@/stores/queryStore";
import type { QueryResult } from "@/types/database";

const page = (columns: string[], rows: QueryResult["rows"]): QueryResult => ({ columns, rows, affected_rows: 0, execution_time_ms: 1 });

it("keeps every column when a later page of a schemaless table has others", () => {
  const pages = withColumnsOfBothPages(page(["id", "note"], [["1", "a"]]), page(["id", "price"], [["2", 5]]));
  const appended = appendQueryResultSegment(...pages, 10);
  expect(appended.columns).toEqual(["id", "note", "price"]);
  expect(appended.rows).toEqual([
    ["1", "a", null],
    ["2", null, 5],
  ]);
});

it("leaves pages with the same columns as they are", () => {
  const [first, second] = [page(["id"], [["1"]]), page(["id"], [["2"]])];
  expect(withColumnsOfBothPages(first, second)).toEqual([first, second]);
});
