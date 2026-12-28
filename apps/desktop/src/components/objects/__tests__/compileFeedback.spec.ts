// @vitest-environment happy-dom
import { createApp, h, nextTick, ref } from "vue";
import { EditorView, lineNumbers } from "@codemirror/view";
import { expect, it, vi } from "vitest";
import i18n from "@/i18n";
import ObjectSourceCompileErrors from "@/components/objects/ObjectSourceCompileErrors.vue";
import { compilerErrorGutter, setCompilerErrorLines } from "@/lib/editor/codemirrorCompilerErrors";
import { currentCompilerReport, hasQueryOutput } from "@/lib/query/queryOutput";
import { locateCompilerMessages, visibleQueryMessages } from "@/lib/query/routineCompilation";

it("shows compiler details in Messages even without a query result, keeping unrelated server messages", () => {
  const messages = [{ attribute: "ERROR", line: 491, position: 4, text: "OBE-00942" }];
  const object = { name: "P", objectType: "PROCEDURE" as const };
  const tab = { objectSource: object, objectSourceCompileErrors: { ...object, messages, editorRevision: 0 } };
  const warning = { severity: "INFO", message: "The execution is complete, but with warnings" };
  const other = { severity: "INFO", message: "dbms_output" };
  expect(hasQueryOutput(tab)).toBe(true);
  expect(visibleQueryMessages([warning, other], currentCompilerReport(tab))).toEqual([other]);
  expect(visibleQueryMessages([warning], undefined)).toEqual([warning]);
  expect(hasQueryOutput({ ...tab, objectSourceEditorRevision: 1 })).toBe(false);
  expect(hasQueryOutput({ ...tab, objectSource: { ...object, name: "Q" } })).toBe(false);
});

it("reopens a collapsed list and navigates to a clicked error, without jumping on invalid coordinates", async () => {
  const rows = ref([
    { attribute: "ERROR", line: 491, position: 4, text: "OBE-00942" },
    { attribute: "ERROR", line: 492, position: 7, text: "PLS-00201" },
    { attribute: "ERROR", line: 999, position: 1, text: "outside", unlocated: true },
  ]);
  const navigate = vi.fn();
  const host = document.createElement("div");
  const app = createApp({ render: () => h(ObjectSourceCompileErrors, { objectName: "P", messages: rows.value, onNavigate: navigate }) });
  app.use(i18n).mount(host);
  try {
    const buttons = host.querySelectorAll<HTMLButtonElement>("li button");
    buttons[1].click();
    buttons[2].click();
    expect(navigate).toHaveBeenCalledExactlyOnceWith({ line: 492, column: 7, text: "PLS-00201" });
    const toggle = host.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    toggle.click();
    await nextTick();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    rows.value = rows.value.slice(0, 1);
    await nextTick();
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
  } finally {
    app.unmount();
  }
});

it("maps a compiler byte column after a non-ASCII prefix and clears actual gutter marks on editing", () => {
  const doc = "CREATE OR REPLACE\nPROCEDURE P AS\nBEGIN\n  /*中*/ problem;\nEND;";
  const messages = locateCompilerMessages(doc, [{ attribute: "ERROR", line: 3, position: 11, text: "problem" }]);
  expect(messages[0]).toMatchObject({ line: 4, position: 9 });
  const view = new EditorView({ doc, extensions: [lineNumbers(), compilerErrorGutter] });
  try {
    view.dispatch({ effects: setCompilerErrorLines.of([4, 4, 0, 999]) });
    expect(view.dom.querySelector(".cm-lineNumbers .cm-compilerError")?.textContent).toBe("4");
    view.dispatch({ changes: { from: 0, insert: " " } });
    expect(view.dom.querySelector(".cm-compilerError")).toBeNull();
  } finally {
    view.destroy();
  }
});
