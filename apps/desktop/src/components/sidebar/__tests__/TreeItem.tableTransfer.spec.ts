// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { createApp, h, nextTick } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import i18n from "@/i18n";
import { createSidebarTreeRuntime, sidebarTreeRuntimeKey } from "@/lib/sidebar/sidebarTreeRuntime";
import { tableVGroupDropTargetNodeId } from "@/lib/sidebar/sidebarTableVGroupDrag";
import { useConnectionStore } from "@/stores/connectionStore";
import type { TreeNode } from "@/types/database";
import TreeItem from "../TreeItem.vue";

async function mountTree() {
  const pinia = createPinia();
  const store = useConnectionStore(pinia);
  store.connections = ["a", "b"].map((id) => ({ id, name: id, db_type: "mysql", host: "localhost", port: 3306, username: "", password: "" }));
  const first: TreeNode = { id: "orders", type: "table", label: "orders", connectionId: "a", database: "sales" };
  const second = { ...first, id: "lines", label: "order lines" };
  const target: TreeNode = { id: "archive", type: "database", label: "archive", database: "archive", connectionId: "a" };
  store.treeNodes = [first, second, target];
  store.selectedTreeNodeIds = [second.id, first.id];
  const host = document.body.appendChild(document.createElement("div"));
  const runtime = createSidebarTreeRuntime();
  const app = createApp(() => h(TooltipProvider, null, () => store.treeNodes.map((node) => h(TreeItem, { key: node.id, node, depth: 1 }))));
  app.use(pinia).use(i18n).provide(sidebarTreeRuntimeKey, runtime).mount(host);
  await nextTick();
  const row = host.querySelector<HTMLElement>('[data-node-id="orders"]')!;
  const destination = host.querySelector<HTMLElement>('[data-node-id="archive"]')!;
  const hit = vi.fn<() => Element | null>(() => destination);
  Object.defineProperties(document, {
    elementsFromPoint: { value: () => [hit()].filter(Boolean), configurable: true },
    elementFromPoint: { value: hit, configurable: true },
  });
  function start() {
    row.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, buttons: 1, clientX: 10, clientY: 5 }));
    document.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, buttons: 1, clientX: 20, clientY: 75 }));
  }
  function release() {
    document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0, clientX: 20, clientY: 75 }));
  }
  onTestFinished(() => {
    app.unmount();
    runtime.dispose();
    host.remove();
    Reflect.deleteProperty(document, "elementsFromPoint");
    Reflect.deleteProperty(document, "elementFromPoint");
    vi.restoreAllMocks();
  });
  return { store, start, release, hit, target: store.treeNodes[2]! };
}

it("prefills the cross-database transfer wizard with the exact selected tables and preserves the clipboard", async () => {
  const { store, start, release } = await mountTree();
  const clipboard = { kind: "table-copy" as const, tables: [{ connectionId: "a", database: "sales", tableName: "unrelated" }] };
  store.treeClipboard = clipboard;
  start();
  expect(store.transferSource).toBeNull();
  expect(tableVGroupDropTargetNodeId.value).toBe("archive");
  release();
  expect(store.transferSource).toMatchObject({ connectionId: "a", database: "sales", tables: ["orders", "order lines"], targetConnectionId: "a", targetDatabase: "archive" });
  expect(store.treeClipboard).toEqual(clipboard);
  expect(tableVGroupDropTargetNodeId.value).toBeNull();
});

it("distinguishes identically named databases on different connections", async () => {
  const { store, target, start, release } = await mountTree();
  target.connectionId = "b";
  target.database = "sales";
  store.selectedTreeNodeIds = ["orders"];
  start();
  release();
  expect(store.transferSource).toMatchObject({ connectionId: "a", database: "sales", tables: ["orders"], targetConnectionId: "b", targetDatabase: "sales" });
});
