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

it("prefills distinct table names verbatim in visible order even when their trimmed names match", async () => {
  const { store, start, release } = await mountTree();
  store.treeNodes[0]!.label = " orders ";
  store.treeNodes[1]!.label = "orders";
  start();
  release();
  expect(store.transferSource).toMatchObject({ connectionId: "a", database: "sales", tables: [" orders ", "orders"], targetConnectionId: "a", targetDatabase: "archive" });
});

it("rejects a table renamed to its trimmed name during the drag", async () => {
  const { store, start, release } = await mountTree();
  store.treeNodes[1]!.label = " orders ";
  start();
  store.treeNodes[1]!.label = "orders";
  release();
  expect(store.transferSource).toBeNull();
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

it.each(["escape", "blur", "selection", "rename", "hidden", "blank", "catalog", "readOnly", "schema", "mixed", "mixedConnection", "duplicateSelection", "reorderedSelection", "sourceChanged", "targetLost"])("skips the transfer when the drag is cancelled or ambiguous (%s)", async (reason) => {
  const { store, target, start, release, hit } = await mountTree();
  if (reason === "blank") store.treeNodes[0]!.label = "";
  if (reason === "catalog") target.catalog = "external";
  if (reason === "schema") store.connections[0]!.db_type = "postgres";
  if (reason === "mixed") store.treeNodes[1]!.type = "view";
  if (reason === "mixedConnection") store.treeNodes[1]!.connectionId = "b";
  if (reason === "duplicateSelection") store.selectedTreeNodeIds = ["orders", "lines", "orders"];
  start();
  if (reason === "escape") document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  if (reason === "blur") window.dispatchEvent(new Event("blur"));
  if (reason === "selection") store.selectedTreeNodeIds = [];
  if (reason === "reorderedSelection") store.selectedTreeNodeIds.reverse();
  if (reason === "sourceChanged") store.treeNodes[0]!.database = "other";
  if (reason === "rename") store.treeNodes[1]!.label = "new_table";
  if (reason === "hidden") store.treeNodes.splice(1, 1);
  if (reason === "readOnly") store.connections[0]!.read_only = true;
  if (reason === "targetLost") hit.mockReturnValue(null);
  release();
  expect(store.transferSource).toBeNull();
  expect(tableVGroupDropTargetNodeId.value).toBeNull();
});

it("still moves tables into a local virtual group without opening transfer", async () => {
  const { store, target, start, release } = await mountTree();
  target.type = "table-vgroup";
  target.database = "sales";
  target.vgroupId = "local";
  store.treeNodes = [{ id: "sales", connectionId: "a", database: "sales", label: "sales", type: "database", isExpanded: true, children: [...store.treeNodes] }];
  const move = vi.spyOn(store, "moveTableToVGroup").mockImplementation(() => {});
  start();
  release();
  expect(move.mock.calls.map((call) => call.slice(1, 3))).toEqual([
    ["orders", "local"],
    ["order lines", "local"],
  ]);
  expect(store.transferSource).toBeNull();
});

it("keeps the reference drop event for a SQL editor", async () => {
  const { store, start, release, hit } = await mountTree();
  const editor = document.createElement("div");
  editor.setAttribute("data-query-editor-root", "");
  hit.mockReturnValue(editor);
  const drop = vi.fn();
  window.addEventListener("dbx-table-reference-drop", drop);
  onTestFinished(() => window.removeEventListener("dbx-table-reference-drop", drop));
  start();
  release();
  expect(drop).toHaveBeenCalledOnce();
  expect(drop.mock.calls[0]![0].detail.payload.tableReferences.map((entry: { tableName: string }) => entry.tableName)).toEqual(["orders", "order lines"]);
  expect(store.transferSource).toBeNull();
});
