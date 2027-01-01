// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { expect, it, onTestFinished, vi } from "vitest";
import { createApp, h, nextTick, ref, unref } from "vue";
import i18n from "@/i18n";
import { buildDatabaseTreeNodes } from "@/lib/database/databaseTree";
import { useConnectionStore } from "@/stores/connectionStore";
import SidebarTreeRuntimeHost from "../SidebarTreeRuntimeHost.vue";
import { editDatabaseCharset, editDatabaseCollation, editDatabaseCommentText, editDatabasePropertiesLoading, editDatabasePropertiesPreviewSql, resetSidebarTreeDialogState, showEditDatabasePropertiesDialog } from "../sidebarTreeDialogState";

const api = vi.hoisted(() => ({
  read: vi.fn(),
  build: vi.fn(async ({ name, collation }) => `ALTER DATABASE ${name} COLLATE ${collation}`),
}));

vi.mock("@/lib/backend/api", async (original) => ({
  ...(await original<typeof import("@/lib/backend/api")>()),
  listPlugins: async () => [],
  listInstalledAgents: async () => [],
  listInstalledAgentsLocal: async () => [],
  executeQuery: api.read,
  buildUpdateDatabasePropertiesSql: api.build,
}));

const empty = { columns: [], rows: [] };
const properties = (collation: string) => ({ columns: ["charset", "collation"], rows: [["utf8mb4", collation]] });

async function mountHost(databaseType: "mysql" | "postgres" = "mysql") {
  api.build.mockClear();
  api.read.mockReset();
  const pinia = createPinia();
  const store = useConnectionStore(pinia);
  store.connections = [{ id: "c", name: "Demo", db_type: databaseType, host: "localhost", port: 3306, username: "reader", password: "" }];
  store.connectedIds.add("c");
  vi.spyOn(store, "ensureConnected").mockResolvedValue(undefined);
  const nodes = buildDatabaseTreeNodes("c", [{ name: "orders" }, { name: "reports" }]);
  store.treeNodes = [{ id: "c", type: "connection", label: "Demo", connectionId: "c", children: nodes }];
  const host = ref<InstanceType<typeof SidebarTreeRuntimeHost>>();
  const onOpenDialogController = vi.fn();
  const app = createApp({ render: () => h(SidebarTreeRuntimeHost, { ref: host, node: nodes[0]!, depth: 0, onOpenDialogController }) })
    .use(pinia)
    .use(i18n);
  app.mount(document.createElement("div"));
  onTestFinished(() => {
    app.unmount();
    resetSidebarTreeDialogState();
  });
  await nextTick();
  return {
    open: (index = 0) => host.value!.buildContextMenu(nodes[index]!).find((item) => item.sidebarActionId === "contextMenu.editDatabaseProperties")!.action!(),
    saving: () => unref(onOpenDialogController.mock.lastCall![0].savingDatabaseProperties),
    confirm: () => onOpenDialogController.mock.lastCall![0].confirmEditDatabaseProperties(),
  };
}

it("loads the server defaults and options in parallel without previewing a guessed collation", async () => {
  const { open } = await mountHost();
  const pending = Promise.withResolvers<typeof empty>();
  api.read.mockImplementation(async (_, db) => (db ? properties("utf8mb4_general_ci") : pending.promise));
  const opening = open();
  await vi.waitFor(() => expect(api.read.mock.calls.length).toBeGreaterThanOrEqual(2));
  const before = { requests: api.read.mock.calls.length, preview: editDatabasePropertiesPreviewSql.value, loading: editDatabasePropertiesLoading.value, collation: editDatabaseCollation.value };
  pending.resolve(empty);
  await opening;
  expect(before.requests).toBe(3);
  expect(before.loading).toBe(true);
  expect(before.preview).toBe("");
  expect(before.collation).not.toBe("utf8mb4_unicode_ci");
  expect(editDatabaseCharset.value).toBe("utf8mb4");
  expect(editDatabaseCollation.value).toBe("utf8mb4_general_ci");
  expect(editDatabasePropertiesPreviewSql.value).toContain("utf8mb4_general_ci");
  expect(api.build).toHaveBeenCalledOnce();
});

it.each(["denied", "empty", "missing collation"])("blocks preview and confirmation when database metadata is %s", async (failure) => {
  const { open, confirm } = await mountHost();
  api.read.mockImplementation(async (_, db) => {
    if (!db || failure === "empty") return empty;
    if (failure === "denied") throw new Error("Access denied");
    return { columns: ["charset"], rows: [["utf8mb4"]] };
  });
  await open();
  expect(editDatabasePropertiesPreviewSql.value).toBe("");
  expect(showEditDatabasePropertiesDialog.value).toBe(false);
  await confirm();
  expect(api.build).not.toHaveBeenCalled();
  expect(api.read).toHaveBeenCalledTimes(3);
});

it("ignores a late response after closing and opening another database", async () => {
  const { open } = await mountHost();
  const old = Promise.withResolvers<ReturnType<typeof properties>>();
  api.read.mockImplementation(async (_, db) => (db === "orders" ? old.promise : db === "reports" ? properties("utf8mb4_bin") : empty));
  const first = open();
  await vi.waitFor(() => expect(api.read.mock.calls.some(([, db]) => db === "orders")).toBe(true));
  showEditDatabasePropertiesDialog.value = false;
  await open(1);
  old.resolve(properties("utf8mb4_general_ci"));
  await first;
  expect(editDatabaseCollation.value).toBe("utf8mb4_bin");
  expect(editDatabasePropertiesPreviewSql.value).toBe("ALTER DATABASE reports COLLATE utf8mb4_bin");
});

it("keeps actual database values if only the suggestion lists are unavailable", async () => {
  const { open } = await mountHost();
  api.read.mockImplementation(async (_, db) => {
    if (!db) throw new Error("SHOW not available");
    return { columns: ["DEFAULT_COLLATION_NAME", "DEFAULT_CHARACTER_SET_NAME"], rows: [["utf8mb4_0900_ai_ci", "utf8mb4"]] };
  });
  await open();
  expect(editDatabaseCharset.value).toBe("utf8mb4");
  expect(editDatabaseCollation.value).toBe("utf8mb4_0900_ai_ci");
  expect(editDatabasePropertiesPreviewSql.value).toContain("utf8mb4_0900_ai_ci");
});

it("does not overwrite the latest preview when an older collation change finishes late", async () => {
  const { open } = await mountHost();
  api.read.mockImplementation(async (_, db) => (db ? properties("utf8mb4_bin") : empty));
  await open();
  const slow = Promise.withResolvers<string>();
  api.build.mockReturnValueOnce(slow.promise);
  editDatabaseCollation.value = "utf8mb4_unicode_ci";
  await nextTick();
  editDatabaseCollation.value = "utf8mb4_general_ci";
  await vi.waitFor(() => expect(editDatabasePropertiesPreviewSql.value).toContain("utf8mb4_general_ci"));
  slow.resolve("ALTER DATABASE orders COLLATE utf8mb4_unicode_ci");
  await nextTick();
  expect(editDatabasePropertiesPreviewSql.value).toContain("utf8mb4_general_ci");
});

it.each([
  { columns: ["comment"], rows: [] },
  { columns: ["datname"], rows: [["orders"]] },
  { columns: ["comment"], rows: [[]] },
  { columns: [], rows: [{ datname: "orders" }] },
])("does not offer to clear a database comment when metadata is incomplete ($rows)", async (result) => {
  const { open, confirm } = await mountHost("postgres");
  api.read.mockResolvedValue(result);
  await open();
  await confirm();
  expect(showEditDatabasePropertiesDialog.value).toBe(false);
  expect(editDatabasePropertiesPreviewSql.value).toBe("");
  expect(api.build).not.toHaveBeenCalled();
  expect(api.read).toHaveBeenCalledOnce();
});

it.each([
  { row: [null], expected: "" },
  { row: [""], expected: "" },
  { row: [" 订单 "], expected: " 订单 " },
  { row: { COMMENT: "备注" }, expected: "备注" },
])("keeps a returned database comment including SQL NULL ($row)", async ({ row, expected }) => {
  const { open } = await mountHost("postgres");
  api.read.mockResolvedValue({ columns: ["COMMENT"], rows: [row] });
  await open();
  expect(showEditDatabasePropertiesDialog.value).toBe(true);
  expect(editDatabaseCommentText.value).toBe(expected);
  expect(api.build).toHaveBeenCalledWith(expect.objectContaining({ name: "orders", comment: expected }));
});

it.each(["mysql", "postgres"] as const)("distinguishes initial preview and saving for %s", async (databaseType) => {
  const { open, saving, confirm } = await mountHost(databaseType);
  const preview = Promise.withResolvers<string>();
  const submit = Promise.withResolvers<string>();
  api.build.mockReturnValueOnce(preview.promise).mockReturnValueOnce(submit.promise);
  api.read.mockResolvedValue(databaseType === "postgres" ? { columns: ["comment"], rows: [["示例"]] } : properties("utf8mb4_bin"));
  const opening = open();
  await vi.waitFor(() => expect(api.build).toHaveBeenCalledOnce());
  const before = { saving: saving(), loading: editDatabasePropertiesLoading.value };
  preview.resolve("preview");
  await opening;
  const savingRequest = confirm();
  await vi.waitFor(() => expect(api.build).toHaveBeenCalledTimes(2));
  const during = { saving: saving(), loading: editDatabasePropertiesLoading.value };
  showEditDatabasePropertiesDialog.value = false;
  submit.resolve("cancelled");
  await savingRequest;
  expect(before).toEqual({ saving: false, loading: true });
  expect(during).toEqual({ saving: true, loading: true });
  expect(saving()).toBe(false);
  expect(api.read.mock.calls.some(([, , sql]) => sql === "cancelled")).toBe(false);
});
