// @vitest-environment happy-dom
import { createApp, h, nextTick } from "vue";
import { it, expect, vi } from "vitest";
import ToolbarTaskMenus from "../ToolbarTaskMenus.vue";
it("hides empty tool menus and sends only enabled actions", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const onSelect = vi.fn();
  const app = createApp(() =>
    h(ToolbarTaskMenus, {
      triggerClass: "trigger",
      labels: { data: "Data", tools: "Tools" },
      menus: {
        data: [
          { value: "transfer", label: "Transfer", disabled: true },
          { value: "data-compare", label: "Compare" },
        ],
        tools: [],
      },
      onSelect,
    }),
  );
  app.mount(host);
  try {
    expect(host.querySelectorAll("button")).toHaveLength(1);
    host.querySelector("button")!.click();
    await nextTick();
    const actions = document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]');
    expect(actions).toHaveLength(2);
    actions[0].click();
    expect(onSelect).not.toHaveBeenCalled();
    actions[1].click();
    expect(onSelect).toHaveBeenCalledWith("data-compare");
  } finally {
    app.unmount();
    host.remove();
  }
});
