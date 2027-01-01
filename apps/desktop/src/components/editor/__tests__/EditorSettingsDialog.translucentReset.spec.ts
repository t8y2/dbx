// @vitest-environment happy-dom
import { createApp, h, nextTick } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import EditorSettingsDialog from "@/components/editor/EditorSettingsDialog.vue";
import en from "@/i18n/locales/en";
import { defaultTranslucentSurfacesSettings } from "@/lib/app/translucentSurfaces";
import { useSettingsStore } from "@/stores/settingsStore";

vi.mock("@/lib/backend/platform", () => ({
  getPlatform: () => "linux",
  isMacOS: () => false,
  isWindows: () => false,
}));

vi.mock("@/lib/backend/tauriRuntime", () => ({
  isTauriRuntime: () => true,
  isWebRuntime: () => false,
  isWebMode: false,
}));

async function flushUi() {
  await Promise.resolve();
  await nextTick();
  await Promise.resolve();
  await nextTick();
}

function findButtonByText(root: ParentNode, text: string): HTMLButtonElement {
  const button = Array.from(root.querySelectorAll("button")).find((el) => el.textContent?.trim() === text);
  expect(button, `Expected button "${text}" to be rendered`).toBeDefined();
  return button as HTMLButtonElement;
}

describe("EditorSettingsDialog translucent surfaces reset", () => {
  let host: HTMLDivElement;
  let app: ReturnType<typeof createApp> | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    host = document.createElement("div");
    document.body.appendChild(host);
    (window as { __DBX_LINUX_FLOATING__?: boolean }).__DBX_LINUX_FLOATING__ = true;
  });

  afterEach(() => {
    app?.unmount();
    app = null;
    host.remove();
    delete (window as { __DBX_LINUX_FLOATING__?: boolean }).__DBX_LINUX_FLOATING__;
  });

  function mountDialog(initialTab: "appearance" | "about", initialTranslucent: { enabled: boolean; opacity: number }) {
    const pinia = createPinia();
    setActivePinia(pinia);
    const settingsStore = useSettingsStore();
    settingsStore.editorSettings.translucentSurfaces = { ...initialTranslucent };
    // Avoid desktop IPC side effects during apply while keeping editorSettings updates real
    vi.spyOn(settingsStore, "updateDesktopSettings").mockResolvedValue(undefined);

    const i18n = createI18n({ legacy: false, locale: "en", messages: { en } });
    app = createApp({
      render: () => h(EditorSettingsDialog, { variant: "page", open: true, initialTab }),
    });
    app.use(pinia);
    app.use(i18n);
    app.mount(host);
    return { settingsStore };
  }

  it("resets translucentSurfaces to defaults when clicking Reset Defaults on the Appearance tab", async () => {
    const { settingsStore } = mountDialog("appearance", { enabled: true, opacity: 0.65 });
    await flushUi();

    const toggle = host.querySelector<HTMLElement>("#translucent-surfaces");
    expect(toggle).not.toBeNull();
    expect(toggle?.getAttribute("aria-checked")).toBe("true");
    expect(host.querySelector("#translucent-surfaces-opacity")).not.toBeNull();

    findButtonByText(host, en.settings.resetDefaults).click();
    await flushUi();

    expect(toggle?.getAttribute("aria-checked")).toBe("false");
    expect(host.querySelector("#translucent-surfaces-opacity")).toBeNull();

    findButtonByText(host, en.settings.apply).click();
    await flushUi();

    expect(settingsStore.editorSettings.translucentSurfaces).toEqual(defaultTranslucentSurfacesSettings());
  });

  it("resets translucentSurfaces to defaults when clicking Reset All Defaults", async () => {
    const { settingsStore } = mountDialog("about", { enabled: true, opacity: 0.55 });
    await flushUi();

    findButtonByText(host, en.settings.resetAllDefaults).click();
    await flushUi();

    findButtonByText(host, en.settings.apply).click();
    await flushUi();

    expect(settingsStore.editorSettings.translucentSurfaces).toEqual(defaultTranslucentSurfacesSettings());
  });
});
