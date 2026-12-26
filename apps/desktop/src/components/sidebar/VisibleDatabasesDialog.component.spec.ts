// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { TooltipProvider } from "reka-ui";
import { createApp, h, nextTick } from "vue";
import { createI18n } from "vue-i18n";
import { expect, it, vi } from "vitest";
import ConnectionDialog from "@/components/connection/ConnectionDialog.vue";
import en from "@/i18n/locales/en";
import * as api from "@/lib/backend/api";
import { useConnectionStore } from "@/stores/connectionStore";
import type { ConnectionConfig } from "@/types/database";
import VisibleDatabasesDialog from "./VisibleDatabasesDialog.vue";

vi.mock("vue-virtual-scroller", () => ({ RecycleScroller: { props: ["items"], template: '<div><slot v-for="item in items" :key="item" :item="item" :active="true" /></div>' } }));

const config: ConnectionConfig = {
  id: "test",
  name: "MySQL",
  db_type: "mysql",
  host: "localhost",
  port: 3306,
  username: "test",
  password: "",
  visible_database_patterns: ["my%"],
};

it.each(["sidebar", "connection editor"])("%s hides system databases matched by a wildcard from both lists and searches", async (entry) => {
  const pinia = createPinia();
  const store = useConnectionStore(pinia);
  vi.spyOn(store, "getConfig").mockReturnValue(config);
  vi.spyOn(store, "ensureConnected").mockResolvedValue(undefined);
  vi.spyOn(api, "connectDb").mockResolvedValue(config.id);
  vi.spyOn(api, "disconnectDb").mockResolvedValue(undefined);
  vi.spyOn(api, "listenAgentInstallProgress").mockResolvedValue(() => {});
  vi.spyOn(api, "loadTunnelProfiles").mockResolvedValue([]);
  vi.spyOn(api, "listJdbcDrivers").mockResolvedValue([]);
  vi.spyOn(api, "listJdbcMavenBundles").mockResolvedValue([]);
  vi.spyOn(api, "listJdbcLocalBundles").mockResolvedValue([]);
  vi.spyOn(api, "listPlugins").mockResolvedValue([]);
  vi.spyOn(api, "listSshConfigHosts").mockResolvedValue([]);
  vi.spyOn(api, "listInstalledAgentsLocal").mockResolvedValue([]);
  vi.spyOn(api, "listDatabases").mockResolvedValue([{ name: "mysql" }, { name: "my_app" }, { name: "orders" }]);

  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp({
    render: () => h(TooltipProvider, null, () => (entry === "sidebar" ? h(VisibleDatabasesDialog, { open: true, connectionId: config.id, connectionName: config.name }) : h(ConnectionDialog, { open: true, editConfig: config }))),
  });
  const i18n = createI18n({ legacy: false, locale: "en", messages: { en } });
  app.use(pinia).use(i18n);
  try {
    app.mount(host);
    if (entry === "connection editor") {
      const summary = i18n.global.t("visibleDatabases.selectedCount", { selected: 2, total: 3 });
      const picker = await vi.waitFor(() => {
        const button = [...document.querySelectorAll("button")].find((el) => el.textContent?.trim() === summary);
        expect(button?.disabled).toBe(false);
        return button!;
      });
      picker.click();
    }
    const pane = (side: string) => document.querySelector<HTMLElement>(`[data-visible-transfer-side="${side}"]`)!;
    const rows = (side: string) => [...pane(side).querySelectorAll("[data-visible-transfer-row]")].map((row) => row.getAttribute("data-visible-transfer-row"));
    await vi.waitFor(() => expect(pane("selected")).toBeTruthy());
    const toggle = [...document.querySelectorAll("label")].find((label) => label.textContent?.trim() === en.visibleDatabases.showSystemDatabases)!.querySelector("input")!;
    toggle.click();
    await nextTick();
    expect(rows("selected")).toContain("mysql");
    expect(rows("selected")).toContain("my_app");
    toggle.click();
    await nextTick();
    expect(rows("available")).toEqual(["orders"]);
    expect(rows("selected")).toEqual(["my_app"]);
    expect(document.querySelector("[data-visible-transfer-summary]")?.textContent).toContain(i18n.global.t("visibleDatabases.transfer.visibleCount", { count: 2 }));

    for (const side of ["available", "selected"]) {
      const search = pane(side).querySelector<HTMLInputElement>('input:not([type="checkbox"])')!;
      for (const query of ["mysql", "my%"]) {
        search.value = query;
        search.dispatchEvent(new Event("input", { bubbles: true }));
        await nextTick();
        expect(rows(side)).toEqual(query === "my%" && side === "selected" ? ["my_app"] : []);
      }
    }
  } finally {
    app.unmount();
    host.remove();
    vi.restoreAllMocks();
  }
});
