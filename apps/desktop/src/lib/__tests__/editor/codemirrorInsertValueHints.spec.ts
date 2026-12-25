import { strict as assert } from "node:assert";
import { EditorState } from "@codemirror/state";
import { test, vi } from "vitest";
import { buildInsertValueHintDecorations, insertValueHintsRefreshDispatchSpec, isInsertValueHintDecorationAt, visibleInsertValueHints } from "@/lib/editor/codemirrorInsertValueHints";
import { parseInsertValueHints } from "@/lib/sql/insertValueHints";

test("insertValueHintsRefreshDispatchSpec disables scrollIntoView", () => {
  assert.equal(insertValueHintsRefreshDispatchSpec.scrollIntoView, false);
});

test("isInsertValueHintDecorationAt detects widget anchors", () => {
  const sql = "INSERT INTO t (a, b) VALUES (1, 2)";
  const valueOne = sql.indexOf("1");
  const valueTwo = sql.indexOf("2");
  const decorations = buildInsertValueHintDecorations([
    { from: valueOne, column: "a" },
    { from: valueTwo, column: "b" },
  ]);
  assert.equal(isInsertValueHintDecorationAt(decorations, valueOne), true);
  assert.equal(isInsertValueHintDecorationAt(decorations, valueTwo), true);
  assert.equal(isInsertValueHintDecorationAt(decorations, sql.indexOf("INSERT")), false);
});

test("a projection that already aliases its target column renders no hint widget", () => {
  const sql = ["INSERT INTO t (operation_apply_id, pacu_status)", "SELECT", "    noprid.ruid   as operation_apply_id,", "    noprid.flag", "FROM noprid"].join("\n");
  const decorations = buildInsertValueHintDecorations(parseInsertValueHints(sql));
  assert.equal(isInsertValueHintDecorationAt(decorations, sql.indexOf("noprid.ruid")), false);
  assert.equal(isInsertValueHintDecorationAt(decorations, sql.indexOf("noprid.flag")), true);
});

test("a static partition spec before the target column list is not read as the column list", () => {
  const sql = ["INSERT INTO demo.sample_events", "PARTITION (dt = '${dt}')", "(", "  event_date,", "  item_id", ")", "SELECT s.event_date, s.item_id", "FROM demo.source_events s;"].join("\n");
  const hints = parseInsertValueHints(sql);
  assert.deepEqual(
    hints.map(({ column }) => column),
    ["event_date", "item_id"],
  );
  assert.equal(hints[0]?.from, sql.indexOf("s.event_date"));
});

test("fragmented long lines share a bounded scan and keep every visible value anchored", () => {
  const row = "INSERT INTO t (a,b) VALUES ('" + "x".repeat(990) + "',42);\n";
  const doc = row.repeat(45);
  const visibleRanges = Array.from({ length: 45 }, (_, i) => ({ from: i * row.length + row.indexOf("42"), to: (i + 1) * row.length }));
  const state = EditorState.create({ doc, selection: { anchor: doc.length } });
  const reads = vi.spyOn(state.doc, "sliceString");
  try {
    const hints = visibleInsertValueHints({ state, visibleRanges }, {});
    assert.deepEqual(
      hints,
      visibleRanges.map(({ from }) => ({ from, column: "b" })),
    );
    assert.ok(reads.mock.calls.reduce((total, [from, to]) => total + to! - from!, 0) <= 3 * doc.length);
  } finally {
    reads.mockRestore();
  }
});

test("a folded INSERT does not trigger a column lookup between visible ranges", () => {
  const doc = "INSERT INTO t(a) VALUES (1);\nINSERT INTO hidden VALUES (2);\nINSERT INTO t(b) VALUES (3);";
  const state = EditorState.create({ doc });
  const requestTableColumns = vi.fn();
  const visibleRanges = [
    { from: 0, to: doc.indexOf("\n") },
    { from: doc.lastIndexOf("INSERT"), to: doc.length },
  ];
  assert.deepEqual(
    visibleInsertValueHints({ state, visibleRanges }, { requestTableColumns }).map((hint) => hint.column),
    ["a", "b"],
  );
  assert.equal(requestTableColumns.mock.calls.length, 0);
});

test("an offscreen cursor still loads its own table without reading a multi-megabyte line", () => {
  const doc = "INSERT INTO a(x) VALUES (1);\n-- " + "x".repeat(2_000_000) + "\n;\nINSERT INTO b VALUES (2);";
  const state = EditorState.create({ doc, selection: { anchor: doc.lastIndexOf("2") } });
  const requestTableColumns = vi.fn();
  const reads = vi.spyOn(state.doc, "sliceString");
  try {
    const hints = visibleInsertValueHints({ state, visibleRanges: [{ from: 0, to: 30 }] }, { requestTableColumns });
    assert.deepEqual(hints, [{ from: doc.indexOf("1"), column: "x" }]);
    assert.deepEqual(
      requestTableColumns.mock.calls.map(([table]) => table),
      ["b"],
    );
    assert.ok(reads.mock.calls.every(([from, to]) => to! - from! <= 128 * 1024));
  } finally {
    reads.mockRestore();
  }
});

test("a visible value inside a dollar-quoted function keeps its own context", () => {
  const doc = "SELECT 1;\nDO $$ BEGIN\nINSERT INTO t(x) VALUES (2);\nEND $$;\nSELECT 3;";
  const state = EditorState.create({ doc });
  const visibleRanges = [1, 2, 3].map((value) => ({ from: doc.indexOf(String(value)), to: doc.indexOf(String(value)) + 1 }));
  assert.deepEqual(visibleInsertValueHints({ state, visibleRanges }, { getDialectId: () => "postgres" }), [{ from: doc.indexOf("2"), column: "x" }]);
});
