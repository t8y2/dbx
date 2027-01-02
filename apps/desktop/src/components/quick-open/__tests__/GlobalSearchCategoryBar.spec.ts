// @vitest-environment happy-dom

import { createApp, defineComponent, h, nextTick, ref, type App } from "vue";
import { Layers3, Search, Settings, Table2 } from "@lucide/vue";
import { afterEach, describe, expect, it } from "vitest";
import i18n from "@/i18n";
import GlobalSearchCategoryBar from "@/components/quick-open/GlobalSearchCategoryBar.vue";

let app: App | undefined;
let host: HTMLElement | undefined;

afterEach(() => {
  app?.unmount();
  host?.remove();
  app = undefined;
  host = undefined;
});

describe("GlobalSearchCategoryBar", () => {
  it("shows 1-based shortcut badges in the top-right corner of tabs only when modifier hints are active", async () => {
    const showShortcutBadges = ref(false);
    const categories = [
      { id: "all", label: "quickOpen.categoryAll", icon: Layers3 },
      { id: "objects", label: "quickOpen.categoryObjects", icon: Table2 },
      { id: "content", label: "quickOpen.categoryContent", icon: Search },
      { id: "settings", label: "quickOpen.categorySettings", icon: Settings },
    ];

    host = document.createElement("div");
    document.body.append(host);
    app = createApp(
      defineComponent({
        setup: () => () =>
          h(GlobalSearchCategoryBar, {
            categories,
            active: "all",
            counts: { all: 10, objects: 4, content: 0, settings: 6 },
            showCounts: false,
            showShortcutBadges: showShortcutBadges.value,
          }),
      }),
    );
    app.use(i18n);
    app.mount(host);
    await nextTick();

    expect(host.querySelectorAll("[data-category-shortcut-badge]").length).toBe(0);

    showShortcutBadges.value = true;
    await nextTick();

    const badges = [...host.querySelectorAll<HTMLElement>("[data-category-shortcut-badge]")].map((el) => el.textContent?.trim());
    expect(badges).toEqual(["1", "2", "3", "4"]);

    showShortcutBadges.value = false;
    await nextTick();
    expect(host.querySelectorAll("[data-category-shortcut-badge]").length).toBe(0);
  });
});
