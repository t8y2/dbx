// @vitest-environment happy-dom
import { EditorView } from "@codemirror/view";
import { createApp, h, nextTick, ref, type App } from "vue";
import { createI18n } from "vue-i18n";
import { afterEach, describe, expect, it, vi } from "vitest";
import en from "@/i18n/locales/en";
import type { ClipboardCompareApplyOutcome, ClipboardCompareSnapshot } from "@/lib/editor/clipboardCompare";
import ClipboardCompareDialog from "../ClipboardCompareDialog.vue";

const { copyToClipboard, toast } = vi.hoisted(() => ({
  copyToClipboard: vi.fn(async (_text: string) => {}),
  toast: vi.fn(),
}));

vi.mock("@/lib/common/clipboard", () => ({ copyToClipboard, readTextFromClipboard: vi.fn(async () => "") }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast }) }));
vi.mock("@/lib/editor/editorThemes", () => ({ loadEditorTheme: vi.fn(async () => []), editorFontTheme: vi.fn(() => []) }));
vi.mock("@/stores/settingsStore", () => ({
  useSettingsStore: () => ({
    editorSettings: {
      theme: "one-dark",
      fontSize: 13,
      fontFamily: "monospace",
      customThemes: [],
      activeCustomThemeId: null,
      customThemeColors: undefined,
    },
  }),
}));

const mounted: { app: App; root: HTMLElement }[] = [];

afterEach(() => {
  for (const { app, root } of mounted.splice(0)) {
    app.unmount();
    root.remove();
  }
  copyToClipboard.mockClear();
  toast.mockClear();
});

function snapshotOf(editorText: string, clipboardText: string, extra: Partial<ClipboardCompareSnapshot> = {}): ClipboardCompareSnapshot {
  return { editorText, clipboardText, selectionOnly: false, selection: null, documentText: editorText, ...extra };
}

interface MountOptions {
  snapshot: ClipboardCompareSnapshot;
  apply?: (text: string) => ClipboardCompareApplyOutcome;
  readOnly?: boolean;
  onRefresh?: () => void;
}

function mountDialog(options: MountOptions) {
  const open = ref(true);
  const snapshot = ref(options.snapshot);
  const apply = vi.fn(options.apply ?? (() => "applied" as ClipboardCompareApplyOutcome));
  const refresh = vi.fn(() => options.onRefresh?.());
  const app = createApp({
    setup() {
      return () =>
        h(ClipboardCompareDialog, {
          open: open.value,
          "onUpdate:open": (value: boolean) => {
            open.value = value;
          },
          snapshot: snapshot.value,
          readOnly: options.readOnly,
          dialect: "mysql",
          databaseType: "mysql",
          apply,
          onRefresh: refresh,
        } as never);
    },
  });
  app.use(createI18n({ legacy: false, locale: "en", messages: { en } }));
  const root = document.createElement("div");
  document.body.append(root);
  app.mount(root);
  mounted.push({ app, root });
  return { open, snapshot, apply, refresh };
}

function dialogContent(): HTMLElement | null {
  return document.querySelector<HTMLElement>("[data-slot='dialog-content']");
}

function button(selector: string): HTMLButtonElement | null {
  return document.querySelector<HTMLButtonElement>(selector);
}

async function waitForEditors(): Promise<void> {
  await vi.waitFor(
    () => {
      const reset = button("[data-clipboard-compare-reset]");
      expect(reset).toBeTruthy();
      expect(reset!.disabled).toBe(false);
      expect(document.querySelectorAll(".cm-mergeViewEditor")).toHaveLength(2);
    },
    { timeout: 5000 },
  );
}

function editorView(side: "a" | "b"): EditorView {
  const dom = document.querySelector<HTMLElement>(`.cm-merge-${side}`);
  expect(dom).toBeTruthy();
  const view = EditorView.findFromDOM(dom!);
  expect(view).toBeTruthy();
  return view!;
}

describe("ClipboardCompareDialog", () => {
  it("opens two editable, SQL-highlighted panes and applies the edited left copy", async () => {
    const handle = mountDialog({ snapshot: snapshotOf("SELECT a\nFROM t", "SELECT b\nFROM t") });
    await waitForEditors();

    const a = editorView("a");
    const b = editorView("b");
    expect(a.state.doc.toString()).toBe("SELECT a\nFROM t");
    expect(b.state.doc.toString()).toBe("SELECT b\nFROM t");

    const contents = Array.from(document.querySelectorAll<HTMLElement>(".cm-mergeView .cm-content"));
    expect(contents).toHaveLength(2);
    expect(contents.map((el) => el.getAttribute("contenteditable"))).toEqual(["true", "true"]);
    // Token spans prove the SQL language/highlighting extension is active in both panes.
    expect(a.dom.querySelectorAll(".cm-line span").length).toBeGreaterThan(0);
    expect(b.dom.querySelectorAll(".cm-line span").length).toBeGreaterThan(0);

    const applyButton = button("[data-clipboard-compare-apply]")!;
    expect(applyButton.disabled).toBe(false);
    a.dispatch({ changes: { from: 7, to: 8, insert: "b" } });
    applyButton.click();
    await nextTick();

    expect(handle.apply).toHaveBeenCalledWith("SELECT b\nFROM t");
    expect(handle.open.value).toBe(false);
  });

  it("keeps the SQL document untouched while editing and restores both panes on reset", async () => {
    const original = snapshotOf("SELECT a", "SELECT b");
    mountDialog({ snapshot: original });
    await waitForEditors();

    editorView("a").dispatch({ changes: { from: 0, to: 0, insert: "-- edited\n" } });
    editorView("b").dispatch({ changes: { from: 0, to: 0, insert: "-- clipboard edit\n" } });
    expect(editorView("a").state.doc.toString()).toBe("-- edited\nSELECT a");
    // The snapshot handed in by the editor is a copy: editing the pane never mutates it.
    expect(original.editorText).toBe("SELECT a");
    expect(original.clipboardText).toBe("SELECT b");

    button("[data-clipboard-compare-reset]")!.click();
    await nextTick();
    expect(editorView("a").state.doc.toString()).toBe("SELECT a");
    expect(editorView("b").state.doc.toString()).toBe("SELECT b");
  });

  it("blocks apply when the editor is stale and refreshes the snapshot on request", async () => {
    const fresh = snapshotOf("SELECT fresh", "SELECT b");
    let handle!: ReturnType<typeof mountDialog>;
    handle = mountDialog({
      snapshot: snapshotOf("SELECT old", "SELECT b"),
      apply: () => "stale",
      onRefresh: () => {
        handle.snapshot.value = fresh;
      },
    });
    await waitForEditors();

    button("[data-clipboard-compare-apply]")!.click();
    await nextTick();
    expect(handle.open.value).toBe(true);
    const alert = document.querySelector("[role='alert']");
    expect(alert?.textContent).toContain(en.editor.clipboardCompare.stale);

    button("[data-clipboard-compare-refresh]")!.click();
    expect(handle.refresh).toHaveBeenCalledTimes(1);
    await nextTick();
    expect(document.querySelector("[role='alert']")).toBeNull();
    await vi.waitFor(() => expect(editorView("a").state.doc.toString()).toBe("SELECT fresh"));
    expect(editorView("b").state.doc.toString()).toBe("SELECT b");
    expect(handle.open.value).toBe(true);
  });

  it("disables apply while the query editor is read-only", async () => {
    mountDialog({ snapshot: snapshotOf("SELECT a", "SELECT b"), readOnly: true });
    await waitForEditors();

    const applyButton = button("[data-clipboard-compare-apply]")!;
    expect(applyButton.disabled).toBe(true);
    expect(applyButton.getAttribute("title")).toBe(en.editor.clipboardCompare.readOnlyHint);
    // The panes stay editable so the read-only user can still adjust the comparison copies.
    expect(editorView("a").state.doc.toString()).toBe("SELECT a");
  });

  it("switches to a whitespace-insensitive diff without touching either pane's text", async () => {
    mountDialog({ snapshot: snapshotOf("  SELECT a\n  FROM t", "SELECT a\nFROM t") });
    await waitForEditors();

    expect(document.querySelectorAll(".cm-cc-change-whitespace").length).toBeGreaterThan(0);
    expect(document.querySelectorAll(".cm-changedLine").length).toBeGreaterThan(0);

    const toggle = document.querySelector<HTMLElement>("[data-clipboard-compare-ignore-whitespace]")!;
    expect(toggle).toBeTruthy();
    toggle.click();

    await vi.waitFor(() => {
      expect(document.querySelectorAll(".cm-cc-change-whitespace")).toHaveLength(0);
      expect(document.querySelectorAll(".cm-cc-change-text")).toHaveLength(0);
      expect(document.querySelectorAll(".cm-cc-whitespace-line")).toHaveLength(0);
      expect(document.querySelectorAll(".cm-cc-ignored-line").length).toBeGreaterThan(0);
    });
    expect(editorView("a").state.doc.toString()).toBe("  SELECT a\n  FROM t");
    expect(editorView("b").state.doc.toString()).toBe("SELECT a\nFROM t");

    toggle.click();
    await vi.waitFor(() => {
      expect(document.querySelectorAll(".cm-cc-change-whitespace").length).toBeGreaterThan(0);
      expect(document.querySelectorAll(".cm-cc-ignored-line")).toHaveLength(0);
    });
    expect(editorView("a").state.doc.toString()).toBe("  SELECT a\n  FROM t");
  });

  it("drags the dialog by its title bar and resizes the panes with the divider", async () => {
    mountDialog({ snapshot: snapshotOf("SELECT a", "SELECT b") });
    await waitForEditors();

    const dialog = dialogContent()!;
    const header = dialog.querySelector<HTMLElement>("[data-slot='dialog-header']")!;
    expect(header.querySelector("svg")).toBeTruthy();
    header.dispatchEvent(new MouseEvent("pointerdown", { clientX: 100, clientY: 100, button: 0, bubbles: true }));
    header.dispatchEvent(new MouseEvent("pointermove", { clientX: 160, clientY: 140, bubbles: true }));
    await nextTick();
    expect(dialog.style.transform).toContain("translate(");
    header.dispatchEvent(new MouseEvent("pointerup", { bubbles: true }));

    const splitter = document.querySelector<HTMLElement>("[data-clipboard-compare-splitter]")!;
    expect(splitter).toBeTruthy();
    const wrapA = dialog.querySelectorAll<HTMLElement>(".cm-mergeViewEditor")[0];
    const wrapB = dialog.querySelectorAll<HTMLElement>(".cm-mergeViewEditor")[1];
    expect(wrapA.style.flexGrow).toBe("0.5");
    expect(wrapB.style.flexGrow).toBe("0.5");

    splitter.dispatchEvent(new MouseEvent("pointerdown", { clientX: 300, button: 0, bubbles: true }));
    splitter.dispatchEvent(new MouseEvent("pointermove", { clientX: 500, bubbles: true }));
    splitter.dispatchEvent(new MouseEvent("pointerup", { bubbles: true }));
    await nextTick();

    expect(wrapA.style.flexGrow).toBe("0.8");
    expect(wrapB.style.flexGrow).toBe("0.2");
    expect(splitter.style.left).toBe("80%");
  });

  it("copies the current text of each pane", async () => {
    mountDialog({ snapshot: snapshotOf("SELECT a", "SELECT b") });
    await waitForEditors();

    editorView("a").dispatch({ changes: { from: 0, to: 0, insert: "-- edited\n" } });
    button(`button[title="${en.editor.clipboardCompare.copyEditor}"]`)!.click();
    await vi.waitFor(() => expect(copyToClipboard).toHaveBeenCalledWith("-- edited\nSELECT a"));
    expect(toast).toHaveBeenCalledWith(en.editor.clipboardCompare.copied, 2000);

    button(`button[title="${en.editor.clipboardCompare.copyClipboard}"]`)!.click();
    await vi.waitFor(() => expect(copyToClipboard).toHaveBeenCalledWith("SELECT b"));
  });

  it("labels the left pane as the selection when only selected text is compared", async () => {
    mountDialog({ snapshot: snapshotOf("SELECT a", "SELECT b", { selectionOnly: true, selection: { from: 0, to: 8 } }) });
    await waitForEditors();

    expect(dialogContent()?.textContent).toContain(en.editor.clipboardCompare.selection);
    expect(button(`button[title="${en.editor.clipboardCompare.copySelection}"]`)).toBeTruthy();
  });
});
