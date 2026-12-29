// @vitest-environment happy-dom
import { expect, it, onTestFinished, vi } from "vitest";
import { createApp } from "vue";
import { createPinia } from "pinia";
import { createI18n } from "vue-i18n";
import SqlFileExecutionDialog from "../SqlFileExecutionDialog.vue";

vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => true }));
vi.mock("@/lib/backend/api", () => ({
  previewSqlFile: async (filePath: string) => ({ filePath, fileName: "query.sql", preview: "SELECT 1" }),
}));

type DialogState = {
  previews: { filePath: string }[];
  loadingPreview: boolean;
  running: boolean;
  txnSessionId: string | null;
};

function openDialog(prefillFilePaths?: string[]) {
  const app = createApp({ ...SqlFileExecutionDialog, render: () => null }, { open: true, prefillFilePaths });
  app.use(createPinia());
  app.use(createI18n({ legacy: false, locale: "en", missingWarn: false, fallbackWarn: false }));
  const instance = app.mount(document.createElement("div"));
  const state = (instance.$ as unknown as { setupState: DialogState }).setupState;
  onTestFinished(() => {
    state.running = false;
    state.txnSessionId = null;
    app.unmount();
    vi.restoreAllMocks();
  });
  return state;
}

it("previews every prefilled SQL file in order", async () => {
  const paths = ["/reports/first.sql", "/reports/second.sql"];
  const state = openDialog(paths);
  await vi.waitFor(() => expect(state.previews.map((preview) => preview.filePath)).toEqual(paths));
});

it.each([
  { inside: true, running: false, txnSessionId: null, shouldPreview: true },
  { inside: false, running: false, txnSessionId: null, shouldPreview: false },
  { inside: true, running: true, txnSessionId: null, shouldPreview: false },
  { inside: true, running: false, txnSessionId: "pending-transaction", shouldPreview: false },
])("claims native SQL drops before background handlers (inside=$inside, running=$running, transaction=$txnSessionId)", async ({ inside, running, txnSessionId, shouldPreview }) => {
  const backgroundHandler = vi.fn();
  const dialog = document.createElement("div");
  dialog.setAttribute("data-slot", "dialog-content");
  dialog.setAttribute("data-sql-file-execution-dialog", "");
  vi.spyOn(document, "elementFromPoint").mockReturnValue(inside ? dialog : document.body);
  document.addEventListener("dbx:tauri-file-drop", backgroundHandler);
  try {
    const state = openDialog();
    state.running = running;
    state.txnSessionId = txnSessionId;
    const paths = ["/reports/drop.sql", "/reports/next.sql"];
    const event = new CustomEvent("dbx:tauri-file-drop", { detail: { type: "drop", paths, position: { x: 10, y: 10 } }, cancelable: true });

    expect(document.dispatchEvent(event)).toBe(false);
    expect(backgroundHandler).not.toHaveBeenCalled();
    if (shouldPreview) {
      await vi.waitFor(() => expect(state.previews.map((preview) => preview.filePath)).toEqual(paths));
    } else {
      expect(state.loadingPreview).toBe(false);
      expect(state.previews).toEqual([]);
    }
  } finally {
    document.removeEventListener("dbx:tauri-file-drop", backgroundHandler);
  }
});
