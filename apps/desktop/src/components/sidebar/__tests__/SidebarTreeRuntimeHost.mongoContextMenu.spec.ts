// @vitest-environment happy-dom
import { createApp, defineComponent, h, nextTick, ref, type App } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { ContextMenuItem } from "@/components/ui/CustomContextMenu.vue";
import type { TreeNode } from "@/types/database";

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

async function mountHost(readOnly = false) {
  const pinia = createPinia();
  setActivePinia(pinia);
  useConnectionStore().connections = [{ id: "sample", name: "Sample", db_type: "mongodb", driver_profile: "mongodb", host: "localhost", port: 27017, username: "", password: "", read_only: readOnly }];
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

describe("MongoDB sidebar create-collection menu", () => {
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
});
