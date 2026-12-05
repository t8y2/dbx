// @vitest-environment happy-dom
import { createApp, h, nextTick, reactive, type App } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import { afterEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ executeQuery: vi.fn() }));
vi.mock("@/lib/backend/api", () => api);
const clipboard = vi.hoisted(() => ({ copyToClipboard: vi.fn() }));
vi.mock("@/lib/common/clipboard", () => clipboard);
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/lib/sql/sqlHighlighter", () => ({ createShikiSqlHighlighter: async () => (content: string) => `<span>${content}</span>` }));

import DatabaseDdlDialog from "@/components/objects/DatabaseDdlDialog.vue";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";

const mountedApps: App<Element>[] = [];
const wait = async () => {
  for (let i = 0; i < 4; i += 1) {
    await nextTick();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
};
const button = (label: string) => [...document.body.querySelectorAll("button")].find((el) => el.textContent?.includes(label)) as HTMLButtonElement | undefined;

async function mountDialog() {
  const pinia = createPinia();
  setActivePinia(pinia);
  const connectionStore = useConnectionStore();
  connectionStore.connections = [{ id: "c1", name: "MySQL", db_type: "mysql", host: "localhost", port: 3306, username: "root", password: "" }] as never;
  vi.spyOn(connectionStore, "ensureConnected").mockResolvedValue(undefined as never);
  const state = reactive({ open: true });
  const app = createApp({
    render: () => h(DatabaseDdlDialog, { open: state.open, "onUpdate:open": (value: boolean) => (state.open = value), connectionId: "c1", database: "shop", databaseType: "mysql" }),
  });
  app.use(pinia);
  app.use(createI18n({ legacy: false, locale: "en", messages: { en: {} }, missingWarn: false, fallbackWarn: false }));
  const container = document.createElement("div");
  document.body.appendChild(container);
  app.mount(container);
  mountedApps.push(app);
  await wait();
  return { state };
}

describe("DatabaseDdlDialog", () => {
  afterEach(() => {
    for (const app of mountedApps.splice(0)) app.unmount();
    document.body.innerHTML = "";
    vi.resetAllMocks();
  });

  it("loads and shows the CREATE statement read-only, and reloads on refresh", async () => {
    api.executeQuery.mockResolvedValue({ columns: ["Database", "Create Database"], rows: [["shop", "CREATE DATABASE `shop`"]] });
    await mountDialog();

    expect(document.body.querySelector('[data-testid="database-ddl"]')?.textContent).toBe("CREATE DATABASE `shop`;");
    expect(document.body.querySelector("textarea, input[type=text]")).toBeNull();
    expect(api.executeQuery).toHaveBeenCalledTimes(1);

    api.executeQuery.mockResolvedValue({ columns: ["Database", "Create Database"], rows: [["shop", "CREATE DATABASE `shop` CHARSET utf8mb4"]] });
    button("structureEditor.refresh")!.click();
    await wait();
    expect(api.executeQuery).toHaveBeenCalledTimes(2);
    expect(document.body.querySelector('[data-testid="database-ddl"]')?.textContent).toBe("CREATE DATABASE `shop` CHARSET utf8mb4;");
  });

  it("copies the statement", async () => {
    api.executeQuery.mockResolvedValue({ columns: ["Database", "Create Database"], rows: [["shop", "CREATE DATABASE `shop`"]] });
    await mountDialog();
    button("grid.copyDdl")!.click();
    await wait();
    expect(clipboard.copyToClipboard).toHaveBeenCalledWith("CREATE DATABASE `shop`;");
  });

  it("opens the statement in a new tab without touching an existing tab with the same title", async () => {
    api.executeQuery.mockResolvedValue({ columns: ["Database", "Create Database"], rows: [["shop", "CREATE DATABASE `shop`"]] });
    const { state } = await mountDialog();
    const queryStore = useQueryStore();
    const title = "shop - contextMenu.viewDdl";
    const existingId = queryStore.createTab("c1", "shop", title, "query", undefined, "SELECT my_own_work;", undefined, { forceNew: true });
    const tabsBefore = queryStore.tabs.length;

    button("contextMenu.openDdlInNewTab")!.click();
    await wait();

    expect(queryStore.tabs.length).toBe(tabsBefore + 1);
    expect(queryStore.tabs.find((tab) => tab.id === existingId)?.sql).toBe("SELECT my_own_work;");
    const ddlTab = queryStore.tabs.at(-1)!;
    expect(ddlTab.sql).toBe("CREATE DATABASE `shop`;");
    expect(ddlTab.originalSql).toBe(ddlTab.sql);
    expect(queryStore.isTabDirty(ddlTab)).toBe(false);
    expect(state.open).toBe(false);
  });

  it("shows the error instead of the statement when loading fails", async () => {
    api.executeQuery.mockRejectedValue(new Error("access denied"));
    await mountDialog();
    expect(document.body.querySelector('[role="alert"]')?.textContent).toContain("access denied");
    expect(document.body.querySelector('[data-testid="database-ddl"]')).toBeNull();
    expect(button("grid.copyDdl")!.disabled).toBe(true);
    expect(button("contextMenu.openDdlInNewTab")!.disabled).toBe(true);
  });
});
