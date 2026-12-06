// @vitest-environment happy-dom

import { createApp, h, nextTick, reactive } from "vue";
import { expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { typographyDefaults, type TypographySettings } from "@/lib/app/appFonts";
import TypographySettingsPanel from "../TypographySettings.vue";

it("keeps typed font sizes until commit and keeps the normalized value across rerenders", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const draft = reactive(typographyDefaults());
  const onChange = vi.fn((patch: Partial<TypographySettings>) => Object.assign(draft, patch));
  const app = createApp({ render: () => h(TypographySettingsPanel, { draft, highlightClass: () => "", onChange }) });
  app.use(i18n);
  app.mount(host);

  try {
    const size = host.querySelector<HTMLInputElement>('[data-settings-search-id="appearance-typography-operation"] input[type="number"]')!;
    expect(size.value).toBe("14");
    size.focus();
    for (const typed of ["1", "16"]) {
      size.value = typed;
      size.dispatchEvent(new Event("input", { bubbles: true }));
      await nextTick();
      expect(size.value).toBe(typed);
    }
    expect(onChange).not.toHaveBeenCalled();
    size.dispatchEvent(new Event("change", { bubbles: true }));
    await nextTick();
    expect(onChange).toHaveBeenCalledExactlyOnceWith({ sidebarFontSize: 16 });
    expect(size.value).toBe("16");

    for (let attempt = 0; attempt < 2; attempt += 1) {
      size.value = "99";
      size.dispatchEvent(new Event("input", { bubbles: true }));
      await nextTick();
      size.dispatchEvent(new Event("change", { bubbles: true }));
      await nextTick();
      expect(size.value).toBe("24");
    }
    size.blur();
    draft.aiFontSize = 18;
    await nextTick();
    expect(size.value).toBe("24");
  } finally {
    app.unmount();
    host.remove();
  }
});
