// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { createApp, h, nextTick, shallowRef } from "vue";
import { expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { copyToClipboard } from "@/lib/common/clipboard";
import { useExportTracker } from "@/composables/useExportTracker";
import DataTransferProgressDialog from "../DataTransferProgressDialog.vue";

vi.mock("@/lib/common/clipboard", async (original) => ({ ...(await original<typeof import("@/lib/common/clipboard")>()), copyToClipboard: vi.fn() }));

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
    const copy = dialog.querySelectorAll<HTMLButtonElement>(`button[aria-label="${i18n.global.t("exportProgress.copyFailureDetail")}"]`);
    expect(copy).toHaveLength(2);
    copy[1]!.click();
    await nextTick();
    expect(copyToClipboard).toHaveBeenCalledExactlyOnceWith("items\nduplicate item_id");
  } finally {
    app.unmount();
    host.remove();
    tracker.removeTask(task.exportId);
  }
});

it("keeps truncation and omission warnings scoped to the current transfer", async () => {
  const pinia = createPinia();
  setActivePinia(pinia);
  const tracker = useExportTracker();
  const first = tracker.addDataTransferTask("failure-limit", "First", 470);
  const second = tracker.addDataTransferTask("failure-next", "Second", 1);
  const active = shallowRef(first);
  first.transferFailures = [{ table: "orders", error: "long error", truncated: true }];
  first.transferFailuresOmitted = 9;
  second.transferFailures = [{ table: "audit", error: "second error" }];
  const host = document.body.appendChild(document.createElement("div"));
  const app = createApp(() => h(DataTransferProgressDialog, { open: true, task: active.value }));
  try {
    app.use(pinia).use(i18n).mount(host);
    await nextTick();
    const dialog = document.querySelector<HTMLElement>("[data-transfer-progress-dialog]")!;
    expect(dialog.textContent).toContain(i18n.global.t("exportProgress.showFailureDetails", { count: 10 }));
    dialog.querySelector<HTMLButtonElement>("button[aria-expanded=false]")!.click();
    await nextTick();
    expect(dialog.textContent).toContain(i18n.global.t("exportProgress.failureDetailTruncated"));
    expect(dialog.textContent).toContain(i18n.global.t("exportProgress.failureDetailsOmitted", { count: 9 }));
    active.value = second;
    await nextTick();
    expect(dialog.textContent).not.toContain("long error");
    expect(dialog.textContent).not.toContain("second error");
    expect(dialog.textContent).toContain(i18n.global.t("exportProgress.showFailureDetails", { count: 1 }));
  } finally {
    app.unmount();
    host.remove();
    tracker.removeTask(first.exportId);
    tracker.removeTask(second.exportId);
  }
});
