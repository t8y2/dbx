// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { createApp, h, nextTick, ref, type App } from "vue";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { useQueryStore } from "@/stores/queryStore";
import type { SqlServerLinkedServerProperties } from "@/types/sqlServerServerObjects";

const mocks = vi.hoisted(() => ({ properties: vi.fn(), executeQuery: vi.fn() }));
vi.mock("@/lib/backend/api", async (load) => ({ ...(await load<typeof import("@/lib/backend/api")>()), getSqlServerLinkedServerProperties: mocks.properties, executeQuery: mocks.executeQuery }));

import SqlServerLinkedServerPropertiesDialog from "../SqlServerLinkedServerPropertiesDialog.vue";

const t = i18n.global.t;
const open = ref(true);
const server = ref("SRV");
const createTab = vi.fn();
let app: App;

const properties = (overrides: Partial<SqlServerLinkedServerProperties> = {}): SqlServerLinkedServerProperties => ({
  name: "SRV",
  product: "",
  provider: "MSOLEDBSQL",
  data_source: "db01",
  provider_string: "Encrypt=no;PWD=hunter2",
  can_view_provider_string: true,
  collation_compatible: false,
  data_access: true,
  rpc: false,
  rpc_out: true,
  use_remote_collation: true,
  connect_timeout: 0,
  query_timeout: 30,
  promote_rpc_transactions: true,
  logins: [
    { local_login: "app", uses_self_credential: false, remote_user: "remote_app" },
    { local_login: "DOM\\ann", uses_self_credential: true },
  ],
  default_login: { uses_self_credential: false, remote_user: "guest" },
  can_view_all_logins: true,
  ...overrides,
});

const all = (selector: string) => [...document.querySelectorAll<HTMLTableRowElement>(selector)];
const property = (name: string) => document.querySelector(`[data-property="${name}"]`)?.textContent;
const otherLogins = () => document.querySelector<HTMLElement>("[data-other-logins]")?.dataset.otherLogins;
const script = () => document.querySelector<HTMLButtonElement>('[data-action="script"]')!;
const notice = (name: string) => document.querySelector(`[data-notice="${name}"]`);

async function show(value: SqlServerLinkedServerProperties | null) {
  mocks.properties.mockResolvedValue(value);
  server.value = "SRV";
  open.value = true;
  await vi.waitFor(() => expect(property("name") ?? document.querySelector("[role=alert]")).toBeTruthy());
}

beforeEach(() => {
  vi.resetAllMocks();
  open.value = false;
  const pinia = createPinia();
  setActivePinia(pinia);
  vi.spyOn(useQueryStore(), "createTab").mockImplementation(createTab);
  app = createApp({ render: () => h(SqlServerLinkedServerPropertiesDialog, { connectionId: "c", server: server.value, open: open.value, "onUpdate:open": (value: boolean) => (open.value = value) }) })
    .use(pinia)
    .use(i18n);
  app.mount(document.body.appendChild(document.createElement("div")));
});

afterEach(() => {
  app.unmount();
  document.body.innerHTML = "";
});

it("shows every setting and lets none be changed or submitted", async () => {
  await show(properties());
  expect(mocks.properties).toHaveBeenCalledExactlyOnceWith("c", "SRV");
  expect(["name", "provider", "dataSource", "queryTimeout", "rpc", "rpcOut"].map(property)).toEqual(["SRV", "MSOLEDBSQL", "db01", "30", t("oracleSecurity.no"), t("oracleSecurity.yes")]);
  expect(all("[data-mapping]").map((row) => [row.cells[0].textContent, !!row.querySelector("[role=img]"), row.cells[2].textContent])).toEqual([
    ["app", false, "remote_app"],
    ["DOM\\ann", true, "-"],
  ]);
  expect(otherLogins()).toBe("specified");
  expect(property("remoteLogin")).toBe("guest");
  expect(all("form input, form select, form textarea")).toEqual([]);
  expect(document.querySelector('[data-action="submit"]')).toBeNull();
  document.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
  expect(mocks.executeQuery).not.toHaveBeenCalled();
});

it("never shows a password and says that it cannot be read", async () => {
  await show(properties());
  expect(property("remotePassword")).toBe(t("tree.linkedServer.passwordUnreadable"));
  const [mapped, impersonated] = all("[data-mapping]").map((row) => row.textContent);
  expect(mapped).toContain(t("tree.linkedServer.passwordUnreadable"));
  expect(impersonated).not.toContain(t("tree.linkedServer.passwordUnreadable"));
  expect(property("providerString")).toBe("Encrypt=no;PWD=******");
});

it("scripts the server with masked passwords", async () => {
  await show(properties());
  script().click();
  await nextTick();
  const [connectionId, database, title, , , sql] = createTab.mock.calls[0];
  expect([connectionId, database, title]).toEqual(["c", "master", `${t("tree.linkedServer.propertiesTitle")} - SRV`]);
  expect(sql).toContain("@rmtuser = N'remote_app', @rmtpassword = N'******'");
  expect(sql).toContain("PWD=******");
  expect(sql).not.toContain("hunter2");
  expect(open.value).toBe(false);
});

it("tells no mappings apart from mappings that cannot be seen", async () => {
  await show(properties({ logins: [], default_login: null }));
  expect(notice("no-mappings")).toBeTruthy();
  expect(notice("mappings")).toBeNull();
  expect(otherLogins()).toBe("not_made");
  open.value = false;
  await nextTick();

  await show(properties({ logins: [], default_login: null, can_view_all_logins: false }));
  expect(notice("no-mappings")).toBeNull();
  expect(notice("mappings")).toBeTruthy();
  expect(notice("other-logins")).toBeTruthy();
  expect(otherLogins()).toBeUndefined();
  expect(script().disabled).toBe(true);
});

it("explains a provider string that needs a permission", async () => {
  await show(properties({ provider_string: null, can_view_provider_string: false }));
  expect(property("providerString")).toBe(t("tree.linkedServer.providerStringUnreadable"));
  expect(script().disabled).toBe(true);
});

it("shows only the error when the server is gone or reading fails", async () => {
  await show(null);
  expect(document.querySelector("[role=alert]")!.textContent).toBe(t("tree.linkedServer.notFound"));
  expect(all("[data-property]")).toEqual([]);
  expect(script().disabled).toBe(true);
  open.value = false;
  await nextTick();

  mocks.properties.mockRejectedValue(new Error("connection lost"));
  open.value = true;
  await vi.waitFor(() => expect(document.querySelector("[role=alert]")?.textContent).toContain("connection lost"));
  expect(all("[data-property]")).toEqual([]);
});

it("ignores properties that arrive after another server was opened", async () => {
  let resolveFirst!: (value: SqlServerLinkedServerProperties) => void;
  mocks.properties.mockReturnValueOnce(new Promise((resolve) => (resolveFirst = resolve)));
  server.value = "OLD";
  open.value = true;
  await nextTick();
  open.value = false;
  await nextTick();
  await show(properties());
  resolveFirst(properties({ name: "OLD" }));
  await nextTick();
  expect(property("name")).toBe("SRV");
});
