// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { createApp, nextTick } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import { useConnectionStore } from "@/stores/connectionStore";
import ProductionScopeOverview from "./ProductionScopeOverview.vue";

it("summarizes connection and database protection without connecting or exposing credentials", async () => {
  const pinia = createPinia();
  const store = useConnectionStore(pinia);
  const connect = vi.spyOn(store, "ensureConnected");
  const base = { host: "internal.invalid", port: 3306, username: "demo-user", password: "placeholder", db_type: "mysql" as const };
  store.connections = [
    { ...base, id: "a", name: "billing", is_production: true, production_databases: ["previous"] },
    { ...base, id: "b", name: "orders", production_databases: ["LIVE", "live", "archive", " "] },
    { ...base, id: "c", name: "configuration", db_type: "nacos", production_databases: ["", "public", "Tenant"] },
    { ...base, id: "d", name: "development" },
  ];
  store.sidebarLayout = { groups: [{ id: "g", name: "east", collapsed: true }], order: [{ type: "group", id: "g", children: [{ type: "connection", id: "b" }] }] };
  const app = createApp(ProductionScopeOverview);
  const host = document.body.appendChild(document.createElement("div"));
  app.use(pinia).use(i18n).mount(host);
  onTestFinished(() => {
    app.unmount();
    host.remove();
    vi.restoreAllMocks();
  });
  const rows = () => [...host.querySelectorAll("li")].map((row) => row.textContent);
  expect(rows()).toHaveLength(3);
  expect(rows()[0]).toContain(i18n.global.t("production.allDatabases"));
  expect(rows()[1]).toContain("east / orders");
  expect(rows()[1]).toContain("(2)");
  expect(rows()[2]).toContain("public, Tenant");
  expect(host.textContent).not.toMatch(/previous|development|internal.invalid|demo-user|placeholder/);
  const input = host.querySelector("input")!;
  for (const term of ["east", "ARCHIVE", "orders"]) {
    input.value = term;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
    expect(rows()).toEqual([expect.stringContaining("billing"), expect.stringContaining("east / orders")]);
  }
  store.connections[3]!.production_databases = ["orders"];
  await nextTick();
  expect(rows()).toHaveLength(3);
  expect(rows()[2]).toContain("development");
  store.connections[3]!.production_databases = [];
  store.connections[1]!.production_databases = [];
  await nextTick();
  expect(rows()).toEqual([expect.stringContaining("billing")]);
  input.value = "notConfigured";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await nextTick();
  expect(rows()).toEqual([expect.stringContaining("billing")]);
  expect(host.textContent).toContain(i18n.global.t("production.wholeConnectionFilter"));
  store.connections[0]!.is_production = false;
  await nextTick();
  expect(rows()).toHaveLength(0);
  expect(connect).not.toHaveBeenCalled();
});
