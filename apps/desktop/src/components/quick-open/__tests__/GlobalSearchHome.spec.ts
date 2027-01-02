// @vitest-environment happy-dom

import { createApp, defineComponent, h, nextTick, type App } from "vue";
import { afterEach, describe, expect, it } from "vitest";
import i18n, { setLocale } from "@/i18n";
import GlobalSearchHome from "@/components/quick-open/GlobalSearchHome.vue";

let app: App | undefined;
let host: HTMLElement | undefined;

afterEach(() => {
  app?.unmount();
  host?.remove();
  app = undefined;
  host = undefined;
});

describe("GlobalSearchHome", () => {
  it("hides quick-entry cards for disabled search item types", async () => {
    await setLocale("zh-CN");
    host = document.createElement("div");
    document.body.append(host);
    app = createApp(
      defineComponent({
        setup: () => () =>
          h(GlobalSearchHome, {
            items: [],
            showFieldsSearch: false,
            showObjectsSearch: false,
            showContentSearch: false,
            showSettingsSearch: true,
            getItemIcon: () => null,
            getTypeBadge: () => "",
            getResultContext: () => "",
          }),
      }),
    );
    app.use(i18n);
    app.mount(host);
    await nextTick();

    const texts = [...host.querySelectorAll("button")].map((btn) => btn.textContent || "");
    expect(texts.some((text) => text.includes("搜索字段和注释"))).toBe(false);
    expect(texts.some((text) => text.includes("搜索数据库对象"))).toBe(false);
    expect(texts.some((text) => text.includes("搜索文件内容"))).toBe(false);
    expect(texts.some((text) => text.includes("搜索应用设置"))).toBe(true);
  });
});
