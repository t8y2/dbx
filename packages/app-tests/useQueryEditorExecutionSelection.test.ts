import assert from "node:assert/strict";
import { EditorSelection, EditorState } from "@codemirror/state";
import { ref } from "vue";
import { test, vi } from "vitest";

vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

const { useQueryEditorExecution } = await import("../../apps/desktop/src/components/editor/useQueryEditorExecution.ts");

function editorView(doc: string, selection: EditorSelection) {
  const state = EditorState.create({ doc, selection });
  return {
    state,
    focus: () => undefined,
    coordsAtPos: () => undefined,
    dispatch: () => undefined,
  };
}

function setup(view: ReturnType<typeof editorView>, databaseType = "mysql", showExecutionTargetPicker = false) {
  const emitted: unknown[] = [];
  const options = {
    props: { modelValue: view.state.doc.toString(), databaseType, isExecuting: false } as any,
    view: ref(view as any),
    editorRef: ref(undefined),
    settingsStore: { editorSettings: { executeMode: "current", executeAllOnBlankLine: false, showExecutionTargetPicker } } as any,
    executionViewportOwnership: { cancelPendingRequest: vi.fn(), beginRequest: vi.fn() } as any,
    sqlStatementParameterOptions: () => undefined,
    statementCache: () => null,
    supportsMultiRangeExecution: () => true,
    setPreviewRange: () => undefined,
    emitExecutionRequest: (source) => emitted.push(source),
    onExecute: (source) => emitted.push(source),
  } satisfies Parameters<typeof useQueryEditorExecution>[0] & { statementCache: () => null };
  return { execution: useQueryEditorExecution(options), emitted };
}

test("a manual selection snapshot is marked manualSelection", () => {
  const doc = "-- SELECT * FROM commented_out_table\nSELECT * FROM orders;";
  const from = doc.indexOf("SELECT * FROM orders");
  const view = editorView(doc, EditorSelection.single(from, doc.length - 1));
  const { execution } = setup(view);

  const snapshot = execution.captureExecutionSnapshot();
  assert.ok(snapshot);
  assert.equal(snapshot.manualSelection, true);
  assert.equal(snapshot.selectionFrom, from);
  assert.equal(snapshot.selectedSql, "SELECT * FROM orders");
});

test("cursor target execution snapshot does not carry manualSelection", () => {
  const doc = "SELECT 1;\nSELECT 2;";
  const view = editorView(doc, EditorSelection.cursor(doc.indexOf("SELECT 2") + 3));
  const { execution, emitted } = setup(view);

  assert.equal(execution.requestExecute({ bypassPicker: true }), true);
  assert.equal(emitted.length, 1);
  const snapshot = emitted[0] as { selectedSql: string; manualSelection?: boolean };
  assert.equal(snapshot.selectedSql, "SELECT 2");
  assert.equal(snapshot.manualSelection, undefined);
});

test.each([";", ""])("executes the whole copied PostgreSQL rule or the next query with rule delimiter '%s'", (delimiter) => {
  const rule = `CREATE RULE log_order AS
    ON INSERT TO app.orders DO ( INSERT INTO app.audit (id, step)
  VALUES (new.id, '第一步);'::text);
 INSERT INTO app.audit (id, step)
  VALUES (new.id, '第二步'::text);
)`;
  const query = "SELECT * FROM app.audit";
  const state = "ALTER TABLE ONLY app.orders DISABLE RULE log_order";
  const script = `-- 表规则\n${rule}${delimiter}\n${query};\n${state};`;
  for (const [marker, expected] of [
    ["第一步", rule],
    ["第二步", rule],
    ["DISABLE", state],
    ["SELECT", query],
  ] as const) {
    const cursor = script.indexOf(marker);
    const { execution, emitted } = setup(editorView(script, EditorSelection.single(cursor)), "postgres", true);
    assert.equal(execution.requestExecute({ bypassPicker: true }), true);
    assert.equal(emitted.length, 1);
    const snapshot = emitted[0] as { selectedSql: string; selectionFrom: number; selectionTo: number };
    assert.equal(snapshot.selectedSql, expected);
    assert.equal(script.slice(snapshot.selectionFrom, snapshot.selectionTo), expected);
  }
});

test("SQL Server runs the DECLARE scope from the caret and preserves an explicit selection", () => {
  const sql = "DECLARE @x int=1; SELECT @x;";
  const from = sql.indexOf("SELECT");
  const cursor = setup(editorView(sql, EditorSelection.single(from + 2)), "sqlserver", true);
  assert.equal(cursor.execution.requestExecute(), true);
  assert.equal(cursor.emitted.length, 1);
  assert.equal((cursor.emitted[0] as { selectedSql: string }).selectedSql, sql);

  const manual = setup(editorView(sql, EditorSelection.single(from, sql.length - 1)), "sqlserver", true);
  assert.equal(manual.execution.requestExecute(), true);
  assert.equal((manual.emitted[0] as { selectedSql: string }).selectedSql, "SELECT @x");
});
