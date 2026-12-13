// @vitest-environment happy-dom
import { createApp, defineComponent, h, nextTick, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { TransferRequest } from "@/lib/backend/api";
import type { TransferTask } from "@/types/database";

const calls = vi.hoisted(() => ({
  preview: vi.fn(),
  start: vi.fn(),
  listObjects: vi.fn(),
  listTables: vi.fn(),
}));

const savedTask: TransferTask = {
  id: "saved-type",
  name: "Oracle type transfer",
  orderIndex: 0,
  createdAt: "",
  updatedAt: "",
  config: {
    sourceConnectionId: "source",
    sourceDatabase: "S",
    sourceSchema: "S",
    targetConnectionId: "target",
    targetDatabase: "T",
    targetSchema: "T",
    objects: { TYPE: ["T_ADDR", "T_ORDER"], TYPE_BODY: ["T_ADDR"] },
    content: "structureOnly",
    mode: "append",
    targetTableNameCase: "preserve",
    quoteTargetColumnNames: true,
    batchSize: 100,
  },
};

vi.mock("@/lib/backend/api", () => ({
  previewTransferOwnership: calls.preview,
  startTransfer: calls.start,
  listSchemas: vi.fn(async (id: string) => [id === "source" ? "S" : "T"]),
  listDatabases: vi.fn(async (id: string) => [{ name: id === "source" ? "S" : "T" }]),
  listTables: calls.listTables,
  listObjects: calls.listObjects,
  cancelTransfer: vi.fn(),
}));

vi.mock("@/stores/connectionStore", () => {
  const connections = [
    { id: "source", name: "Oracle Source", db_type: "oracle", database: "ORCL" },
    { id: "target", name: "OB Oracle Target", db_type: "oceanbase-oracle", database: "tenant" },
  ];
  return {
    useConnectionStore: () => ({
      connections,
      sidebarLayout: { groups: [], order: [] },
      getConfig: (id: string) => connections.find((config) => config.id === id),
      ensureConnected: async () => {},
      refreshObjectListTreeNode: vi.fn(),
    }),
  };
});

vi.mock("@/stores/transferTaskStore", () => ({
  useTransferTaskStore: () => ({
    initFromStorage: async () => {},
    getTask: (id: string) => (id === savedTask.id ? savedTask : undefined),
    listTasks: () => [savedTask],
    saveTask: vi.fn(),
  }),
  TransferTaskNameConflictError: class extends Error {},
  nextTransferTaskCopyName: (name: string) => name,
}));

vi.mock("@/components/transfer/TransferTaskTree.vue", () => ({
  default: defineComponent({
    emits: ["select"],
    setup(_props, { emit }) {
      return () => h("button", { "data-test": "load-type-task", onClick: () => emit("select", savedTask) }, "Load type task");
    },
  }),
}));

vi.mock("@/components/connection/ConnectionTreeSelect.vue", () => ({
  default: defineComponent({
    props: ["modelValue", "connections"],
    emits: ["update:modelValue"],
    setup(props, { emit }) {
      return () =>
        h(
          "select",
          { "data-testid": "transfer-connection", value: props.modelValue, onChange: (event: Event) => emit("update:modelValue", (event.target as HTMLSelectElement).value) },
          props.connections.map((connection: { id: string }) => h("option", { value: connection.id }, connection.id)),
        );
    },
  }),
}));

vi.mock("@/composables/useDialogSources", () => ({ openDataTransferTask: vi.fn(), openSchemaDiffSession: vi.fn() }));
vi.mock("@/composables/useSchemaDiffSession", () => ({ startSchemaDiffSession: vi.fn() }));
vi.mock("@/lib/database/readOnlyWriteAccess", () => ({ ensureReadOnlyWriteAccess: vi.fn(async () => true) }));
vi.mock("@/stores/productionSafetyStore", () => ({ useProductionSafetyStore: () => ({ requestConfirmation: vi.fn(async () => true), cancelScope: vi.fn() }) }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/composables/useExportTracker", () => ({
  useExportTracker: () => ({
    tasks: { value: [] },
    startDataTransferTask: (request: TransferRequest) => {
      calls.start(request);
    },
  }),
}));

vi.mock("@/components/ui/dialog", () => {
  const box = (name: string) =>
    defineComponent({
      name,
      setup(_props, { slots }) {
        return () => h("div", slots.default?.());
      },
    });
  return {
    Dialog: defineComponent({
      props: ["open"],
      setup(props, { slots }) {
        return () => (props.open ? h("div", slots.default?.()) : null);
      },
    }),
    DialogContent: box("DialogContent"),
    DialogDescription: box("DialogDescription"),
    DialogFooter: box("DialogFooter"),
    DialogHeader: box("DialogHeader"),
    DialogTitle: box("DialogTitle"),
  };
});

import DataTransferDialog from "../DataTransferDialog.vue";

describe("DataTransferDialog Oracle/OceanBase custom types (#16693)", () => {
  const apps: App[] = [];

  beforeEach(() => {
    calls.preview.mockReset().mockResolvedValue({
      missingOwners: [],
      targetOwner: "T",
      structure: { sql: "-- Types: T_ADDR, T_ORDER\n-- Type bodies: T_ADDR", tables: [], operations: [], schemaObjectsExpanded: false },
    });
    calls.start.mockReset();
    calls.listTables.mockReset().mockResolvedValue([]);
    calls.listObjects.mockReset().mockImplementation(async (_id: string, _db: string, _schema: string, kinds: string[]) => {
      if (kinds.includes("TYPE")) return [{ name: "T_ADDR" }, { name: "T_ORDER" }];
      if (kinds.includes("TYPE_BODY")) return [{ name: "T_ADDR" }];
      return [];
    });
  });

  afterEach(() => {
    for (const app of apps.splice(0)) app.unmount();
    document.body.innerHTML = "";
  });

  it("lists TYPE and TYPE_BODY groups and submits selected types for Oracle to OceanBase Oracle transfer", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const app = createApp({
      render: () => h(TooltipProvider, null, { default: () => h(DataTransferDialog, { open: true }) }),
    });
    app.use(i18n);
    app.mount(host);
    apps.push(app);

    host.querySelector<HTMLButtonElement>('[data-test="load-type-task"]')!.click();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-test="group-TYPE"]')).not.toBeNull();
      expect(host.querySelector('[data-test="group-TYPE_BODY"]')).not.toBeNull();
    });
    expect(host.querySelector('[data-test="item-TYPE-T_ADDR"] input:checked')).not.toBeNull();
    expect(host.querySelector('[data-test="item-TYPE-T_ORDER"] input:checked')).not.toBeNull();
    expect(host.querySelector('[data-test="item-TYPE_BODY-T_ADDR"] input:checked')).not.toBeNull();

    const startButton = [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.includes(i18n.global.t("transfer.start")));
    expect(startButton).toBeDefined();
    expect(startButton!.disabled).toBe(false);
    startButton!.click();

    await vi.waitFor(() => expect(calls.preview).toHaveBeenCalledTimes(1));
    const previewRequest = calls.preview.mock.calls[0]![0] as TransferRequest;
    expect(previewRequest.objects).toEqual(
      expect.arrayContaining([
        { objectType: "TYPE", names: ["T_ADDR", "T_ORDER"] },
        { objectType: "TYPE_BODY", names: ["T_ADDR"] },
      ]),
    );
    await nextTick();
  });
});
