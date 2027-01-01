// @vitest-environment happy-dom
import { createApp, h, nextTick, ref } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const platformMock = vi.fn(() => "windows");

vi.mock("@/lib/backend/platform", () => ({
  getPlatform: () => platformMock(),
}));

vi.mock("@/lib/backend/tauriRuntime", () => ({
  isTauriRuntime: () => false,
}));

vi.mock("vue-i18n", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

import WindowControls from "../WindowControls.vue";
import type { WindowButton } from "@/lib/app/windowButtonLayout";
import { useSettingsStore, type WindowControlsStyle } from "@/stores/settingsStore";

describe("WindowControls component", () => {
  let app: ReturnType<typeof createApp> | undefined;
  let host: HTMLDivElement | undefined;

  beforeEach(() => {
    document.body.innerHTML = "";
    platformMock.mockReturnValue("windows");
    setActivePinia(createPinia());
  });

  afterEach(() => {
    app?.unmount();
    host?.remove();
    app = undefined;
    host = undefined;
  });

  function mountControls(options: { isMaximized?: boolean; controlsStyle?: WindowControlsStyle; buttons?: WindowButton[] } = {}) {
    const isMaximized = ref(options.isMaximized ?? false);
    const onMinimize = vi.fn();
    const onToggleMaximize = vi.fn();
    const onClose = vi.fn();
    host = document.createElement("div");
    document.body.appendChild(host);
    app = createApp({
      render: () =>
        h(WindowControls, {
          isMaximized: isMaximized.value,
          ...(options.controlsStyle !== undefined ? { controlsStyle: options.controlsStyle } : {}),
          ...(options.buttons ? { buttons: options.buttons } : {}),
          onMinimize,
          onToggleMaximize,
          onClose,
        }),
    });
    app.mount(host);
    return { host, isMaximized, onMinimize, onToggleMaximize, onClose };
  }

  it("renders native Windows buttons by default and emits window actions", () => {
    const { host: el, onMinimize, onToggleMaximize, onClose } = mountControls();
    const container = el.querySelector("[data-window-controls-style]");
    expect(container?.getAttribute("data-window-controls-style")).toBe("native");
    expect(el.querySelector(".dbx-traffic-light-controls")).toBeNull();

    const buttons = el.querySelectorAll("button");
    expect(buttons).toHaveLength(3);
    expect(buttons[0]?.getAttribute("aria-label")).toBe("tabs.minimizeWindow");
    expect(buttons[1]?.getAttribute("aria-label")).toBe("tabs.maximizeWindow");
    expect(buttons[2]?.getAttribute("aria-label")).toBe("tabs.closeWindow");

    buttons[0]?.click();
    buttons[1]?.click();
    buttons[2]?.click();
    expect(onMinimize).toHaveBeenCalledTimes(1);
    expect(onToggleMaximize).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("renders traffic-light controls when configured in settings and updates maximize glyph", async () => {
    const settingsStore = useSettingsStore();
    settingsStore.editorSettings.windowControlsStyle = "traffic-lights";

    const { host: el, isMaximized, onMinimize, onToggleMaximize, onClose } = mountControls();
    const container = el.querySelector("[data-window-controls-style]");
    expect(container?.getAttribute("data-window-controls-style")).toBe("traffic-lights");
    expect(el.querySelector(".dbx-traffic-light-minimize")).not.toBeNull();
    expect(el.querySelector(".dbx-traffic-light-maximize")).not.toBeNull();
    expect(el.querySelector(".dbx-traffic-light-close")).not.toBeNull();

    const maximizeButton = el.querySelector<HTMLButtonElement>(".dbx-traffic-light-maximize");
    const unmaximizedPath = maximizeButton?.querySelector("path")?.getAttribute("d");
    isMaximized.value = true;
    await nextTick();
    const maximizedPath = maximizeButton?.querySelector("path")?.getAttribute("d");
    expect(maximizedPath).not.toBe(unmaximizedPath);

    el.querySelector<HTMLButtonElement>(".dbx-traffic-light-minimize")?.click();
    maximizeButton?.click();
    el.querySelector<HTMLButtonElement>(".dbx-traffic-light-close")?.click();
    expect(onMinimize).toHaveBeenCalledTimes(1);
    expect(onToggleMaximize).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it.each(["native", "traffic-lights"] as const)("draws only the requested buttons in order with the %s style", (controlsStyle) => {
    platformMock.mockReturnValue("linux");
    const { host: el, onClose, onMinimize } = mountControls({ controlsStyle, buttons: ["close", "minimize"] });
    const buttons = [...el.querySelectorAll("button")];
    expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual(["tabs.closeWindow", "tabs.minimizeWindow"]);
    buttons[0]?.click();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onMinimize).not.toHaveBeenCalled();
  });

  it("supports Linux native GNOME fallback and switches to traffic lights when enabled", () => {
    platformMock.mockReturnValue("linux");
    const { host: nativeHost } = mountControls({ controlsStyle: "native" });
    expect(nativeHost.querySelectorAll(".dbx-gnome-window-button")).toHaveLength(3);
    expect(nativeHost.querySelector(".dbx-traffic-light-controls")).toBeNull();

    app?.unmount();
    nativeHost.remove();

    const { host: trafficHost } = mountControls({ controlsStyle: "traffic-lights" });
    expect(trafficHost.querySelector(".dbx-traffic-light-controls")).not.toBeNull();
    expect(trafficHost.querySelectorAll(".dbx-gnome-window-button")).toHaveLength(0);
  });
});
