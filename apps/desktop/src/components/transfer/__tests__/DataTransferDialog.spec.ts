// @vitest-environment happy-dom

import { createApp, h, nextTick, ref, type App } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import { listSchemas, listTables } from "@/lib/backend/api";
import DataTransferDialog from "../DataTransferDialog.vue";

const { startDataTransferTask, toast, preview } = vi.hoisted(() => ({ startDataTransferTask: vi.fn(() => ({ status: "Running", errorMessage: "" })), toast: vi.fn(), preview: vi.fn(async (..._args: unknown[]) => ({ missingOwners: [], targetOwner: "" })) }));
vi.mock("@/composables/useExportTracker", () => ({ useExportTracker: () => ({ startDataTransferTask }) }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast }) }));
vi.mock("vue-i18n", async (importOriginal) => ({ ...(await importOriginal<typeof import("vue-i18n")>()), useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("@/stores/productionSafetyStore", () => ({ useProductionSafetyStore: () => ({ cancelScope: vi.fn() }) }));
vi.mock("@/stores/transferTaskStore", () => ({ useTransferTaskStore: () => ({ initFromStorage: vi.fn() }) }));
vi.mock("@/stores/connectionStore", () => {
  const connections = ["source", "target"].map((id) => ({ id, name: id, db_type: "mysql" }));
  connections.push({ id: "oracle", name: "oracle", db_type: "oracle" }, { id: "kingbase", name: "kingbase", db_type: "kingbase" });
  connections.push({ id: "pg", name: "pg", db_type: "postgres" });
  return { useConnectionStore: () => ({ connections, getConfig: (id: string) => connections.find((c) => c.id === id), ensureConnected: vi.fn() }) };
});
vi.mock("@/composables/useDatabaseOptions", () => ({ fetchNamespaceOptionsForConnection: async (id: string) => (id === "pg" ? ["db", "archive"] : ["db"]), namespaceOptionsAreSchemas: () => false }));
vi.mock("@/lib/backend/api", () => ({
  listSchemas: vi.fn(async () => ["public"]),
  listTables: vi.fn(async (_id: string, database: string) => [{ name: database === "archive" ? "history" : "orders", table_type: "TABLE" }]),
  listObjects: async (id: string, _database: string, _schema: string, kinds: string[]) => (id === "oracle" && kinds[0] === "VIEW" ? [{ name: "ACTIVE_ORDERS" }] : []),
  previewTransferOwnership: preview,
}));
vi.mock("@/components/transfer/DataTransferProgressDialog.vue", () => ({ default: () => null }));
vi.mock("@/components/editor/SqlPreviewPanel.vue", () => ({ default: () => null }));
vi.mock("@/components/diff/SchemaDiffDeployStep.vue", () => ({ default: () => null }));
vi.mock("@/components/transfer/TransferTaskTree.vue", () => ({ default: () => null }));
vi.mock("@/components/transfer/ObjectSelectionTree.vue", () => ({
  default: ({ groups, modelValue }: { groups: { kind: string; items: string[] }[]; modelValue: Record<string, string[]> }) => h("output", { "data-selected": (modelValue.TABLE ?? []).join() }, groups.find((g) => g.kind === "TABLE")?.items.join()),
}));
vi.mock("@/components/connection/ConnectionTreeSelect.vue", () => ({ default: () => null }));
vi.mock("@/components/ui/searchable-select/SearchableSelect.vue", () => ({
  default: ({ options, "onUpdate:modelValue": update }: { options: string[]; "onUpdate:modelValue": (value: string) => void }) => (options.includes("archive") ? h("button", { id: "switch-db", onClick: () => update("archive") }, "archive") : null),
}));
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
function mountDialog(source = "source", prefillSchema?: string, target = "target") {
  const open = ref(true);
  app = createApp(() =>
    h(DataTransferDialog, {
      open: open.value,
      "onUpdate:open": (value: boolean) => (open.value = value),
      prefillConnectionId: source,
      prefillSchema,
      prefillDatabase: source === "pg" || source === "oracle" ? "db" : undefined,
      prefillTargetConnectionId: target,
      prefillTables: source === "oracle" ? undefined : ["orders"],
      prefillViews: source === "oracle" ? ["ACTIVE_ORDERS"] : undefined,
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

it("reloads tables and clears the selection when two PostgreSQL databases share public", async () => {
  mountDialog("pg");
  const tree = () => document.querySelector("output");
  await vi.waitFor(() => expect(tree()?.dataset.selected).toBe("orders"));
  document.querySelector<HTMLButtonElement>("#switch-db")!.click();
  await vi.waitFor(() => expect(tree()?.textContent).toBe("history"));
  expect(tree()?.dataset.selected).toBe("");
});

it("does not reuse a pending schema prefill when switching source databases", async () => {
  let resolveFirst!: (schemas: string[]) => void;
  const first = new Promise<string[]>((resolve) => (resolveFirst = resolve));
  vi.mocked(listSchemas).mockReturnValueOnce(first).mockResolvedValueOnce(["sales", "public"]);
  mountDialog("pg", "sales");
  await vi.waitFor(() => expect(listSchemas).toHaveBeenCalledWith("pg", "db"));
  document.querySelector<HTMLButtonElement>("#switch-db")!.click();
  await vi.waitFor(() => expect(document.querySelector("output")?.textContent).toBe("history"));
  resolveFirst(["sales", "public"]);
  await first;
  await nextTick();
  expect(vi.mocked(listTables).mock.calls.map((args) => args.slice(0, 3))).toEqual([["pg", "archive", "public"]]);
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

it("requires opt-in and transfers Oracle views as ordinary tables without view DDL for Kingbase", async () => {
  mountDialog("oracle", "public", "kingbase");
  const switchButton = () => document.querySelector<HTMLButtonElement>("#transfer-oracle-views-as-tables")!;
  await vi.waitFor(() => expect(switchButton()?.getAttribute("aria-checked")).toBe("false"));
  expect(startButtons()[0].disabled).toBe(true);
  switchButton().click();
  await vi.waitFor(() => expect(startButtons()[0].disabled).toBe(false));
  switchButton().click();
  await nextTick();
  expect(startButtons()[0].disabled).toBe(true);
  switchButton().click();
  await startTransfer();
  expect(startDataTransferTask).toHaveBeenCalledWith(
    expect.objectContaining({ sourceConnectionId: "oracle", targetConnectionId: "kingbase", tables: ["ACTIVE_ORDERS"], content: "structureAndData", createTable: true, objects: [] }),
    expect.any(String),
    expect.objectContaining({ oracleViewsAsTables: ["ACTIVE_ORDERS"] }),
  );
});

it("does not enable view copying for unrelated target databases", async () => {
  mountDialog("oracle", "public");
  await vi.waitFor(() => expect(document.querySelector("output")?.textContent).toBe("orders"));
  expect(document.querySelector("#transfer-oracle-views-as-tables")).toBeNull();
  expect(startButtons()[0].disabled).toBe(true);
});
