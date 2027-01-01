// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { createApp, h, nextTick, ref } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import * as api from "@/lib/backend/api";
import { useQueryStore } from "@/stores/queryStore";
import { useConnectionStore } from "@/stores/connectionStore";
import QueryResultTransferDialog from "../QueryResultTransferDialog.vue";

const toast = vi.hoisted(() => vi.fn());
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast }) }));
vi.mock("@/components/connection/ConnectionTreeSelect.vue", () => ({
  default: { emits: ["update:modelValue"], template: "<button data-target @click=\"$emit('update:modelValue', 'dst')\">target</button>" },
}));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => true }));
vi.mock("@/lib/backend/api", async (original) => ({
  ...(await original<typeof import("@/lib/backend/api")>()),
  listDatabases: async () => [{ name: "dest" }],
  listTables: async () => [],
  getTableDisplayDdl: async () => "CREATE TABLE orders (id INT, buyer INT, total INT GENERATED ALWAYS AS (buyer + 1) STORED) ENGINE=InnoDB",
  getColumns: async () => ["id", "buyer", "total"].map((name) => ({ name, data_type: "INT" })),
  executeInTransaction: vi.fn(),
  executeQuery: vi.fn(async () => ({ rows: [] })),
}));

const button = (label: string) => [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === label)!;
const enter = async (input: HTMLInputElement, value: string) => {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await nextTick();
};

async function setup(create = false, leading = false, sourceDatabaseType: "mysql" | "postgres" = "mysql") {
  vi.clearAllMocks();
  const pinia = createPinia();
  const connections = useConnectionStore(pinia);
  connections.connections.push({ id: "dst", name: "target", db_type: "mysql", host: "localhost", port: 3306, database: "dest", username: "", password: "" });
  vi.spyOn(connections, "ensureConnected").mockResolvedValue(undefined);
  const open = ref(false);
  const result = { columns: ["id", "internal", "id", "note"], column_types: ["INT", "INT", "INT", "TEXT"], hidden_column_indexes: [1], rows: [[101, 888, 17, "skip"]], sourceLabel: "orders", affected_rows: 0, execution_time_ms: 1 };
  if (leading) {
    result.columns.unshift("locator");
    result.rows[0]!.unshift(777);
    result.column_types.unshift("INT");
    result.hidden_column_indexes = [0, 2];
  }
  const query = useQueryStore(pinia);
  const id = query.createTab("src", "sample", "join", "query");
  const tab = query.tabs.find((item) => item.id === id)!;
  tab.result = { ...result, has_more: false };
  const loadResult = vi.fn(() => query.fetchTabResultForExport(id, undefined, true));
  const app = createApp(() => h(QueryResultTransferDialog, { open: open.value, sourceConnectionId: "src", sourceDatabase: "sample", sourceDatabaseType, result, loadResult }));
  const host = document.body.appendChild(document.createElement("div"));
  app.use(pinia).use(i18n).mount(host);
  onTestFinished(() => {
    app.unmount();
    host.remove();
    vi.restoreAllMocks();
  });
  open.value = true;
  await nextTick();
  document.querySelector<HTMLButtonElement>("[data-target]")!.click();
  const start = () => button(i18n.global.t("transfer.start"));
  await vi.waitFor(() => expect(start().disabled).toBe(false));
  if (!create) document.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
  await nextTick();
  const enable = document.querySelector<HTMLInputElement>("[data-transfer-mapping]");
  expect(enable).not.toBeNull();
  enable!.click();
  await nextTick();
  const targets = document.querySelectorAll<HTMLInputElement>("[data-map-target]");
  const include = document.querySelectorAll<HTMLInputElement>("[data-map-include]");
  expect(targets).toHaveLength(3);
  await enter(targets[1]!, "buyer");
  include[2]!.click();
  await nextTick();
  const confirm = async () => {
    start().click();
    await nextTick();
    expect(document.querySelector('[data-testid="transfer-overview"]')!.textContent).toContain("id → " + targets[1]!.value);
    document.querySelector<HTMLButtonElement>('[data-testid="transfer-confirm"]')!.click();
  };
  return { targets, include, start, confirm, loadResult, result, enable: enable! };
}

it.each([false, true])("maps duplicate source names by position, skipping hidden and unchecked values (create %s)", async (create) => {
  const { confirm } = await setup(create);
  await confirm();
  await vi.waitFor(() => expect(api.executeInTransaction).toHaveBeenCalledOnce());
  expect(vi.mocked(api.executeInTransaction).mock.calls[0]![2]).toEqual(["INSERT INTO `orders` (`id`, `buyer`) VALUES (101, 17)"]);
  if (create) expect(vi.mocked(api.executeQuery).mock.calls[0]![2]).toBe("CREATE TABLE `orders` (`id` DECIMAL(20,0), `buyer` DECIMAL(20,0))");
  else expect(api.executeQuery).not.toHaveBeenCalled();
});

it("blocks blank, duplicate and empty mappings before preview and invalidates an open review", async () => {
  const { targets, include, start, loadResult } = await setup();
  for (const invalid of [" ", " ID "]) {
    await enter(targets[1]!, invalid);
    expect(start().disabled).toBe(true);
  }
  await enter(targets[1]!, "buyer");
  start().click();
  await nextTick();
  expect(document.querySelector('[data-testid="transfer-confirm"]')).not.toBeNull();
  include[0]!.click();
  await nextTick();
  expect(document.querySelector('[data-testid="transfer-confirm"]')).toBeNull();
  include[1]!.click();
  await nextTick();
  expect(start().disabled).toBe(true);
  expect(loadResult).not.toHaveBeenCalled();
});

it.each(["missing", "total"])("stops before writing an unknown or computed target %s", async (name) => {
  const { targets, confirm } = await setup();
  await enter(targets[1]!, name);
  await confirm();
  await vi.waitFor(() => expect(toast).toHaveBeenCalledWith(expect.stringContaining(name), 6000));
  expect(api.executeQuery).not.toHaveBeenCalled();
  expect(api.executeInTransaction).not.toHaveBeenCalled();
});

it.each(["hidden", "name"])("rejects a different source layout before creating a table: %s", async (change) => {
  const { confirm, loadResult, result } = await setup(true);
  loadResult.mockResolvedValueOnce(change === "hidden" ? { ...result, hidden_column_indexes: [0] } : { ...result, columns: ["id", "internal", "different", "note"] });
  await confirm();
  await vi.waitFor(() => expect(toast).toHaveBeenCalledWith(i18n.global.t("grid.exportDatabaseIncomplete"), 6000));
  expect(api.executeQuery).not.toHaveBeenCalled();
  expect(api.executeInTransaction).not.toHaveBeenCalled();
});

it("reindexes the selected duplicate after the query store removes leading and middle hidden fields", async () => {
  const { include, confirm, loadResult } = await setup(false, true);
  include[0]!.click();
  await nextTick();
  await confirm();
  await vi.waitFor(() => expect(api.executeInTransaction).toHaveBeenCalledOnce());
  expect(await loadResult.mock.results[0]!.value).toMatchObject({ columns: ["id", "id", "note"], rows: [[101, 17, "skip"]] });
  expect(vi.mocked(api.executeInTransaction).mock.calls[0]![2]).toEqual(["INSERT INTO `orders` (`buyer`) VALUES (17)"]);
});

it("retains the original result and inferred names when mapping is turned off", async () => {
  const { enable, start } = await setup(true);
  enable.click();
  await nextTick();
  start().click();
  await nextTick();
  document.querySelector<HTMLButtonElement>('[data-testid="transfer-confirm"]')!.click();
  await vi.waitFor(() => expect(api.executeInTransaction).toHaveBeenCalledOnce());
  expect(vi.mocked(api.executeInTransaction).mock.calls[0]![2][0]).toContain("(`id`, `id_2`, `note`) VALUES (101, 17,");
});

it("submits overwrite and mapped insert together without retrying a failed transaction", async () => {
  const { confirm } = await setup();
  document.querySelector<HTMLInputElement>('input[value="overwrite"]')!.click();
  await nextTick();
  vi.mocked(api.executeInTransaction).mockRejectedValueOnce(new Error("transaction failed"));
  await confirm();
  await vi.waitFor(() => expect(toast).toHaveBeenCalledWith("transaction failed", 6000));
  expect(api.executeInTransaction).toHaveBeenCalledOnce();
  expect(vi.mocked(api.executeInTransaction).mock.calls[0]![2]).toEqual(["DELETE FROM `orders`", "INSERT INTO `orders` (`id`, `buyer`) VALUES (101, 17)"]);
  expect(api.executeQuery).not.toHaveBeenCalled();
});

it("applies a type override only to the second mapped id after hidden columns are removed", async () => {
  const { confirm } = await setup(true, true, "postgres");
  const type = document.querySelector<HTMLSelectElement>("#transfer-type-3")!;
  type.value = "DECIMAL(38,0)";
  type.dispatchEvent(new Event("change"));
  await nextTick();
  await confirm();
  await vi.waitFor(() => expect(api.executeInTransaction).toHaveBeenCalledOnce());
  expect(vi.mocked(api.executeQuery).mock.calls[0]![2]).toBe("CREATE TABLE `orders` (`id` INTEGER, `buyer` DECIMAL(38,0))");
  expect(vi.mocked(api.executeInTransaction).mock.calls[0]![2]).toEqual(["INSERT INTO `orders` (`id`, `buyer`) VALUES (101, 17)"]);
});

it("ignores the JSON override of an excluded field before validating its values", async () => {
  const { confirm, include } = await setup(true, false, "postgres");
  include[2]!.click();
  await nextTick();
  const type = document.querySelector<HTMLSelectElement>("#transfer-type-3")!;
  type.value = "JSON";
  type.dispatchEvent(new Event("change"));
  await nextTick();
  expect(type.value).toBe("JSON");
  include[2]!.click();
  await nextTick();
  expect(document.querySelector("#transfer-type-3")).toBeNull();
  await confirm();
  await vi.waitFor(() => expect(api.executeInTransaction).toHaveBeenCalledOnce());
  expect(vi.mocked(api.executeQuery).mock.calls[0]![2]).not.toContain("JSON");
});
