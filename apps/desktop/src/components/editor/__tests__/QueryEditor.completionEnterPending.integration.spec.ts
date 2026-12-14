// @vitest-environment happy-dom

import { createApp, h, reactive, type App } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import { completionStatus } from "@codemirror/autocomplete";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import QueryEditor from "../QueryEditor.vue";
import { useSettingsStore } from "@/stores/settingsStore";

// A controllable completion source: each query stays pending until the test
// resolves it, reproducing the window where the popup is visible with a
// highlighted option while the next result set is still in flight (#16218).
let resolveQuery: ((result: { from: number; options: Array<{ label: string }> }) => void) | null = null;
let sourceCalls = 0;

vi.mock("@codemirror/autocomplete", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@codemirror/autocomplete")>();
  return {
    ...actual,
    autocompletion: (config: Parameters<typeof actual.autocompletion>[0]) => {
      return actual.autocompletion({
        ...config,
        interactionDelay: 0,
        override: [
          (context: { pos: number }) => {
            sourceCalls += 1;
            return new Promise((resolve) => {
              // The promise stays pending until the test calls resolveQuery.
              resolveQuery = (result) => resolve({ ...result, from: context.pos });
            });
          },
        ],
      });
    },
  };
});

const cleanups: Array<() => void> = [];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
});

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.useRealTimers();
});

async function mountEditor() {
  const pinia = createPinia();
  setActivePinia(pinia);
  const state = reactive({ sql: "SELECT * FROM t" });
  const host = document.createElement("div");
  document.body.append(host);
  const app: App = createApp({
    render: () =>
      h(QueryEditor, {
        modelValue: state.sql,
        tabId: "completion-enter-pending",
        databaseType: "mysql",
        dialect: "mysql",
        autoFocus: false,
        "onUpdate:modelValue": (value: string) => {
          state.sql = value;
        },
      }),
  });
  app.use(pinia);
  app.use(createI18n({ legacy: false, locale: "en", messages: { en: {} }, missingWarn: false, fallbackWarn: false }));
  app.mount(host);
  cleanups.push(() => {
    app.unmount();
    host.remove();
  });
  await vi.waitFor(() => expect(host.querySelector(".cm-editor")).not.toBeNull(), { timeout: 5000 });
  return EditorView.findFromDOM(host.querySelector(".cm-editor") as HTMLElement)!;
}

// A keystroke plus the full auto-start latency: the CodeMirror typing activation
// delay (50 ms) and the editor's deferred trigger (50 ms) both gate the query.
async function typeChar(view: EditorView, ch: string) {
  const calls = sourceCalls;
  view.dispatch({ changes: { from: view.state.doc.length, insert: ch }, userEvent: "input.type" });
  await vi.advanceTimersByTimeAsync(130);
  expect(sourceCalls).toBeGreaterThan(calls);
  expect(completionStatus(view.state)).toBe("pending");
}

describe("QueryEditor Enter during a pending completion re-query (#16218)", () => {
  it("inserts a newline immediately by default and ignores results arriving later", async () => {
    const view = await mountEditor();
    await typeChar(view, "w");
    view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }));
    const afterEnter = view.state.doc.toString();
    expect(afterEnter).toContain("\n");
    resolveQuery?.({ from: view.state.doc.length, options: [{ label: "candidate" }] });
    await vi.advanceTimersByTimeAsync(500);
    expect(view.state.doc.toString()).toBe(afterEnter);
  });

  it("waits for the in-flight results in always-accept mode", async () => {
    const view = await mountEditor();
    useSettingsStore().editorSettings.completionEnterMode = "always";
    await typeChar(view, "w");
    resolveQuery?.({ from: view.state.doc.length, options: [{ label: "candidate" }] });
    await vi.advanceTimersByTimeAsync(40);
    expect(completionStatus(view.state)).toBe("active");

    // Another keystroke re-queries: the previous list stays visible but the
    // status is pending while the next result set is in flight.
    await typeChar(view, "h");
    expect(completionStatus(view.state)).toBe("pending");

    view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }));
    // The user releases Enter while the query is still pending; an accepted
    // completion must not turn into a newline while the popup is up.
    await vi.advanceTimersByTimeAsync(130);
    expect(view.state.doc.toString().includes("\n")).toBe(false);

    resolveQuery?.({ from: view.state.doc.length, options: [{ label: "candidate" }] });
    await vi.advanceTimersByTimeAsync(60);
    expect(view.state.doc.toString().includes("candidate")).toBe(true);
    expect(view.state.doc.toString().includes("\n")).toBe(false);
    expect(completionStatus(view.state)).toBeNull();
  });

  it("still inserts a newline on Enter when no completion is open", async () => {
    const view = await mountEditor();
    const before = view.state.doc.toString();
    view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }));
    await vi.advanceTimersByTimeAsync(50);
    expect(view.state.doc.toString()).not.toBe(before);
    expect(view.state.doc.toString()).toContain("\n");
  });
});
