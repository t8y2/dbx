import { effectScope, shallowRef } from "vue";
import { afterEach, expect, it, vi } from "vitest";
import { isLoadingStructurePreview, showStructurePreviewDialog, structurePreviewError, structurePreviewSql } from "@/components/sidebar/sidebarTreeDialogState";
import { useSidebarTreeExportRuntime } from "@/composables/useSidebarTreeExportRuntime";
import type { TreeNode } from "@/types/database";

const { mongoCollectionStructure, promptExportSavePath, writeTextFile } = vi.hoisted(() => ({ mongoCollectionStructure: vi.fn(), promptExportSavePath: vi.fn(), writeTextFile: vi.fn() }));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => true }));
vi.mock("@/lib/export/exportPath", () => ({ promptExportSavePath }));
vi.mock("@tauri-apps/plugin-fs", () => ({ writeTextFile }));
vi.mock("@/lib/backend/api", () => ({ mongoCollectionStructure }));
vi.mock("@/composables/useExportTracker", () => ({ useExportTracker: () => ({}) }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/i18n", () => ({ default: { install() {} } }));
vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));

const node: TreeNode = { id: "c", type: "mongo-collection", connectionId: "c", database: "db", label: "demo" };
const reply = { name: "demo", options: '{"viewOn":"source","pipeline":[]}', indexes: [] };
let scope = effectScope();
function preview() {
  scope = effectScope();
  const connectionStore = { ensureConnected: vi.fn(), getConfig: () => ({ db_type: "mongodb", read_only: true }) };
  return scope.run(() => useSidebarTreeExportRuntime({ activeNode: shallowRef(node), acceptedSelectionIds: () => null, connectionStore: connectionStore as never, settingsStore: { editorSettings: {} } as never }))!;
}
afterEach(() => {
  showStructurePreviewDialog.value = false;
  scope.stop();
  vi.resetAllMocks();
});
it("uses only the read-only metadata route and saves the view script with a JavaScript filter", async () => {
  mongoCollectionStructure.mockResolvedValue(reply);
  promptExportSavePath.mockResolvedValue("demo.js");
  const runtime = preview();
  await runtime.exportMongoStructure(node);
  expect(mongoCollectionStructure).toHaveBeenCalledWith("c", "db", "demo");
  expect(structurePreviewSql.value).toContain("viewOn");
  expect(structurePreviewSql.value).not.toContain("createIndex");
  await runtime.saveStructurePreview();
  expect(promptExportSavePath).toHaveBeenCalledWith(expect.objectContaining({ defaultFileName: "demo.js", filters: [{ name: "JavaScript", extensions: ["js"] }] }));
  expect(writeTextFile).toHaveBeenCalledWith("demo.js", structurePreviewSql.value);
});
it("discards delayed metadata after the preview closes", async () => {
  const wait = Promise.withResolvers<typeof reply>();
  mongoCollectionStructure.mockReturnValue(wait.promise);
  const pending = preview().exportMongoStructure(node);
  await vi.waitFor(() => expect(mongoCollectionStructure).toHaveBeenCalledOnce());
  showStructurePreviewDialog.value = false;
  wait.resolve(reply);
  await pending;
  expect(structurePreviewSql.value).toBe("");
  expect(isLoadingStructurePreview.value).toBe(false);
});
it("shows a backend error instead of an incomplete script", async () => {
  mongoCollectionStructure.mockRejectedValue(new Error("permission denied"));
  await preview().exportMongoStructure(node);
  expect(structurePreviewError.value).toContain("permission denied");
  expect(structurePreviewSql.value).toBe("");
});
