import { describe, expect, it, vi } from "vitest";
import type { ContextMenuItem } from "@/components/ui/customContextMenuRegistry";
import type { TreeNode } from "@/types/database";
import { createSidebarContextMenuOpener, type SidebarContextMenuSession } from "@/lib/sidebar/sidebarContextMenuOpener";

const connection: TreeNode = { id: "connection-1", label: "Connection", type: "connection", connectionId: "connection-1" };

function item(label: string): ContextMenuItem {
  return { label };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function fakeDocument() {
  const listeners = new Map<string, Set<{ listener: EventListener; capture: boolean; once: boolean }>>();
  const document = {
    addEventListener(type: string, listener: EventListener, options?: boolean | AddEventListenerOptions) {
      const capture = typeof options === "boolean" ? options : !!options?.capture;
      const once = typeof options === "object" && !!options?.once;
      const set = listeners.get(type) ?? new Set();
      set.add({ listener, capture, once });
      listeners.set(type, set);
    },
    removeEventListener(type: string, listener: EventListener, options?: boolean | EventListenerOptions) {
      const capture = typeof options === "boolean" ? options : !!options?.capture;
      for (const entry of listeners.get(type) ?? []) {
        if (entry.listener === listener && entry.capture === capture) listeners.get(type)!.delete(entry);
      }
    },
  };
  const pointerDown = () => {
    for (const entry of listeners.get("pointerdown") ?? []) {
      entry.listener(new Event("pointerdown"));
      if (entry.once) listeners.get("pointerdown")?.delete(entry);
    }
  };
  return { document: document as Pick<Document, "addEventListener" | "removeEventListener">, pointerDown, listeners };
}

function session(overrides: Partial<SidebarContextMenuSession> = {}) {
  const setItems = vi.fn();
  const open = vi.fn();
  const update = vi.fn();
  const isOpen = vi.fn(() => true);
  return {
    session: { setItems, open, update, isOpen, ...overrides } satisfies SidebarContextMenuSession,
    setItems,
    open,
    update,
    isOpen,
  };
}

const event = {} as MouseEvent;

describe("sidebar context menu opener", () => {
  it("opens synchronous items directly", () => {
    const opener = createSidebarContextMenuOpener({
      build: () => [item("Open")],
      resolve: (_node, staticItems) => staticItems,
      present: (items) => items,
    });
    const target = session();

    opener.open(event, connection, target.session);

    expect(target.setItems).toHaveBeenCalledWith([item("Open")]);
    expect(target.open).toHaveBeenCalledExactlyOnceWith(event, [item("Open")]);
    expect(target.update).not.toHaveBeenCalled();
  });

  it("shows built-in items immediately and merges plugin items into the open menu", async () => {
    const pending = deferred<ContextMenuItem[]>();
    const opener = createSidebarContextMenuOpener({
      build: () => [item("Open")],
      resolve: () => pending.promise,
      present: (items, node) => [...items, item(`presented:${node.type}`)],
    });
    const target = session();

    opener.open(event, connection, target.session);

    // The menu must be open before the plugin resolves.
    expect(target.open).toHaveBeenCalledExactlyOnceWith(event, [item("Open"), item("presented:connection")]);
    expect(target.update).not.toHaveBeenCalled();

    pending.resolve([item("Open"), item("Plugin action")]);
    await pending.promise;
    await Promise.resolve();

    expect(target.setItems).toHaveBeenLastCalledWith([item("Open"), item("Plugin action"), item("presented:connection")]);
    expect(target.update).toHaveBeenCalledExactlyOnceWith([item("Open"), item("Plugin action"), item("presented:connection")]);
  });

  it("keeps the built-in menu when plugin resolution fails", async () => {
    const pending = deferred<ContextMenuItem[]>();
    const opener = createSidebarContextMenuOpener({
      build: () => [item("Open")],
      resolve: () => pending.promise,
      present: (items) => items,
    });
    const target = session();

    opener.open(event, connection, target.session);
    pending.reject(new Error("plugin backend unavailable"));
    await pending.promise.catch(() => {});
    await Promise.resolve();

    expect(target.open).toHaveBeenCalledExactlyOnceWith(event, [item("Open")]);
    expect(target.update).not.toHaveBeenCalled();
  });

  it("leaves the open menu untouched when the runtime yields the same static items", async () => {
    const staticItems = [item("Open")];
    const pending = deferred<ContextMenuItem[]>();
    const opener = createSidebarContextMenuOpener({
      build: () => staticItems,
      resolve: () => pending.promise,
      present: (items) => items,
    });
    const target = session();

    opener.open(event, connection, target.session);
    pending.resolve(staticItems);
    await pending.promise;
    await Promise.resolve();

    expect(target.open).toHaveBeenCalledExactlyOnceWith(event, staticItems);
    expect(target.update).not.toHaveBeenCalled();
  });

  it("does not mutate a menu that was closed before plugin items resolve", async () => {
    const pending = deferred<ContextMenuItem[]>();
    const opener = createSidebarContextMenuOpener({
      build: () => [item("Open")],
      resolve: () => pending.promise,
      present: (items) => items,
    });
    const target = session();
    target.isOpen.mockReturnValue(false);

    opener.open(event, connection, target.session);
    pending.resolve([item("Open"), item("Plugin action")]);
    await pending.promise;
    await Promise.resolve();

    expect(target.open).toHaveBeenCalledTimes(1);
    expect(target.update).not.toHaveBeenCalled();
  });

  it("ignores a stale plugin resolution after a newer right-click", async () => {
    const first = deferred<ContextMenuItem[]>();
    const second = deferred<ContextMenuItem[]>();
    const opener = createSidebarContextMenuOpener({
      build: (node) => [item(node.id)],
      resolve: (_node, staticItems) => (staticItems[0]?.label === "connection-1" ? first.promise : second.promise),
      present: (items) => items,
    });
    const target = session();

    opener.open(event, connection, target.session);
    opener.open(event, { ...connection, id: "connection-2", label: "Connection 2" }, target.session);

    first.resolve([item("Stale plugin action")]);
    await first.promise;
    await Promise.resolve();
    expect(target.update).not.toHaveBeenCalled();

    second.resolve([item("Fresh plugin action")]);
    await second.promise;
    await Promise.resolve();
    expect(target.update).toHaveBeenCalledExactlyOnceWith([item("Fresh plugin action")]);
  });

  it("drops a pending plugin merge once the opener is disposed", async () => {
    const pending = deferred<ContextMenuItem[]>();
    const opener = createSidebarContextMenuOpener({
      build: () => [item("Open")],
      resolve: () => pending.promise,
      present: (items) => items,
    });
    const target = session();

    opener.open(event, connection, target.session);
    opener.dispose();
    pending.resolve([item("Open"), item("Plugin action")]);
    await pending.promise;
    await Promise.resolve();

    expect(target.open).toHaveBeenCalledTimes(1);
    expect(target.update).not.toHaveBeenCalled();
  });

  it("waits for plugin items when there are no built-in items and cancels on pointerdown", async () => {
    const pending = deferred<ContextMenuItem[]>();
    const { document, pointerDown, listeners } = fakeDocument();
    const opener = createSidebarContextMenuOpener({
      build: () => [],
      resolve: () => pending.promise,
      present: (items) => items,
      document,
    });
    const cancelled = session();
    opener.open(event, connection, cancelled.session);
    expect(cancelled.open).not.toHaveBeenCalled();
    pointerDown();
    pending.resolve([item("Plugin action")]);
    await pending.promise;
    await Promise.resolve();
    expect(cancelled.open).not.toHaveBeenCalled();
    expect(listeners.get("pointerdown")?.size ?? 0).toBe(0);

    const shownPending = deferred<ContextMenuItem[]>();
    const shownOpener = createSidebarContextMenuOpener({
      build: () => [],
      resolve: () => shownPending.promise,
      present: (items) => items,
      document,
    });
    const shown = session();
    shownOpener.open(event, connection, shown.session);
    shownPending.resolve([item("Plugin action")]);
    await shownPending.promise;
    await Promise.resolve();
    expect(shown.open).toHaveBeenCalledExactlyOnceWith(event, [item("Plugin action")]);
  });

  it("cleans up the pending cancel listener when disposed or superseded", async () => {
    const pending = deferred<ContextMenuItem[]>();
    const { document, listeners } = fakeDocument();
    const opener = createSidebarContextMenuOpener({
      build: () => [],
      resolve: () => pending.promise,
      present: (items) => items,
      document,
    });
    const target = session();

    opener.open(event, connection, target.session);
    expect(listeners.get("pointerdown")?.size ?? 0).toBe(1);

    opener.open(event, connection, target.session);
    expect(listeners.get("pointerdown")?.size ?? 0).toBe(1);

    opener.dispose();
    expect(listeners.get("pointerdown")?.size ?? 0).toBe(0);

    pending.resolve([item("Plugin action")]);
    await pending.promise;
    await Promise.resolve();
    expect(target.open).not.toHaveBeenCalled();
  });
});
