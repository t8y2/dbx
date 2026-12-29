// pnpm exec vitest bench --run scripts/bench/gridResultCache.bench.ts
import { bench, describe } from "vitest";
import { buildOrderedGridRows } from "@/lib/dataGrid/gridNewRowPlacement";
import { sortDataGridRowIndexes } from "@/lib/dataGrid/dataGridSort";
import { buildTabResultSnapshot, decodeTabResultSnapshot, encodeTabResultSnapshot } from "@/lib/tabs/tabResultCache";
import type { QueryResult, QueryTab } from "@/types/database";

const rows = Array.from({ length: 100_000 }, (_, i) => [String((i * 13597) % 100003) + ".1234", "2024-03-" + String(1 + (i % 28)).padStart(2, "0") + " 15:42:23.319+08", i]);
const ids = rows.map((_, i) => i);
const result: QueryResult = {
  columns: Array.from({ length: 20 }, (_, i) => String(i)),
  rows: rows.slice(0, 25_000).map((row, i) => Array.from({ length: 20 }, (_, j) => (j % 3 === 1 ? i : row[j % 3]!))),
  execution_time_ms: 1,
  affected_rows: 0,
};
// The selected result is projected on both the tab and the current run.
const tab = { result, results: [result], resultRuns: [{ id: "1", result, results: [result] }] } as QueryTab;
const snapshot = buildTabResultSnapshot(tab)!;
const encoded = encodeTabResultSnapshot(snapshot, { shareResults: true });
const options = { iterations: 5, warmupIterations: 1, time: 1, warmupTime: 1 };
describe("100k grid rows", () => {
  bench(
    "unanchored order",
    () => {
      buildOrderedGridRows(ids, [], 0);
    },
    options,
  );
  bench(
    "decimal sort",
    () => {
      sortDataGridRowIndexes(rows, 0, "desc", "DECIMAL");
    },
    options,
  );
  bench(
    "timestamp sort",
    () => {
      sortDataGridRowIndexes(rows, 1, "asc", "timestamp");
    },
    options,
  );
});
describe("25k x 20 projected result", () => {
  bench(
    "snapshot",
    () => {
      buildTabResultSnapshot(tab);
    },
    options,
  );
  bench(
    "encode archive",
    () => {
      encodeTabResultSnapshot(snapshot);
    },
    options,
  );
  bench(
    "encode private cache",
    () => {
      encodeTabResultSnapshot(snapshot, { shareResults: true });
    },
    options,
  );
  bench(
    "decode private cache",
    () => {
      decodeTabResultSnapshot(encoded);
    },
    options,
  );
});
