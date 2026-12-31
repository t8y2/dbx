// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { createApp, h, nextTick, type App } from "vue";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import i18n from "@/i18n";
import * as api from "@/lib/backend/api";
import { loadTimeoutInheritanceBackup } from "@/lib/connection/timeoutInheritanceBackup";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSettingsStore } from "@/stores/settingsStore";
import type { ConnectionConfig } from "@/types/database";
import ConnectionDialog from "./ConnectionDialog.vue";

vi.mock("@/lib/backend/api", () => ({
  loadEditorSettings: vi.fn().mockResolvedValue(null),
  saveEditorSettings: vi.fn().mockResolvedValue(undefined),
  saveConnections: vi.fn().mockResolvedValue(undefined),
  testConnectionWithInfo: vi.fn().mockResolvedValue({ message: "ok" }),
  connectionParameters: vi.fn().mockResolvedValue({ available: true, parameters: [] }),
  listenAgentInstallProgress: vi.fn(async () => () => {}),
  listPlugins: vi.fn().mockResolvedValue([]),
  listInstalledAgentsLocal: vi.fn().mockResolvedValue([]),
  listJdbcDrivers: vi.fn().mockResolvedValue([]),
  listJdbcMavenBundles: vi.fn().mockResolvedValue([]),
  listJdbcLocalBundles: vi.fn().mockResolvedValue([]),
  listSshConfigHosts: vi.fn().mockResolvedValue([]),
  loadTunnelProfiles: vi.fn().mockResolvedValue([]),
  loadSchemaCache: vi.fn().mockResolvedValue(null),
  deleteSchemaCachePrefix: vi.fn().mockResolvedValue(undefined),
  saveSidebarLayout: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/stores/queryStore", () => ({ useQueryStore: () => ({ syncTabsDatabaseForConnectionEdit: vi.fn(), rebindDetachedTabs: () => 0 }) }));

let app: App | undefined;

beforeEach(async () => {
  setActivePinia(createPinia());
  const settings = useSettingsStore();
  await settings.initEditorSettings();
  settings.applySharedEditorSettings({ ...settings.editorSettings, globalConnectTimeoutSecs: 10, globalQueryTimeoutSecs: 30, connectTimeoutInheritConnectionIds: ["a", "b"], queryTimeoutInheritConnectionIds: ["a", "b"] });
  const base = { db_type: "mysql", host: "db.invalid", port: 3306, username: "demo", password: "", connect_timeout_inherit: true, query_timeout_inherit: true, connect_timeout_secs: 10, query_timeout_secs: 30 } as ConnectionConfig;
  useConnectionStore().connections = [
    { ...base, id: "a", name: "A" },
    { ...base, id: "b", name: "B" },
    { ...base, id: "c", name: "C", connect_timeout_inherit: false, query_timeout_inherit: false, connect_timeout_secs: 17, query_timeout_secs: 0 },
  ];
});

afterEach(() => {
  app?.unmount();
  app = undefined;
  document.body.replaceChildren();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

function receiveSettings() {
  const settings = useSettingsStore();
  settings.applySharedEditorSettings({ ...settings.editorSettings, globalConnectTimeoutSecs: 23, globalQueryTimeoutSecs: 77 });
}

function button(key: string) {
  return Array.from(document.querySelectorAll("button")).find((item) => item.textContent?.trim() === i18n.global.t(key))!;
}

it.each([undefined, 44, 0])("tests and saves with received defaults and a pending query timeout of %s", async (edited) => {
  const store = useConnectionStore();
  const onOpenChange = vi.fn();
  app = createApp({ render: () => h(TooltipProvider, null, () => h(ConnectionDialog, { open: true, "onUpdate:open": onOpenChange, editConfig: store.getConfig("a"), initialTab: "advanced" })) });
  app.use(i18n);
  app.mount(document.createElement("div"));
  const query = () => document.getElementById("query-timeout-global")?.parentElement?.parentElement?.querySelector<HTMLInputElement>('input[type="number"]');
  await vi.waitFor(() => expect(query()?.value).toBe("30"));
  if (edited !== undefined) {
    query()!.value = String(edited);
    query()!.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
  }
  receiveSettings();
  await nextTick();
  const expected = { connect_timeout_secs: 23, query_timeout_secs: edited ?? 77 };
  const timer = vi.spyOn(globalThis, "setTimeout");
  button("connection.test").click();
  await vi.waitFor(() => expect(api.testConnectionWithInfo).toHaveBeenCalledOnce());
  expect(api.testConnectionWithInfo).toHaveBeenCalledWith(expect.objectContaining(expected));
  expect(timer).toHaveBeenCalledWith(expect.any(Function), 25_000);
  expect(query()?.value).toBe(String(expected.query_timeout_secs));
  expect(api.saveEditorSettings).not.toHaveBeenCalled();
  button("connection.save").click();
  await vi.waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  expect(api.saveConnections).toHaveBeenCalled();
  expect(api.saveEditorSettings).toHaveBeenCalledTimes(edited === undefined ? 0 : 1);
  for (const [rows] of vi.mocked(api.saveConnections).mock.calls) {
    expect(rows.slice(0, 2)).toMatchObject([expected, expected]);
    expect(rows[2]).toMatchObject({ connect_timeout_secs: 17, query_timeout_secs: 0 });
  }
  expect(loadTimeoutInheritanceBackup()).toMatchObject({ connectSnapshots: { a: 23, b: 23 }, querySnapshots: { a: edited ?? 77, b: edited ?? 77 } });
});

it.each(["addConnection", "updateConnection"] as const)("refreshes inherited siblings and backup on %s without a global edit", async (operation) => {
  const store = useConnectionStore();
  receiveSettings();
  await store[operation]({ ...store.getConfig("c")!, id: operation === "addConnection" ? "d" : "c", name: "renamed" });
  expect(api.saveEditorSettings).not.toHaveBeenCalled();
  const [rows] = vi.mocked(api.saveConnections).mock.calls[0];
  expect(rows[1]).toMatchObject({ id: "b", connect_timeout_secs: 23, query_timeout_secs: 77 });
  expect(rows[rows.length - 1]).toMatchObject({ name: "renamed", connect_timeout_secs: 17, query_timeout_secs: 0 });
  expect(loadTimeoutInheritanceBackup()?.querySnapshots).toEqual({ a: 77, b: 77 });
});
