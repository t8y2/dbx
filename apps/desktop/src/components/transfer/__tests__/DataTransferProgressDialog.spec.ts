// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { createApp, h, nextTick } from "vue";
import { expect, it } from "vitest";
import i18n from "@/i18n";
import { useExportTracker } from "@/composables/useExportTracker";
import DataTransferProgressDialog from "../DataTransferProgressDialog.vue";

it("keeps per-table errors available after the terminal transfer summary", async () => {
  const pinia = createPinia();
  setActivePinia(pinia);
  const tracker = useExportTracker();
  const task = tracker.addDataTransferTask("failure-details", "Demo", 470);
  const progress = { transferId: task.exportId, totalTables: 470, rowsTransferred: 0, totalRows: null, status: "error" as const };
  tracker.updateDataTransferTask(task.exportId, { ...progress, tableIndex: 0, table: "orders", error: "missing order_id", terminal: false });
  tracker.updateDataTransferTask(task.exportId, { ...progress, tableIndex: 1, table: "items", error: "duplicate item_id", terminal: false });
  tracker.updateDataTransferTask(task.exportId, { ...progress, tableIndex: 470, table: "", error: "2 table(s) failed: orders, items", terminal: true });
  const host = document.body.appendChild(document.createElement("div"));
  const app = createApp(() => h(DataTransferProgressDialog, { open: true, task }));
  try {
    app.use(pinia).use(i18n).mount(host);
    await nextTick();
    const dialog = document.querySelector<HTMLElement>("[data-transfer-progress-dialog]")!;
    expect(task.transferFailures).toHaveLength(2);
    expect(dialog.textContent).toContain("2 table(s) failed");
    const expand = dialog.querySelector<HTMLButtonElement>("button[aria-expanded=false]");
    expect(expand).toBeTruthy();
    expand!.click();
    await nextTick();
    expect(dialog.textContent).toContain("missing order_id");
    expect(dialog.textContent).toContain("duplicate item_id");
  } finally {
    app.unmount();
    host.remove();
    tracker.removeTask(task.exportId);
  }
});
