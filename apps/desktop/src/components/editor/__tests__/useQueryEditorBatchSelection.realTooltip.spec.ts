// @vitest-environment happy-dom

// #15929: a real @codemirror/autocomplete tooltip accepts a completion from the
// row's *mousedown* (CompletionTooltip's own listener calls applyCompletion).
// These tests mount the real extension with the app's `addToOptions` wiring so
// the event path under test is the one the desktop app runs, and assert on the
// document rather than on event flags.

import { autocompletion, startCompletion } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { EditorView, tooltips } from "@codemirror/view";
import { shallowRef } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useQueryEditorBatchSelection } from "../useQueryEditorBatchSelection";
import type { SqlCompletionItem } from "@/lib/sql/sqlCompletion";

type Options = Parameters<typeof useQueryEditorBatchSelection>[0];
const cleanups: Array<() => void> = [];

const { toast } = vi.hoisted(() => ({ toast: vi.fn() }));
vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast }) }));

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.restoreAllMocks();
});

const FROM = 7;
const DOC = "SELECT  FROM users";
const ITEMS: SqlCompletionItem[] = ["id", "name", "email"].map((label) => ({ label, apply: label, type: "column", batchSelectionMode: "select" }));

function mountRealCompletion() {
  const parent = document.createElement("div");
  document.body.append(parent);
  const tooltipParent = document.createElement("div");
  document.body.append(tooltipParent);

  const view = shallowRef<EditorView | null>(null);
  const runtime: Options["runtime"] = {
    completionComp: null as never,
    buildSqlCompletionExtension: vi.fn(() => []),
    codeMirrorCompletionStatus: vi.fn(() => "active"),
    codeMirrorStartCompletion: vi.fn(() => true),
    codeMirrorCurrentCompletions: vi.fn(() => []),
    codeMirrorSetSelectedCompletion: null,
    codeMirrorSelectedCompletion: vi.fn(() => null),
    codeMirrorSnippetCompletion: null,
  } as unknown as Options["runtime"];
  const accepted = vi.fn();
  const settingsStore = { editorSettings: { sqlFormatter: { keywordCase: "upper" }, batchColumnSelectionIncludeComments: true } } as Options["settingsStore"];
  // Same order as the app: the batch-selection composable exists first, then
  // its row renderers are handed to the real completion extension.
  const batchSelection = useQueryEditorBatchSelection({ view, runtime, settingsStore, markCompletionAccepted: accepted });
  const session = batchSelection.prepareBatchColumnSelectionSession(ITEMS, DOC, FROM, FROM);
  if (!session) throw new Error("batch selection session was not created");

  const currentView = new EditorView({
    parent,
    state: EditorState.create({
      doc: DOC,
      selection: { anchor: FROM },
      extensions: [
        tooltips({ parent: tooltipParent }),
        autocompletion({
          override: [
            async () => ({
              from: FROM,
              options: ITEMS.map((item, index) => ({
                label: item.label,
                type: "column" as const,
                dbxBatchColumnSelection: { sessionKey: session.key, candidateKey: session.candidates[index]!.key },
              })),
            }),
          ],
          defaultKeymap: false,
          selectOnOpen: true,
          activateOnTyping: false,
          addToOptions: [{ position: 10, render: batchSelection.renderBatchColumnSelectionCheckbox }],
        }),
      ],
    }),
  });
  view.value = currentView;
  batchSelection.attach(currentView, tooltipParent);

  cleanups.push(() => {
    batchSelection.dispose();
    currentView.destroy();
    parent.remove();
    tooltipParent.remove();
  });

  return { view: currentView, session, tooltipParent, accepted };
}

function mouse(target: Element, detail: number) {
  const event = new MouseEvent("mousedown", { button: 0, detail, bubbles: true, cancelable: true, clientX: 10, clientY: 10 });
  target.dispatchEvent(event);
  return event;
}

async function settle() {
  await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("real completion tooltip + batch selection row guard (#15929)", () => {
  it("toggles the checkbox on the first press without inserting the row", async () => {
    const harness = mountRealCompletion();
    startCompletion(harness.view);
    const { target } = await rowFor(harness.tooltipParent, "name");
    vi.spyOn(document, "elementFromPoint").mockReturnValue(target);

    const first = mouse(target, 1);

    expect(first.defaultPrevented).toBe(true);
    expect(harness.session.selectedKeys).toEqual(new Set(["name\u0000name"]));
    expect(harness.view.state.doc.toString()).toBe(DOC);
  });

  it("inserts the double-clicked field into the document", async () => {
    const harness = mountRealCompletion();
    startCompletion(harness.view);
    const { target } = await rowFor(harness.tooltipParent, "name");
    vi.spyOn(document, "elementFromPoint").mockReturnValue(target);

    // First press of the double-click: the guard toggles the checkbox and
    // swallows the mousedown, so nothing reaches CodeMirror yet.
    expect(mouse(target, 1).defaultPrevented).toBe(true);
    expect(harness.view.state.doc.toString()).toBe(DOC);

    // Second press: CodeMirror's own tooltip listener applies the completion
    // from the row's mousedown. It calls preventDefault itself after applying,
    // so the document — not the event flag — is the proof the row was inserted.
    mouse(target, 2);

    expect(harness.view.state.doc.toString()).toBe("SELECT name FROM users");
  });

  it("lets the trailing click of the double-click through as well", async () => {
    const harness = mountRealCompletion();
    startCompletion(harness.view);
    const { target } = await rowFor(harness.tooltipParent, "name");
    vi.spyOn(document, "elementFromPoint").mockReturnValue(target);

    mouse(target, 1);
    mouse(target, 2);
    // The browser follows the second mousedown with a click (detail 2).
    const trailing = new MouseEvent("click", { button: 0, detail: 2, bubbles: true, cancelable: true, clientX: 10, clientY: 10 });
    target.dispatchEvent(trailing);

    // Already inserted by the mousedown; the click must not toggle the row off.
    expect(harness.view.state.doc.toString()).toBe("SELECT name FROM users");
  });

  it("still only toggles when the second press lands on a different row", async () => {
    const harness = mountRealCompletion();
    startCompletion(harness.view);
    const { target: firstTarget } = await rowFor(harness.tooltipParent, "name");
    const { target: otherTarget } = await rowFor(harness.tooltipParent, "id");
    vi.spyOn(document, "elementFromPoint").mockReturnValue(firstTarget);

    expect(mouse(firstTarget, 1).defaultPrevented).toBe(true);
    vi.spyOn(document, "elementFromPoint").mockReturnValue(otherTarget);
    const other = mouse(otherTarget, 2);

    // A different row is a new single press as far as the checkbox is
    // concerned: it toggles that row and inserts nothing.
    expect(other.defaultPrevented).toBe(true);
    expect(harness.view.state.doc.toString()).toBe(DOC);
    expect(harness.session.selectedKeys).toEqual(new Set(["name\u0000name", "id\u0000id"]));
  });
});

/** Finds the live row whose label is `name` (CodeMirror reorders candidates). */
async function rowFor(tooltipParent: HTMLElement, labelText: string) {
  for (let i = 0; i < 60 && !tooltipParent.querySelector("li[role='option'] input.cm-batch-column-selection-checkbox"); i++) {
    await settle();
  }
  const row = [...tooltipParent.querySelectorAll<HTMLElement>("li[role='option']")].find((candidate) => candidate.querySelector(".cm-completionLabel")?.textContent === labelText);
  if (!row) throw new Error(`no completion row labelled ${labelText}`);
  return { row, target: row.querySelector<HTMLElement>(".cm-completionLabel")! };
}
