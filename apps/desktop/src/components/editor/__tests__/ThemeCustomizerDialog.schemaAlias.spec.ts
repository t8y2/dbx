// @vitest-environment happy-dom

import { createApp, defineComponent, h, nextTick, ref } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import ThemeCustomizerDialog from "../ThemeCustomizerDialog.vue";
import { DEFAULT_CUSTOM_THEMES, type CustomTheme } from "@/stores/settingsStore";

vi.mock("vue-i18n", async () => {
  const { ref } = await import("vue");
  const locale = ref("en");
  const t = (key: string) => key;
  return {
    createI18n: () => ({ global: { t, locale }, install: () => undefined }),
    useI18n: () => ({ t, locale }),
  };
});

describe("ThemeCustomizerDialog schema and alias color pickers (#16599)", () => {
  let app: ReturnType<typeof createApp> | null = null;
  let container: HTMLDivElement | null = null;

  afterEach(() => {
    if (app && container) {
      app.unmount();
      container.remove();
    }
    app = null;
    container = null;
  });

  function mountDialog(themes: CustomTheme[] = DEFAULT_CUSTOM_THEMES) {
    setActivePinia(createPinia());
    container = document.createElement("div");
    document.body.appendChild(container);

    const onSave = vi.fn();
    const isOpen = ref(false);

    const Host = defineComponent({
      setup() {
        return () =>
          h(ThemeCustomizerDialog, {
            open: isOpen.value,
            themes,
            activeThemeId: themes[0]?.id ?? "default",
            "onUpdate:open": (val: boolean) => {
              isOpen.value = val;
            },
            onSave,
          });
      },
    });

    app = createApp(Host);
    app.mount(container);

    return { isOpen, onSave };
  }

  it("falls back to the field color when schema/alias are unset, applies custom values, and clears overrides", async () => {
    const initialTheme: CustomTheme = {
      ...DEFAULT_CUSTOM_THEMES[0],
      colors: { ...DEFAULT_CUSTOM_THEMES[0].colors, field: "#123456" },
    };
    const { isOpen, onSave } = mountDialog([initialTheme]);

    isOpen.value = true;
    await nextTick();

    const schemaCard = document.body.querySelector<HTMLElement>('[data-theme-color-key="schema"]');
    const aliasCard = document.body.querySelector<HTMLElement>('[data-theme-color-key="alias"]');
    expect(schemaCard).not.toBeNull();
    expect(aliasCard).not.toBeNull();

    // Unset schema/alias inherit the current field color in their swatches.
    const schemaSwatch = schemaCard!.querySelector<HTMLElement>("button div");
    const aliasSwatch = aliasCard!.querySelector<HTMLElement>("button div");
    expect(schemaSwatch?.style.backgroundColor).toBe("#123456");
    expect(aliasSwatch?.style.backgroundColor).toBe("#123456");

    // Open schema palette and set an explicit schema color.
    schemaCard!.querySelector<HTMLButtonElement>("button")!.click();
    await nextTick();
    const schemaTextInput = schemaCard!.querySelector<HTMLInputElement>('input[type="text"]')!;
    schemaTextInput.value = "#89b4fa";
    schemaTextInput.dispatchEvent(new Event("input"));
    await nextTick();

    // Open alias palette and set an explicit alias color.
    aliasCard!.querySelector<HTMLButtonElement>("button")!.click();
    await nextTick();
    const aliasTextInput = aliasCard!.querySelector<HTMLInputElement>('input[type="text"]')!;
    aliasTextInput.value = "#f5c2e7";
    aliasTextInput.dispatchEvent(new Event("input"));
    await nextTick();

    // Preview reflects the newly selected schema and alias colors.
    expect(document.body.innerHTML).toContain("public");
    expect(schemaSwatch?.style.backgroundColor).toBe("#89b4fa");
    expect(aliasSwatch?.style.backgroundColor).toBe("#f5c2e7");

    // Clearing the optional schema override deletes it and falls back to field color.
    schemaCard!.querySelector<HTMLButtonElement>("button")!.click();
    await nextTick();
    const schemaTextInputAgain = schemaCard!.querySelector<HTMLInputElement>('input[type="text"]')!;
    schemaTextInputAgain.value = "";
    schemaTextInputAgain.dispatchEvent(new Event("input"));
    await nextTick();
    expect(schemaSwatch?.style.backgroundColor).toBe("#123456");

    // Save and confirm serialized payload omits cleared schema while keeping alias.
    const saveButton = Array.from(document.body.querySelectorAll("button")).find((button) => button.textContent?.includes("settings.customThemeSaveAndApply"));
    expect(saveButton).toBeDefined();
    saveButton!.click();
    await nextTick();

    expect(onSave).toHaveBeenCalledTimes(1);
    const savedThemes = onSave.mock.calls[0][0] as CustomTheme[];
    expect(savedThemes[0].colors.schema).toBeUndefined();
    expect(savedThemes[0].colors.alias).toBe("#f5c2e7");
  });
});
