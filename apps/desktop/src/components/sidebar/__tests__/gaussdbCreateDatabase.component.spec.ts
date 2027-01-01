// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { expect, it, onTestFinished, vi } from "vitest";
import { createApp, h, nextTick, ref } from "vue";
import i18n from "@/i18n";
import { useConnectionStore } from "@/stores/connectionStore";
import { useProductionSafetyStore } from "@/stores/productionSafetyStore";
import { buildCreateDatabaseSql, executeMulti } from "@/lib/backend/api";
import SidebarTreeRuntimeHost from "../SidebarTreeRuntimeHost.vue";
import { createDatabaseName, createDatabasePreviewSql, resetSidebarTreeDialogState, showCreateDatabaseDialog, showCreateDatabasePreviewDialog, sidebarFormTarget } from "../sidebarTreeDialogState";

vi.mock("@/lib/backend/api", () => ({
  saveConnectionDatabaseInfo: vi.fn(),
  listPlugins: async () => [],
  listInstalledAgents: async () => [],
  listInstalledAgentsLocal: async () => [],
  buildCreateDatabaseSql: vi.fn(async () => 'CREATE DATABASE "Sales; Q1";'),
  executeMulti: vi.fn(async () => []),
  executeQuery: vi.fn(async () => ({ rows: [], columns: [] })),
}));

async function mountDialog() {
  vi.clearAllMocks();
  const pinia = createPinia();
  const store = useConnectionStore(pinia);
  store.connections = [{ id: "demo", name: "Sales", db_type: "gaussdb", driver_profile: "gaussdb", host: "localhost", port: 5432, username: "admin", password: "", is_production: true }];
  store.connectedIds.add("demo");
  vi.spyOn(store, "ensureConnected").mockResolvedValue(undefined);
  vi.spyOn(store, "ensureVisibleDatabase").mockResolvedValue(undefined);
  vi.spyOn(store, "loadDatabases").mockResolvedValue(undefined);
  const node = { id: "demo", type: "connection" as const, connectionId: "demo", label: "Sales" };
  const host = ref<InstanceType<typeof SidebarTreeRuntimeHost>>();
  const onOpenDialogController = vi.fn();
  const app = createApp({ render: () => h(SidebarTreeRuntimeHost, { ref: host, node, depth: 0, onOpenDialogController }) })
    .use(pinia)
    .use(i18n);
  app.mount(document.createElement("div"));
  onTestFinished(() => {
    app.unmount();
    resetSidebarTreeDialogState();
  });
  const open = async () => {
    const menu = host.value!.buildContextMenu(node);
    const item = menu.find((entry) => entry.sidebarActionId === "contextMenu.createDatabase" || entry.label === i18n.global.t("contextMenu.createDatabase"));
    expect(item).toBeDefined();
    item!.action!();
    await vi.waitFor(() => expect(showCreateDatabaseDialog.value).toBe(true));
    createDatabaseName.value = "Sales; Q1";
    return onOpenDialogController.mock.lastCall![0];
  };
  return { store, open, safety: useProductionSafetyStore(pinia) };
}

it("keeps the quoted database name and executes only the reviewed compatibility mode", async () => {
  const { store, open, safety } = await mountDialog();
  const form = await open();
  expect(form.canSetGaussdbCompatibility).toBe(true);
  vi.mocked(store.ensureConnected).mockImplementationOnce((id) => store.updateConnectionDatabaseInfo(id, { productName: "GaussDB" }));
  form.gaussdbCompatibility = "MYSQL";
  await form.confirmCreateDatabase();
  const expected = `CREATE DATABASE "Sales; Q1" DBCOMPATIBILITY = 'MYSQL';`;
  expect(createDatabasePreviewSql.value).toContain(expected);
  expect(buildCreateDatabaseSql).toHaveBeenCalledWith(expect.objectContaining({ databaseType: "gaussdb", name: "Sales; Q1" }));
  expect(executeMulti).not.toHaveBeenCalled();
  const pending = form.applyCreateDatabaseAuthorizationPlan();
  await vi.waitFor(() => expect(safety.pending?.sql).toContain(expected));
  safety.cancel();
  await pending;
  expect(executeMulti).not.toHaveBeenCalled();
  const submit = form.applyCreateDatabaseAuthorizationPlan();
  await vi.waitFor(() => expect(safety.pending?.sql).toContain(expected));
  await store.updateConnectionDatabaseInfo("demo", { productName: "GaussDB", productVersion: "2" });
  safety.confirm();
  await submit;
  expect(executeMulti).toHaveBeenCalledOnce();
  expect(vi.mocked(executeMulti).mock.calls[0]?.slice(0, 3)).toEqual(["demo", "", expected]);
});

it("resets a cancelled choice when opening the next dialog and preserves the default SQL", async () => {
  const { open } = await mountDialog();
  const form = await open();
  form.gaussdbCompatibility = "PG";
  showCreateDatabaseDialog.value = false;
  await nextTick();
  const next = await open();
  expect(next.gaussdbCompatibility).toBe("");
  await next.confirmCreateDatabase();
  expect(createDatabasePreviewSql.value).toContain('CREATE DATABASE "Sales; Q1";');
  expect(createDatabasePreviewSql.value).not.toContain("DBCOMPATIBILITY");
});

it("keeps the preview when metadata is replaced while building SQL", async () => {
  const { store, open } = await mountDialog();
  const form = await open();
  form.gaussdbCompatibility = "PG";
  vi.mocked(buildCreateDatabaseSql).mockImplementationOnce(async () => {
    await store.updateConnectionDatabaseInfo("demo", { productVersion: "2" });
    return 'CREATE DATABASE "Sales; Q1";';
  });

  await form.confirmCreateDatabase();
  expect(showCreateDatabasePreviewDialog.value).toBe(true);
  expect(createDatabasePreviewSql.value).toContain(`CREATE DATABASE "Sales; Q1" DBCOMPATIBILITY = 'PG';`);
  expect(executeMulti).not.toHaveBeenCalled();
});

it("rejects a different server bound to the same ID during connection", async () => {
  const { store, open } = await mountDialog();
  const form = await open();
  form.gaussdbCompatibility = "PG";
  vi.mocked(store.ensureConnected).mockImplementationOnce(async () => {
    store.connections = [{ ...store.connections[0]!, host: "other" }];
  });

  await form.confirmCreateDatabase();
  expect(showCreateDatabasePreviewDialog.value).toBe(false);
  expect(createDatabasePreviewSql.value).toBe("");
  expect(buildCreateDatabaseSql).not.toHaveBeenCalled();
  expect(executeMulti).not.toHaveBeenCalled();
});

it("ignores SQL returned for a closed dialog even after reopening with the same values", async () => {
  const { open } = await mountDialog();
  const form = await open();
  form.gaussdbCompatibility = "PG";
  vi.mocked(buildCreateDatabaseSql).mockImplementationOnce(async () => {
    showCreateDatabaseDialog.value = false;
    await nextTick();
    const next = await open();
    next.gaussdbCompatibility = "PG";
    return 'CREATE DATABASE "Sales; Q1";';
  });

  await form.confirmCreateDatabase();
  expect(showCreateDatabaseDialog.value).toBe(true);
  expect(showCreateDatabasePreviewDialog.value).toBe(false);
  expect(createDatabasePreviewSql.value).toBe("");
});

it.each(["server", "production", "session", "mode", "target"])("rejects a late confirmation after the %s changes", async (change) => {
  const { store, open, safety } = await mountDialog();
  const form = await open();
  form.gaussdbCompatibility = change === "mode" ? "" : "PG";
  await form.confirmCreateDatabase();
  const pending = form.applyCreateDatabaseAuthorizationPlan();
  await vi.waitFor(() => expect(safety.pending?.sql).toContain('CREATE DATABASE "Sales; Q1"'));
  if (change === "server") store.connections[0]!.host = "other";
  if (change === "production") store.connections[0]!.is_production = false;
  if (change === "session") vi.spyOn(store, "isCurrentConnectionStateRevision").mockReturnValue(false);
  if (change === "mode") form.gaussdbCompatibility = "MYSQL";
  if (change === "target") sidebarFormTarget.value = { ...sidebarFormTarget.value!, connectionId: "other" };
  safety.confirm();
  await pending;

  expect(executeMulti).not.toHaveBeenCalled();
  expect(store.ensureVisibleDatabase).not.toHaveBeenCalled();
});
