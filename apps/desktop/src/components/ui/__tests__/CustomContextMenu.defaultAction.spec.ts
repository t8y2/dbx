// @vitest-environment happy-dom
import { createApp, h, nextTick, type App } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import CustomContextMenu from "@/components/ui/CustomContextMenu.vue";
import type { ContextMenuItem } from "@/components/ui/customContextMenuRegistry";

let app: App | undefined;
afterEach(() => {
  app?.unmount();
  document.body.innerHTML = "";
});
async function flush() {
  await nextTick();
  await nextTick();
}
async function mount(items: ContextMenuItem[]) {
  const host = document.createElement("div");
  document.body.append(host);
  app = createApp({
    render: () =>
      h(
        CustomContextMenu,
        { items },
        {
          default: ({ onContextMenu }: { onContextMenu: (event: MouseEvent) => void }) => h("button", { id: "target", onContextmenu: onContextMenu }),
        },
      ),
  });
  app.mount(host);
  const trigger = document.querySelector<HTMLButtonElement>("#target")!;
  trigger.focus();
  trigger.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
  await flush();
}
function button(label: string) {
  return [...document.querySelectorAll<HTMLButtonElement>("[data-dbx-context-menu] button")].find((item) => item.textContent?.trim() === label)!;
}
describe("fixed default actions", () => {
  it.each([false, true])("closes only after Tab leaves both menu panels (shift=%s)", async (shiftKey) => {
    await mount([{ label: "Action", action: vi.fn() }]);
    const root = button("Action");
    const outside = document.createElement("button");
    document.body.append(outside);
    root.focus();
    root.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey, bubbles: true, cancelable: true }));
    await flush();
    expect(button("Action")).toBeDefined();
    outside.focus();
    await flush();
    expect(document.querySelector("[data-dbx-context-menu]")).toBeNull();
  });
  it("clicks the fixed default once and never invokes a sibling", async () => {
    const first = vi.fn(),
      sibling = vi.fn();
    await mount([
      {
        label: "Execute",
        executeFirstChild: true,
        children: [
          { label: "Current SQL", action: first },
          { label: "All SQL", action: sibling },
        ],
      },
    ]);
    button("Execute").click();
    expect(first).toHaveBeenCalledTimes(1);
    expect(sibling).not.toHaveBeenCalled();
  });
  it("keeps expansion when the default is disabled without substituting the next action", async () => {
    const first = vi.fn(),
      sibling = vi.fn();
    await mount([
      {
        label: "Copy",
        executeFirstChild: true,
        children: [
          { label: "Selection", action: first, disabled: true },
          { label: "Current statement", action: sibling },
        ],
      },
    ]);
    button("Copy").click();
    await flush();
    expect(first).not.toHaveBeenCalled();
    expect(sibling).not.toHaveBeenCalled();
    expect(button("Selection").disabled).toBe(true);
    button("Current statement").click();
    expect(sibling).toHaveBeenCalledTimes(1);
  });
  it("opens by keyboard without executing, then returns focus to the parent", async () => {
    const action = vi.fn();
    await mount([{ label: "Query", executeFirstChild: true, children: [{ label: "Data", action }] }]);
    const parent = button("Query");
    parent.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    await flush();
    expect(document.activeElement).toBe(button("Data"));
    expect(action).not.toHaveBeenCalled();
    button("Data").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }));
    await flush();
    expect(document.activeElement).toBe(parent);
  });
  it("navigates enabled actions from a focused trigger and restores that focus on Escape", async () => {
    const action = vi.fn();
    await mount([
      { label: "Disabled", action, disabled: true },
      { label: "First", action },
      { label: "Last", action },
    ]);
    const trigger = document.querySelector("#target")!;
    const press = (key: string) => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    press("ArrowDown");
    expect(document.activeElement).toBe(button("First"));
    press("End");
    expect(document.activeElement).toBe(button("Last"));
    press("Escape");
    await flush();
    expect(document.activeElement).toBe(trigger);
    expect(button("Last")).toBeUndefined();
    expect(action).not.toHaveBeenCalled();
  });
  it("keeps classification-only parents from executing their first child", async () => {
    const action = vi.fn();
    await mount([{ label: "Import and export", children: [{ label: "Export CSV", action }] }]);
    button("Import and export").click();
    await flush();
    expect(button("Export CSV")).toBeDefined();
    expect(action).not.toHaveBeenCalled();
  });
});
