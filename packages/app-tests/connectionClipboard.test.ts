import { test, vi } from "vitest";
import assert from "node:assert/strict";
import { createPinia, setActivePinia } from "pinia";
import { useConnectionStore } from "../../apps/desktop/src/stores/connectionStore.ts";
import type { ConnectionConfig, SidebarLayout, TransportLayerConfig, TreeNode } from "../../apps/desktop/src/types/database.ts";

function installMemoryStorage() {
  const values = new Map<string, string>();
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
      clear: () => values.clear(),
    },
  });
  return {
    restore() {
      if (original) Object.defineProperty(globalThis, "localStorage", original);
      else Reflect.deleteProperty(globalThis, "localStorage");
    },
  };
}

function conn(id: string, name: string): ConnectionConfig {
  return {
    id,
    name,
    db_type: "mysql",
    host: "127.0.0.1",
    port: 3306,
    username: "root",
    password: "secret",
  };
}

async function withConnectionStore(initialConnections: ConnectionConfig[], initialLayout: SidebarLayout | null, run: (store: ReturnType<typeof useConnectionStore>) => Promise<void>) {
  const originalFetch = globalThis.fetch;
  const storage = installMemoryStorage();
  let savedConnections = initialConnections;
  let savedLayout = initialLayout;

  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    if (url.split("?")[0] === "/api/connection/list") {
      return new Response(JSON.stringify(savedConnections), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url === "/api/layout/sidebar") {
      if (init?.method === "POST") {
        savedLayout = JSON.parse(String(init.body ?? "null"));
        return new Response("null", { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify(savedLayout), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url === "/api/connection/save") {
      savedConnections = JSON.parse(String(init?.body ?? "[]"));
      return new Response("null", { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response("null", { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;

  try {
    setActivePinia(createPinia());
    const store = useConnectionStore();
    await store.initFromDisk();
    await run(store);
  } finally {
    globalThis.fetch = originalFetch;
    storage.restore();
  }
}

function connectionLabels(nodes: TreeNode[]): string[] {
  const labels: string[] = [];
  for (const node of nodes) {
    if (node.type === "connection") labels.push(node.label);
    if (node.children) labels.push(...connectionLabels(node.children));
  }
  return labels;
}

test("copies and pastes a root connection without writing to the OS clipboard", async () => {
  await withConnectionStore([conn("conn-1", "Main MySQL")], { groups: [], order: [{ type: "connection", id: "conn-1" }] }, async (store) => {
    assert.equal(store.copyConnectionsToTreeClipboard(["conn-1"]), 1);
    assert.equal(store.treeClipboard?.kind, "connection-copy");

    const pasted = await store.pasteConnectionClipboard(null);

    assert.equal(pasted, 1);
    assert.equal(store.connections.length, 2);
    assert.deepEqual(connectionLabels(store.treeNodes), ["Main MySQL", "Main MySQL (Copy)"]);
    assert.notEqual(store.connections[0].id, store.connections[1].id);
  });
});

test("pastes a copied grouped connection into the same group when that group is targeted", async () => {
  const originalConnection = conn("conn-1", "Grouped MySQL");
  const layout: SidebarLayout = {
    groups: [{ id: "group-1", name: "Group", collapsed: false }],
    order: [{ type: "group", id: "group-1", children: [{ type: "connection", id: "conn-1" }] }],
  };

  await withConnectionStore([originalConnection], layout, async (store) => {
    assert.equal(store.copyConnectionsToTreeClipboard(["conn-1"]), 1);
    const pasted = await store.pasteConnectionClipboard();

    assert.equal(pasted, 1);
    assert.equal(store.treeNodes[0].type, "connection-group");
    assert.deepEqual(
      store.treeNodes[0].children?.map((node) => node.label),
      ["Grouped MySQL", "Grouped MySQL (Copy)"],
    );
  });
});

test("pastes copied connections into an explicitly selected target group", async () => {
  const layout: SidebarLayout = {
    groups: [
      { id: "group-1", name: "Source", collapsed: false },
      { id: "group-2", name: "Target", collapsed: false },
    ],
    order: [
      { type: "group", id: "group-1", children: [{ type: "connection", id: "conn-1" }] },
      { type: "group", id: "group-2", children: [] },
    ],
  };

  await withConnectionStore([conn("conn-1", "Source MySQL")], layout, async (store) => {
    store.copyConnectionsToTreeClipboard(["conn-1"]);
    await store.pasteConnectionClipboard("group-2");

    assert.equal(store.treeNodes[1].type, "connection-group");
    assert.deepEqual(
      store.treeNodes[1].children?.map((node) => node.label),
      ["Source MySQL (Copy)"],
    );
  });
});

test("pastes multiple copied connections in the copied order", async () => {
  const layout: SidebarLayout = {
    groups: [],
    order: [
      { type: "connection", id: "conn-1" },
      { type: "connection", id: "conn-2" },
    ],
  };

  await withConnectionStore([conn("conn-1", "First"), conn("conn-2", "Second")], layout, async (store) => {
    store.copyConnectionsToTreeClipboard(["conn-2", "conn-1"]);
    await store.pasteConnectionClipboard(null);

    assert.deepEqual(connectionLabels(store.treeNodes), ["First", "Second", "Second (Copy)", "First (Copy)"]);
  });
});

test("pasted connections do not claim the fixed SSH local port of the original", async () => {
  const proxy: TransportLayerConfig = { type: "proxy", id: "proxy", proxy_type: "socks5", host: "proxy.example.com", port: 1080 };
  const tunnel: TransportLayerConfig = { type: "ssh", id: "bastion", host: "bastion.example.com", port: 22, user: "root" };
  const original: ConnectionConfig = { ...conn("conn-1", "Tunnelled MySQL"), transport_layers: [{ ...tunnel, local_port: 4059 }, proxy] };

  await withConnectionStore([original], { groups: [], order: [{ type: "connection", id: "conn-1" }] }, async (store) => {
    store.copyConnectionsToTreeClipboard(["conn-1"]);
    await store.pasteConnectionClipboard(null);

    assert.deepEqual(store.connections.find((connection) => connection.name === "Tunnelled MySQL (Copy)")?.transport_layers, [tunnel, proxy]);
    assert.deepEqual(store.connections.find((connection) => connection.id === "conn-1")?.transport_layers, [{ ...tunnel, local_port: 4059 }, proxy]);
  });
});

test("clones all descendants into a sibling without changing the source, its fixed port or the clipboard", async () => {
  const tunnel: TransportLayerConfig = { type: "ssh", id: "ssh", host: "jump.example.com", port: 22, user: "demo" };
  const first = { ...conn("a", "Analytics"), transport_layers: [{ ...tunnel, local_port: 4059 }] };
  const layout: SidebarLayout = {
    groups: [
      { id: "parent", name: "Projects", collapsed: false },
      { id: "src", name: "Service", collapsed: true },
      { id: "child", name: "Reports", collapsed: true },
    ],
    order: [
      {
        type: "group",
        id: "parent",
        children: [
          {
            type: "group",
            id: "src",
            children: [
              { type: "connection", id: "b" },
              { type: "group", id: "child", children: [{ type: "connection", id: "a" }] },
            ],
          },
          { type: "connection", id: "other" },
        ],
      },
    ],
  };

  await withConnectionStore([first, conn("b", "Orders"), conn("other", "Other")], layout, async (store) => {
    store.copyConnectionsToTreeClipboard(["other"]);
    const clipboard = store.treeClipboard;
    const copy = await store.cloneConnectionGroup("src");
    assert.ok(copy);
    assert.equal(store.parentGroupIdForSidebarEntry(copy), "parent");
    assert.equal(store.sidebarLayout.groups.find((group) => group.id === copy)?.name, "Service (Copy)");
    assert.deepEqual(store.connectionIdsInGroups(["src"]), ["b", "a"]);
    const ids = store.connectionIdsInGroups([copy]);
    assert.deepEqual(
      ids.map((id) => store.getConfig(id)?.name),
      ["Orders (Copy)", "Analytics (Copy)"],
    );
    assert.equal(new Set(store.connections.map((item) => item.id)).size, 5);
    assert.deepEqual(store.getConfig(ids[1])?.transport_layers, [tunnel]);
    assert.deepEqual(store.getConfig("a")?.transport_layers, [{ ...tunnel, local_port: 4059 }]);
    assert.equal(store.treeClipboard, clipboard);
  });
});

test("clones empty groups independently and ignores a missing group", async () => {
  const layout: SidebarLayout = { groups: [{ id: "empty", name: "Reports", collapsed: false }], order: [{ type: "group", id: "empty", children: [] }] };
  await withConnectionStore([], layout, async (store) => {
    assert.equal(await store.cloneConnectionGroup("missing"), undefined);
    const first = await store.cloneConnectionGroup("empty");
    const second = await store.cloneConnectionGroup("empty");
    assert.ok(first && second && first !== second);
    assert.deepEqual(
      store.sidebarLayout.groups.map((group) => group.name),
      ["Reports", "Reports (Copy)", "Reports (Copy 2)"],
    );
    assert.equal(store.connections.length, 0);
  });
});

test("saves the copied group and configs in layout order and stops on a failed save", async () => {
  const layout: SidebarLayout = {
    groups: [{ id: "src", name: "Service", collapsed: false }],
    order: [{ type: "group", id: "src", children: ["b", "a", "c"].map((id) => ({ type: "connection", id })) }],
  };
  await withConnectionStore([conn("a", "A"), conn("b", "B"), conn("c", "C")], layout, async (store) => {
    const request = globalThis.fetch;
    const writes: ConnectionConfig[][] = [];
    const layouts: SidebarLayout[] = [];
    globalThis.fetch = async (input, init) => {
      if (String(input) === "/api/connection/save") {
        writes.push(JSON.parse(String(init?.body)).configs);
        if (writes.length === 2) return new Response("save failed", { status: 500 });
      }
      if (String(input) === "/api/layout/sidebar" && init?.method === "POST") layouts.push(JSON.parse(String(init.body)).layout);
      return request(input, init);
    };
    await assert.rejects(store.cloneConnectionGroup("src"));
    assert.equal(writes.length, 2);
    assert.deepEqual(
      writes[0].slice(3).map((item) => item.name),
      ["B (Copy)"],
    );
    assert.deepEqual(
      writes[1].slice(3).map((item) => item.name),
      ["B (Copy)", "A (Copy)"],
    );
    const copy = store.sidebarLayout.groups.find((item) => item.id !== "src")!;
    assert.deepEqual(store.connectionIdsInGroups(["src"]), ["b", "a", "c"]);
    assert.deepEqual(store.connectionIdsInGroups([copy.id]), [writes[0][3].id]);
    assert.equal(store.getConfig(writes[1][4].id), undefined);
    await vi.waitFor(() => assert.deepEqual(layouts.at(-1), JSON.parse(JSON.stringify(store.sidebarLayout))));
  });
});

test("a failed first save removes only the empty clone and preserves concurrent subgroup edits", async () => {
  for (const addChild of [false, true]) {
    const layout: SidebarLayout = {
      groups: [{ id: "src", name: "Service", collapsed: false }],
      order: [{ type: "group", id: "src", children: [{ type: "connection", id: "a" }] }],
    };
    await withConnectionStore([conn("a", "A")], layout, async (store) => {
      const request = globalThis.fetch;
      globalThis.fetch = async (input, init) => {
        if (String(input) !== "/api/connection/save") return request(input, init);
        const clone = store.sidebarLayout.groups.find((group) => group.id !== "src")!;
        if (addChild) store.createConnectionGroup("New subgroup", clone.id);
        return new Response("save failed", { status: 500 });
      };
      await assert.rejects(store.cloneConnectionGroup("src"));
      assert.deepEqual(store.connectionIdsInGroups(["src"]), ["a"]);
      assert.equal(store.connections.length, 1);
      assert.deepEqual(
        store.sidebarLayout.groups.map((group) => group.name),
        addChild ? ["Service", "Service (Copy)", "New subgroup"] : ["Service"],
      );
      if (addChild) assert.equal(store.parentGroupIdForSidebarEntry(store.sidebarLayout.groups[2].id), store.sidebarLayout.groups[1].id);
    });
  }
});

test("deleting a clone with its connections waits for the in-flight save", async () => {
  const layout: SidebarLayout = {
    groups: [{ id: "src", name: "Service", collapsed: false }],
    order: [{ type: "group", id: "src", children: [{ type: "connection", id: "a" }] }],
  };
  await withConnectionStore([conn("a", "A")], layout, async (store) => {
    const request = globalThis.fetch;
    const saveStarted = Promise.withResolvers<void>();
    const finishSave = Promise.withResolvers<void>();
    let firstSave = true;
    globalThis.fetch = async (input, init) => {
      if (firstSave && String(input) === "/api/connection/save") {
        firstSave = false;
        saveStarted.resolve();
        await finishSave.promise;
      }
      return request(input, init);
    };

    const cloning = store.cloneConnectionGroup("src");
    await saveStarted.promise;
    const clone = store.sidebarLayout.groups.find((group) => group.id !== "src")!;
    const deletion = store.deleteConnectionGroups([clone.id], true);
    finishSave.resolve();
    await cloning;
    assert.equal((await deletion).length, 1);
    assert.deepEqual(
      store.connections.map((connection) => connection.id),
      ["a"],
    );
    assert.deepEqual(
      store.sidebarLayout.groups.map((group) => group.id),
      ["src"],
    );
  });
});
