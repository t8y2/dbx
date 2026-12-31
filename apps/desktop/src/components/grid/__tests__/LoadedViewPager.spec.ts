// @vitest-environment happy-dom
import { createApp, h, nextTick, ref } from "vue";
import { it, expect, vi } from "vitest";
import LoadedViewPager from "../LoadedViewPager.vue";
vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
it("navigates the current loaded rows including a partial final page without emitting database pagination", async () => {
  const rows = ref(401),
    disabled = ref(false),
    activeRow = ref(400),
    onReveal = vi.fn((index: number) => {
      activeRow.value = index;
    }),
    onPaginate = vi.fn();
  const host = document.createElement("div");
  const app = createApp(() => h(LoadedViewPager, { rows: rows.value, stride: 100, activeRow: activeRow.value, disabled: disabled.value, onReveal, onPaginate }));
  app.mount(host);
  try {
    const buttons = host.querySelectorAll("button");
    expect(buttons[2].disabled).toBe(true);
    for (const n of [1, 0, 2, 3]) {
      buttons[n].click();
      await nextTick();
    }
    expect(onReveal.mock.calls).toEqual([[300], [0], [100], [400]]);
    disabled.value = true;
    await nextTick();
    buttons[1].click();
    expect(onReveal).toHaveBeenCalledTimes(4);
    rows.value = 80;
    await nextTick();
    expect(host.querySelector("button")).toBeNull();
    expect(onPaginate).not.toHaveBeenCalled();
  } finally {
    app.unmount();
  }
});
