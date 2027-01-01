// @vitest-environment happy-dom
import { createApp, nextTick } from "vue";
import { createI18n } from "vue-i18n";
import { afterEach, expect, it, vi } from "vitest";
import en from "@/i18n/locales/en";
import type { ConnectionConfig } from "@/types/database";
import type { McpAccessPolicy } from "@/types/mcpCatalog";
import McpAccessTree from "./McpAccessTree.vue";

let unmount: () => void;
afterEach(() => {
  unmount();
  vi.unstubAllGlobals();
});

function mount(desktop: boolean) {
  if (desktop) vi.stubGlobal("__TAURI_INTERNALS__", {});
  const root = document.createElement("div");
  const accessPolicy: McpAccessPolicy = { version: 2, defaultAccess: "read", rules: [] };
  const save = vi.fn(async () => accessPolicy);
  const list = vi.fn(async () => ({ values: [] }));
  const app = createApp(McpAccessTree, {
    policy: { readOnly: true, allowDangerousSql: false, allowedConnectionIds: null, allowedGroupIds: [], connectionPolicies: [], groupPolicies: [] },
    connections: ["zookeeper", "nacos"].map((db_type) => ({ id: db_type, name: db_type, db_type }) as ConnectionConfig),
    layout: { groups: [], order: [] },
    accessPolicy,
    savePluginScope: save,
    listPluginScopes: list,
  });
  app.use(createI18n({ legacy: false, locale: "en", messages: { en } }));
  app.mount(root);
  unmount = () => app.unmount();
  return { root, save, list };
}

it("grants only an exact ZooKeeper path, without discovery or an All selector", async () => {
  const { root, save, list } = mount(true);
  expect(root.querySelector('[data-mcp-plugin-scope-mode="nacos"]')).not.toBeNull();
  expect(root.querySelector('[data-mcp-access-pick-databases="zookeeper"]')).toBeNull();
  const editor = root.querySelector('[data-mcp-plugin-scope="zookeeper"]')!;
  expect(editor.querySelector("[data-mcp-plugin-scope-mode], [data-mcp-plugin-scope-list]")).toBeNull();
  const input = editor.querySelector("input")!;
  const add = editor.querySelector<HTMLButtonElement>("[data-mcp-plugin-scope-add]")!;
  for (const path of ["", "app", "/app ", "/app/", "/a//b", "/a/../b", "/a b/配置"]) {
    input.value = path;
    input.dispatchEvent(new Event("input"));
    await nextTick();
    add.click();
    await nextTick();
  }
  expect(save).toHaveBeenCalledTimes(1);
  expect(save).toHaveBeenCalledWith("zookeeper", "path", "/a b/配置", { visible: true }, "selected");
  expect(list).not.toHaveBeenCalled();
});

it("does not offer ZooKeeper grants in Web settings", () => {
  const { root } = mount(false);
  expect(root.querySelector('[data-mcp-plugin-scope="zookeeper"]')).toBeNull();
  expect(root.querySelector('[data-mcp-plugin-scope="nacos"]')).not.toBeNull();
});
