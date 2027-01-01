// @vitest-environment happy-dom
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { nextSnippetField, snippetCompletion } from "@codemirror/autocomplete";
import { history, undo } from "@codemirror/commands";
import { afterEach, expect, it } from "vitest";
import { sqlSnippetDatabaseTypeForConnection } from "@/lib/database/jdbcDialect";
import { procedureTemplateActions } from "../queryEditorProcedureTemplates";
import type { QueryEditorProps } from "../queryEditorTypes";

const source = "BEGIN\n  \nEND;";
const views: EditorView[] = [];
function open(databaseType: QueryEditorProps["databaseType"] = "oracle") {
  const state = EditorState.create({ doc: source, selection: { anchor: 8 }, extensions: history() });
  const view = new EditorView({ state });
  views.push(view);
  const props: QueryEditorProps = { databaseType, modelValue: source, tabId: "source", connectionId: "local", database: "shop", schema: "sales" };
  const menu = (dialect = () => props.databaseType, keywordCase: "upper" | "lower" | "preserve" = "preserve") => procedureTemplateActions(view, 8, props, () => view, snippetCompletion, dialect, keywordCase);
  return { view, props, menu };
}

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
});

it.each([
  ["oracle", "IF", "TRUE", "NULL;", "END IF;"],
  ["postgres", "WHILE", "FALSE", "NULL;", "END LOOP;"],
  ["postgres", "FOR", "i", "1", "END LOOP;"],
] as const)("inserts an indented %s %s template with editable fields and single undo", (database, name, first, second, end) => {
  const { menu, view } = open(database);
  menu()
    .find((item) => item.label.startsWith(name))!
    .action();
  expect(view.state.doc.toString()).toContain("BEGIN\n  " + name);
  expect(view.state.doc.toString()).toContain("\n    NULL;");
  expect(view.state.doc.toString()).toContain("\n  " + end + "\nEND;");
  const selection = () => view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to);
  expect(selection()).toBe(first);
  expect(nextSnippetField(view)).toBe(true);
  expect(selection()).toBe(second);
  expect(undo(view)).toBe(true);
  expect(view.state.doc.toString()).toBe(source);
});

it("leaves existing selections, read-only editors and other dialects alone", () => {
  expect(open("mysql").menu()).toEqual([]);
  const { menu, view, props } = open();
  props.readOnly = true;
  expect(menu()).toEqual([]);
  props.readOnly = false;
  view.dispatch({ selection: { anchor: 0, head: 5 } });
  expect(menu()).toEqual([]);
});

it.each(["tabId", "connectionId", "database", "schema", "readOnly", "document", "caret"] as const)("does not use a stale menu after a change of %s", (change) => {
  const { menu, view, props } = open();
  const item = menu()[0]!;
  if (change === "document") view.dispatch({ changes: { from: 0, insert: "-- edited\n" } });
  else if (change === "caret") view.dispatch({ selection: { anchor: 0 } });
  else if (change === "readOnly") props.readOnly = true;
  else props[change] = "other";
  const expected = view.state.doc;
  item.action();
  expect(view.state.doc).toBe(expected);
});

it.each([
  { db_type: "kingbase", database_info: { compatibilityMode: "oracle" } },
  { db_type: "kingbase", database_info: { compatibilityMode: "pg" } },
  { db_type: "jdbc", connection_string: "jdbc:oracle:thin:@//example.invalid:1521/XE" },
  { db_type: "jdbc", connection_string: "jdbc:postgresql://example.invalid/demo" },
] as const)("follows the snippet dialect and lower case in $db_type source editors", (connection) => {
  const { menu, view } = open(connection.db_type);
  const items = menu(() => sqlSnippetDatabaseTypeForConnection(connection), "lower");
  expect(items).toHaveLength(3);
  items[0]!.action();
  expect(view.state.doc.toString()).toBe("BEGIN\n  if true then\n    null;\n  else\n    null;\n  end if;\nEND;");
  expect(nextSnippetField(view)).toBe(true);
  expect(view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to)).toBe("null;");
});

it("does not use an old menu after the connection compatibility mode changes", () => {
  const { menu, view } = open("kingbase");
  const connection = { db_type: "kingbase" as const, database_info: { compatibilityMode: "pg" } };
  const dialect = () => sqlSnippetDatabaseTypeForConnection(connection);
  const item = menu(dialect)[0]!;
  connection.database_info.compatibilityMode = "mysql";
  expect(menu(dialect)).toEqual([]);
  item.action();
  expect(view.state.doc.toString()).toBe(source);
});
