// @vitest-environment happy-dom
import { createApp, defineComponent, h, nextTick, ref, type App } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { ContextMenuItem } from "@/components/ui/CustomContextMenu.vue";
import type { SidebarLayout, TreeNode } from "@/types/database";

vi.mock("@/lib/backend/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/backend/api")>();
  return { ...actual, listPlugins: vi.fn().mockResolvedValue([]) };
});

vi.mock("@/lib/common/clipboard", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/common/clipboard")>();
  return { ...actual, copyToClipboard: vi.fn().mockResolvedValue(true) };
});

import SidebarTreeRuntimeHost from "@/components/sidebar/SidebarTreeRuntimeHost.vue";
import { useConnectionStore } from "@/stores/connectionStore";
import { buildSidebarMenuLayout } from "@/lib/sidebar/sidebarMenuLayout";
import { copyToClipboard } from "@/lib/common/clipboard";

const mysqlConnection = {
  id: "conn-mysql",
  name: "MySQL Test",
  db_type: "mysql",
  driver_profile: "mysql",
  host: "localhost",
  port: 3306,
  username: "root",
  password: "",
};

function connectionNode(id: string, label: string): TreeNode {
  return { id, label, type: "connection", connectionId: id };
}

const groupedLayout: SidebarLayout = {
  groups: [
    { id: "g1", name: "Prod", collapsed: false },
    { id: "g2", name: "Orders", collapsed: false },
  ],
  order: [{ type: "group", id: "g1", children: [{ type: "group", id: "g2", children: [{ type: "connection", id: "conn-mysql" }] }] }],
};

const ungroupedLayout: SidebarLayout = {
  groups: [],
  order: [{ type: "connection", id: "conn-mysql" }],
};

const mountedApps: App<Element>[] = [];

async function flush(): Promise<void> {
  await nextTick();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await nextTick();
}

async function mountHost(node: TreeNode, layout: SidebarLayout, connections = [mysqlConnection]) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const connectionStore = useConnectionStore();
  connectionStore.connections = connections;
  connectionStore.sidebarLayout = layout;

  const host = ref<InstanceType<typeof SidebarTreeRuntimeHost> | null>(null);
  const root = defineComponent({ setup: () => () => h(SidebarTreeRuntimeHost, { ref: host, node, depth: 0 }) });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const app = createApp(root);
  app.use(pinia);
  app.use(i18n);
  app.mount(container);
  mountedApps.push(app);
  await flush();
  return host.value as unknown as { buildContextMenu(node: TreeNode): ContextMenuItem[] };
}

function copyNameMenu(items: ContextMenuItem[]): ContextMenuItem | undefined {
  return items.find((item) => item.sidebarActionId === "contextMenu.copyName");
}

function childIds(menu: ContextMenuItem | undefined): Array<string | undefined> | undefined {
  return menu?.children?.map((child) => child.sidebarActionId);
}

function child(menu: ContextMenuItem | undefined, actionId: string): ContextMenuItem | undefined {
  return menu?.children?.find((item) => item.sidebarActionId === actionId);
}

async function invokeCopy(item: ContextMenuItem | undefined): Promise<string> {
  expect(item?.action).toBeTypeOf("function");
  await item?.action?.();
  const calls = vi.mocked(copyToClipboard).mock.calls;
  return String(calls.at(-1)?.[0]);
}

describe("SidebarTreeRuntimeHost connection copy menu (#16161)", () => {
  beforeEach(() => {
    vi.mocked(copyToClipboard).mockClear();
  });

  afterEach(() => {
    for (const app of mountedApps.splice(0)) app.unmount();
    document.body.innerHTML = "";
    vi.clearAllMocks();
  });

  it("offers Name, Full Path and Connection ID for a grouped connection", async () => {
    const node = connectionNode("conn-mysql", "MySQL Test");
    const host = await mountHost(node, groupedLayout);

    const menu = copyNameMenu(host.buildContextMenu(node));
    expect(childIds(menu)).toEqual(["contextMenu.name", "contextMenu.fullPath", "contextMenu.copyConnectionId"]);
    expect(child(menu, "contextMenu.fullPath")?.label).toBe(i18n.global.t("contextMenu.fullPath"));
    expect(child(menu, "contextMenu.copyConnectionId")?.label).toBe(i18n.global.t("contextMenu.copyConnectionId"));

    expect(await invokeCopy(child(menu, "contextMenu.fullPath"))).toBe("Prod / Orders / MySQL Test");
    expect(await invokeCopy(child(menu, "contextMenu.copyConnectionId"))).toBe("conn-mysql");
    // Existing Copy Name behavior is untouched.
    expect(await invokeCopy(child(menu, "contextMenu.name"))).toBe("MySQL Test");
    // The submenu parent cannot render a keycap, so the plain copy child keeps the hint.
    expect(child(menu, "contextMenu.name")?.shortcut).toBeTruthy();
  });

  it("hides Full Path for an ungrouped connection but keeps Connection ID", async () => {
    const node = connectionNode("conn-mysql", "MySQL Test");
    const host = await mountHost(node, ungroupedLayout);

    const menu = copyNameMenu(host.buildContextMenu(node));
    expect(childIds(menu)).toEqual(["contextMenu.name", "contextMenu.copyConnectionId"]);
    expect(await invokeCopy(child(menu, "contextMenu.copyConnectionId"))).toBe("conn-mysql");
  });

  it("copies one line per selected connection for both new actions", async () => {
    const first = connectionNode("conn-a", "Alpha");
    const second = connectionNode("conn-b", "Beta");
    const connections = [
      { ...mysqlConnection, id: "conn-a", name: "Alpha" },
      { ...mysqlConnection, id: "conn-b", name: "Beta" },
    ];
    const layout: SidebarLayout = {
      groups: [{ id: "g1", name: "Prod", collapsed: false }],
      order: [
        {
          type: "group",
          id: "g1",
          children: [
            { type: "connection", id: "conn-a" },
            { type: "connection", id: "conn-b" },
          ],
        },
      ],
    };
    const host = await mountHost(first, layout, connections);
    const store = useConnectionStore();
    store.treeNodes = [first, second];
    store.selectedTreeNodeId = first.id;
    store.selectedTreeNodeIds = [first.id, second.id];

    const menu = copyNameMenu(host.buildContextMenu(first));
    expect(await invokeCopy(child(menu, "contextMenu.copyConnectionId"))).toBe("conn-a\nconn-b");
    expect(await invokeCopy(child(menu, "contextMenu.fullPath"))).toBe("Prod / Alpha\nProd / Beta");
  });

  it("flattens the new children into the Copy group in the grouped layout", async () => {
    const node = connectionNode("conn-mysql", "MySQL Test");
    const host = await mountHost(node, groupedLayout);
    const raw = host.buildContextMenu(node);
    const grouped = buildSidebarMenuLayout(raw, "connection", "grouped", [], (key: string) => i18n.global.t(key));
    // Children inherit the parent's Copy group through flattenMenuItem.
    const copyGroupLabels = grouped.find((item) => item.sidebarActionId === "group.copy")?.children?.map((childItem) => childItem.label);
    expect(copyGroupLabels).toContain(`${i18n.global.t("contextMenu.copyName")} · ${i18n.global.t("contextMenu.copyConnectionId")}`);
    expect(copyGroupLabels).toContain(`${i18n.global.t("contextMenu.copyName")} · ${i18n.global.t("contextMenu.fullPath")}`);
    expect(copyGroupLabels).toContain(`${i18n.global.t("contextMenu.copyName")} · ${i18n.global.t("contextMenu.name")}`);
  });

  it("declares contextMenu.copyConnectionId in every locale source, anchored after fullPath", () => {
    const locales = ["az", "en", "es", "fr", "id", "it", "ja", "ko", "pl", "pt-BR", "ru", "th", "tr", "zh-CN", "zh-TW"];
    // `import.meta.url` resolves oddly under this suite's happy-dom transform, so
    // anchor on the repo root (vitest's cwd) like the file-scanning app-tests do.
    const localesDir = resolve(process.cwd(), "apps/desktop/src/i18n/locales");
    for (const locale of locales) {
      const source = readFileSync(join(localesDir, `${locale}.ts`), "utf8");
      // Source-level assertion: the en fallback is deep-merged at import time, so an
      // imported module cannot prove the locale file itself declares the key.
      const value = source.match(/^\s*fullPath:.*\n\s*copyConnectionId:\s*"((?:[^"\\]|\\.)*)",\s*$/m)?.[1];
      expect(value, locale).toBeTruthy();
    }
    expect(i18n.global.t("contextMenu.copyConnectionId")).toBe("Connection ID");
  });
});
