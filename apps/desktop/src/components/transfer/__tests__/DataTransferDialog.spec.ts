// @vitest-environment happy-dom

import { createApp, h, nextTick, ref, type App } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import DataTransferDialog from "../DataTransferDialog.vue";

const { startDataTransferTask, toast, preview } = vi.hoisted(() => ({ startDataTransferTask: vi.fn(() => ({ status: "Running", errorMessage: "" })), toast: vi.fn(), preview: vi.fn(async (..._args: unknown[]) => ({ missingOwners: [], targetOwner: "" })) }));
vi.mock("@/composables/useExportTracker", () => ({ useExportTracker: () => ({ startDataTransferTask }) }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast }) }));
vi.mock("vue-i18n", async (importOriginal) => ({ ...(await importOriginal<typeof import("vue-i18n")>()), useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("@/stores/productionSafetyStore", () => ({ useProductionSafetyStore: () => ({ cancelScope: vi.fn() }) }));
vi.mock("@/stores/transferTaskStore", () => ({ useTransferTaskStore: () => ({ initFromStorage: vi.fn() }) }));
vi.mock("@/stores/connectionStore", () => {
  const connections = ["source", "target"].map((id) => ({ id, name: id, db_type: "mysql" }));
  return { useConnectionStore: () => ({ connections, getConfig: (id: string) => connections.find((c) => c.id === id), ensureConnected: vi.fn() }) };
});
vi.mock("@/composables/useDatabaseOptions", () => ({ fetchNamespaceOptionsForConnection: async () => ["db"], namespaceOptionsAreSchemas: () => false }));
vi.mock("@/lib/backend/api", () => ({
  listTables: async () => [{ name: "orders", table_type: "TABLE" }],
  listObjects: async () => [],
  previewTransferOwnership: preview,
}));
vi.mock("@/components/transfer/DataTransferProgressDialog.vue", () => ({ default: () => null }));
vi.mock("@/components/editor/SqlPreviewPanel.vue", () => ({ default: () => null }));
vi.mock("@/components/diff/SchemaDiffDeployStep.vue", () => ({ default: () => null }));
vi.mock("@/components/transfer/TransferTaskTree.vue", () => ({ default: () => null }));
vi.mock("@/components/transfer/ObjectSelectionTree.vue", () => ({ default: () => null }));
vi.mock("@/components/connection/ConnectionTreeSelect.vue", () => ({ default: () => null }));
vi.mock("@/components/ui/searchable-select/SearchableSelect.vue", () => ({ default: () => null }));
vi.mock("@/components/editor/DangerConfirmDialog.vue", () => ({ default: () => null }));
vi.mock("@/components/ui/dialog", async () => {
  const { defineComponent, h } = await import("vue");
  const Dialog = defineComponent({
    props: { open: Boolean },
    setup:
      (props, { slots }) =>
      () =>
        props.open ? h("section", slots.default?.()) : null,
  });
  return { Dialog, DialogContent: "div", DialogHeader: "header", DialogTitle: "h2", DialogDescription: "p", DialogFooter: "footer" };
});

let app: App;
function mountDialog() {
  const open = ref(true);
  app = createApp(() =>
    h(DataTransferDialog, {
      open: open.value,
      "onUpdate:open": (value: boolean) => (open.value = value),
      prefillConnectionId: "source",
      prefillTargetConnectionId: "target",
      prefillTables: ["orders"],
    }),
  );
  app.mount(document.body.appendChild(document.createElement("div")));
  return open;
}

const toggle = () => document.querySelector<HTMLButtonElement>("#transfer-auto-close-on-start")!;
const startButtons = () => Array.from(document.querySelectorAll<HTMLButtonElement>("footer button")).filter((button) => button.textContent?.trim() === "transfer.start");

async function startTransfer() {
  await vi.waitFor(() => expect(startButtons()[0]?.disabled).toBe(false));
  startButtons()[0].click();
  await vi.waitFor(() => expect(startButtons()).toHaveLength(2));
  expect(startDataTransferTask).not.toHaveBeenCalled();
  startButtons()[1].click();
  await vi.waitFor(() => expect(startDataTransferTask).toHaveBeenCalledOnce());
}

afterEach(() => {
  app.unmount();
  document.body.innerHTML = "";
  localStorage.clear();
  vi.clearAllMocks();
});

describe("data transfer window preference", () => {
  it("closes after confirmation by default", async () => {
    const open = mountDialog();
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    await startTransfer();
    expect(open.value).toBe(false);
  });

  it("remembers opting out and keeps the populated form ready for another transfer", async () => {
    mountDialog();
    toggle().click();
    await nextTick();
    app.unmount();
    const open = mountDialog();
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    await startTransfer();
    expect(open.value).toBe(true);
    expect(startButtons()).toHaveLength(1);
    expect(startButtons()[0].disabled).toBe(false);
    expect(startDataTransferTask).toHaveBeenCalledWith(expect.objectContaining({ tables: ["orders"] }), expect.any(String), expect.any(Object));

    startDataTransferTask.mockClear();
    toggle().click();
    await startTransfer();
    expect(open.value).toBe(false);
  });

  it("keeps the form open if the tracker rejects an overlapping transfer", async () => {
    startDataTransferTask.mockReturnValueOnce({ status: "Error", errorMessage: "Target busy" });
    const open = mountDialog();
    await startTransfer();
    expect(open.value).toBe(true);
    expect(toast).toHaveBeenCalledWith("Target busy", 5000);
  });
});

it("shows preview progress and cancels only the pending review when closed", async () => {
  let finish!: () => void;
  preview.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ missingOwners: [], targetOwner: "" });
      }),
  );
  const open = mountDialog();
  await vi.waitFor(() => expect(startButtons()[0]?.disabled).toBe(false));
  startButtons()[0].click();
  await vi.waitFor(() => expect(preview).toHaveBeenCalledOnce());
  const [, report, signal] = preview.mock.calls[0] as [unknown, (v: { foreignKeys: boolean; completed: number; total: number }) => void, AbortSignal];
  report({ foreignKeys: true, completed: 64, total: 720 });
  await nextTick();
  expect(document.querySelector('[role="status"]')?.textContent).toContain("objectRelations.foreignKeys 64 / 720");
  report({ foreignKeys: false, completed: 4, total: 720 });
  await nextTick();
  expect(document.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe("4");
  expect(document.querySelector('[role="progressbar"]')?.getAttribute("aria-valuemax")).toBe("720");
  open.value = false;
  await nextTick();
  expect(signal.aborted).toBe(true);
  finish();
  await nextTick();
  expect(startDataTransferTask).not.toHaveBeenCalled();
});
