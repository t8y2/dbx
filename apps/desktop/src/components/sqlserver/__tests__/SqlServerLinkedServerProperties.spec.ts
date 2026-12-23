// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { createApp, h, nextTick, ref, type App } from "vue";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { useQueryStore } from "@/stores/queryStore";
import type { SqlServerLinkedServerProperties } from "@/types/sqlServerServerObjects";

const mocks = vi.hoisted(() => ({ properties: vi.fn(), executeQuery: vi.fn() }));
vi.mock("@/lib/backend/api", async (load) => ({ ...(await load<typeof import("@/lib/backend/api")>()), getSqlServerLinkedServerProperties: mocks.properties, executeQuery: mocks.executeQuery }));

import SqlServerLinkedServerDialog from "../SqlServerLinkedServerDialog.vue";

const t = i18n.global.t;
const open = ref(true);
const server = ref<string>();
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

const all = <T extends HTMLElement>(selector: string) => [...document.querySelectorAll<T>(selector)];
const field = (name: string) => document.querySelector<HTMLInputElement>(`[data-field="${name}"]`)!;
const script = () => document.querySelector<HTMLButtonElement>('[data-action="script"]')!;
const notice = (name: string) => document.querySelector(`[data-notice="${name}"]`);

async function show(value: SqlServerLinkedServerProperties | null) {
  mocks.properties.mockResolvedValue(value);
  server.value = "SRV";
  open.value = true;
  await vi.waitFor(() => expect(field("name") ?? document.querySelector("[role=alert]")).toBeTruthy());
}

beforeEach(() => {
  vi.resetAllMocks();
  open.value = false;
  const pinia = createPinia();
  setActivePinia(pinia);
  vi.spyOn(useQueryStore(), "createTab").mockImplementation(createTab);
  app = createApp({ render: () => h(SqlServerLinkedServerDialog, { connectionId: "c", server: server.value, open: open.value, "onUpdate:open": (value: boolean) => (open.value = value) }) })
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
  expect([field("name").value, field("provider").value, field("dataSource").value, field("queryTimeout").value]).toEqual(["SRV", "MSOLEDBSQL", "db01", "30"]);
  expect(field("rpcOut").checked).toBe(true);
  expect(all("[data-mapping]").map((row) => [...row.querySelectorAll("input")].map((input) => (input.type === "checkbox" ? input.checked : input.value)))).toEqual([
    ["app", false, "remote_app"],
    ["DOM\\ann", true, ""],
  ]);
  expect(document.querySelector<HTMLInputElement>("input[value=specified]")!.checked).toBe(true);
  expect(field("remoteLogin").value).toBe("guest");
  expect(all<HTMLInputElement>("form input").filter((input) => !input.readOnly && !input.disabled)).toEqual([]);
  expect(document.querySelector('[data-action="submit"]')).toBeNull();
  document.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
  expect(mocks.executeQuery).not.toHaveBeenCalled();
});

it("never shows a password and says that it cannot be read", async () => {
  await show(properties());
  expect(field("remotePassword").value).toBe("");
  expect(field("remotePassword").placeholder).toBe(t("tree.linkedServer.passwordUnreadable"));
  const [mapped, impersonated] = all("[data-mapping]").map((row) => row.textContent);
  expect(mapped).toContain(t("tree.linkedServer.passwordUnreadable"));
  expect(impersonated).not.toContain(t("tree.linkedServer.passwordUnreadable"));
  expect(field("providerString").value).toBe("Encrypt=no;PWD=******");
});

it("scripts the server with masked passwords", async () => {
  await show(properties());
  script().click();
  await nextTick();
  const [connectionId, database, title, , , sql] = createTab.mock.calls[0];
  expect([connectionId, database, title]).toEqual(["c", "master", t("tree.linkedServer.propertiesTitle")]);
  expect(sql).toContain("@rmtuser = N'remote_app', @rmtpassword = N'******'");
  expect(sql).toContain("PWD=******");
  expect(sql).not.toContain("hunter2");
  expect(open.value).toBe(false);
});

it("tells no mappings apart from mappings that cannot be seen", async () => {
  await show(properties({ logins: [], default_login: null }));
  expect(notice("no-mappings")).toBeTruthy();
  expect(notice("mappings")).toBeNull();
  expect(document.querySelector<HTMLInputElement>("input[value=not_made]")!.checked).toBe(true);
  open.value = false;
  await nextTick();

  await show(properties({ logins: [], default_login: null, can_view_all_logins: false }));
  expect(notice("no-mappings")).toBeNull();
  expect(notice("mappings")).toBeTruthy();
  expect(notice("other-logins")).toBeTruthy();
  expect(all("input[value=not_made]")).toEqual([]);
  expect(script().disabled).toBe(true);
});

it("explains a provider string that needs a permission", async () => {
  await show(properties({ provider_string: null, can_view_provider_string: false }));
  expect(field("providerString").placeholder).toBe(t("tree.linkedServer.providerStringUnreadable"));
  expect(script().disabled).toBe(true);
});

it("shows only the error when the server is gone or reading fails", async () => {
  await show(null);
  expect(document.querySelector("[role=alert]")!.textContent).toBe(t("tree.linkedServer.notFound"));
  expect(all("form input")).toEqual([]);
  expect(script().disabled).toBe(true);
  open.value = false;
  await nextTick();

  mocks.properties.mockRejectedValue(new Error("connection lost"));
  open.value = true;
  await vi.waitFor(() => expect(document.querySelector("[role=alert]")?.textContent).toContain("connection lost"));
  expect(all("form input")).toEqual([]);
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
  expect(field("name").value).toBe("SRV");
});

it("starts with an empty form when creating after viewing properties", async () => {
  await show(properties());
  open.value = false;
  await nextTick();
  server.value = undefined;
  open.value = true;
  await vi.waitFor(() => expect(field("name")).toBeTruthy());
  expect([field("name").value, field("name").readOnly]).toEqual(["", false]);
  expect(document.querySelector('[data-action="submit"]')).toBeTruthy();
});
