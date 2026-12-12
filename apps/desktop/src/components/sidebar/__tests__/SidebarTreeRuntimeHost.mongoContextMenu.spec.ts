// @vitest-environment happy-dom
import { createApp, defineComponent, h, nextTick, ref, type App } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { ContextMenuItem } from "@/components/ui/CustomContextMenu.vue";
import type { TreeNode } from "@/types/database";
import { buildUniversalNavigationMenu } from "@/lib/sidebar/universalMenuLayout";
import { emptyMenuCustomizationProfile } from "@/lib/sidebar/menuCustomization";

vi.mock("@/lib/backend/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/backend/api")>();
  return { ...actual, listPlugins: vi.fn().mockResolvedValue([]) };
});

import SidebarTreeRuntimeHost from "@/components/sidebar/SidebarTreeRuntimeHost.vue";
import { useConnectionStore } from "@/stores/connectionStore";

const node = (type: TreeNode["type"], label: string): TreeNode => ({ id: `sample:${type}:${label}`, type, label, connectionId: "sample", database: "app" });
const labels = (items: ContextMenuItem[]): string[] => items.flatMap((item) => [...(item.label ? [item.label] : []), ...(item.children ? labels(item.children) : [])]);
const tr = (key: string) => i18n.global.t(key);
const mountedApps: App<Element>[] = [];

async function mountHost(readOnly = false, databaseType: "mongodb" | "postgres" = "mongodb") {
  const pinia = createPinia();
  setActivePinia(pinia);
  useConnectionStore().connections = [{ id: "sample", name: "Sample", db_type: databaseType, driver_profile: databaseType, host: "localhost", port: databaseType === "mongodb" ? 27017 : 5432, username: "", password: "", read_only: readOnly }];
  const host = ref<InstanceType<typeof SidebarTreeRuntimeHost> | null>(null);
  const root = defineComponent({ setup: () => () => h(SidebarTreeRuntimeHost, { ref: host, node: node("connection", "Sample"), depth: 0 }) });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const app = createApp(root);
  app.use(pinia);
  app.use(i18n);
  app.mount(container);
  mountedApps.push(app);
  await nextTick();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await nextTick();
  return host.value as { buildContextMenu(target: TreeNode): ContextMenuItem[] };
}

describe("sidebar database context-menu actions", () => {
  afterEach(() => {
    for (const app of mountedApps.splice(0)) app.unmount();
    document.body.innerHTML = "";
  });

  it("offers create collection on a mongo database node", async () => {
    const host = await mountHost();
    expect(labels(host.buildContextMenu(node("mongo-db", "app")))).toContain(tr("contextMenu.createCollection"));
  });

  it("does not offer create collection on read-only connections", async () => {
    const host = await mountHost(true);
    expect(labels(host.buildContextMenu(node("mongo-db", "app")))).not.toContain(tr("contextMenu.createCollection"));
  });

  it("does not offer create collection on collection, redis or vector nodes", async () => {
    const host = await mountHost();
    for (const target of [node("mongo-collection", "users"), node("redis-db", "0"), node("vector-database", "default")]) {
      expect(labels(host.buildContextMenu(target)), target.type).not.toContain(tr("contextMenu.createCollection"));
    }
  });

  it.each(["postgres", "mongodb"] as const)("applies the intended database deletion placement on %s", async (databaseType) => {
    const host = await mountHost(false, databaseType);
    const target = node(databaseType === "postgres" ? "database" : "mongo-db", "app");
    const menu = buildUniversalNavigationMenu(host.buildContextMenu(target), target.type, tr, emptyMenuCustomizationProfile());
    const direct = menu.find((item) => item.sidebarActionId === "contextMenu.dropDatabase");
    if (databaseType === "mongodb") {
      expect(direct?.action).toEqual(expect.any(Function));
    } else {
      expect(direct).toBeUndefined();
      expect(menu.find((item) => item.sidebarActionId === "menu.navigation.delete")).toMatchObject({ executeFirstChild: false, children: [{ sidebarActionId: "contextMenu.dropDatabase", action: expect.any(Function) }] });
    }
  });
});
