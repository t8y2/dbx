// @vitest-environment happy-dom
import { createApp, defineComponent, h, nextTick, onActivated, onDeactivated, onUnmounted, ref, shallowRef } from "vue";
import { expect, it } from "vitest";
import TabSurfaceCache from "./TabSurfaceCache";

function mountCache() {
  const activeId = ref("a");
  const tabIds = ref(["a", "b", "c", "d", "e", "f", "g"]);
  const current = shallowRef();
  const live = new Set<string>();
  const visible = new Set<string>();
  const Surface = defineComponent({
    props: { id: { type: String, required: true } },
    setup({ id }) {
      live.add(id);
      onActivated(() => visible.add(id));
      onDeactivated(() => visible.delete(id));
      onUnmounted(() => live.delete(id));
      return () => h("input", { id });
    },
  });
  const host = document.createElement("div");
  const app = createApp({
    render: () => h(TabSurfaceCache, { activeId: activeId.value, tabIds: tabIds.value }, () => h(Surface, { key: activeId.value, id: activeId.value, ref: current })),
  });
  app.mount(host);
  async function activate(id: string) {
    activeId.value = id;
    await nextTick();
    expect(visible).toEqual(new Set([id]));
    expect(current.value.id).toBe(id);
    expect(host.querySelectorAll("input")).toHaveLength(1);
  }
  return { app, activate, current, live, tabIds };
}

it("unmounts only removed tabs and keeps the surviving views and active ref intact", async () => {
  const { app, activate, current, live, tabIds } = mountCache();
  try {
    const first = current.value;
    await activate("b");
    await activate("c");
    const third = current.value;
    tabIds.value.splice(1, 1);
    await nextTick();
    expect(live).toEqual(new Set(["a", "c"]));
    expect(current.value).toBe(third);
    await activate("a");
    expect(current.value).toBe(first);
    tabIds.value = ["c"];
    await activate("c");
    expect(current.value).toBe(third);
    expect(live).toEqual(new Set(["c"]));
  } finally {
    app.unmount();
  }
  expect(live.size).toBe(0);
});

it("evicts the least recently used view and never mounts unvisited tabs", async () => {
  const { app, activate, current, live } = mountCache();
  try {
    expect(live).toEqual(new Set(["a"]));
    const first = current.value;
    for (const id of ["b", "c", "d", "e", "f", "a", "g"]) await activate(id);
    expect(live).toEqual(new Set(["a", "c", "d", "e", "f", "g"]));
    await activate("a");
    expect(current.value).toBe(first);
  } finally {
    app.unmount();
  }
});
