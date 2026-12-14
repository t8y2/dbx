// @vitest-environment happy-dom

import { expect, it, vi } from "vitest";
import { UI_ANIMATIONS_STORAGE_KEY } from "@/lib/app/appAppearance";
import { initializeAppMotion, setUiAnimationsEnabled, uiAnimationsEnabled, uiMotionEnabled, uiScrollBehavior } from "@/lib/app/appMotion";

it("defaults to static UI and reacts to the switch, system preference, and other windows", () => {
  const media = window.matchMedia("(prefers-reduced-motion: reduce)");
  const matchMedia = vi.spyOn(window, "matchMedia").mockReturnValue(media);
  const hasMotion = () => document.documentElement.hasAttribute("data-dbx-ui-motion");
  const setReducedMotion = (matches: boolean) => {
    media.dispatchEvent(new MediaQueryListEvent("change", { matches }));
  };

  try {
    initializeAppMotion();
    expect(uiAnimationsEnabled.value).toBe(false);
    expect(hasMotion()).toBe(false);
    expect(uiScrollBehavior.value).toBe("instant");

    setUiAnimationsEnabled(true);
    expect(hasMotion()).toBe(true);
    expect(uiScrollBehavior.value).toBe("smooth");
    expect(localStorage.getItem(UI_ANIMATIONS_STORAGE_KEY)).toBe("true");

    setReducedMotion(true);
    expect(uiAnimationsEnabled.value).toBe(true);
    expect(uiMotionEnabled.value).toBe(false);
    expect(hasMotion()).toBe(false);
    setReducedMotion(false);
    expect(hasMotion()).toBe(true);

    localStorage.setItem(UI_ANIMATIONS_STORAGE_KEY, "false");
    window.dispatchEvent(new StorageEvent("storage", { key: UI_ANIMATIONS_STORAGE_KEY, newValue: "false" }));
    expect(uiAnimationsEnabled.value).toBe(false);
    expect(hasMotion()).toBe(false);
  } finally {
    matchMedia.mockRestore();
    localStorage.clear();
  }
});
