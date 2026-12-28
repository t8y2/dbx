import { describe, expect, it } from "vitest";
import {
  defaultTranslucentSurfacesSettings,
  isNativeWindowTransparencyActive,
  normalizeTranslucentSurfacesSettings,
  shouldApplyTranslucentSurfaces,
  TRANSLUCENT_SURFACE_VARS,
  TRANSLUCENT_SURFACES_DEFAULT_OPACITY,
  TRANSLUCENT_SURFACES_MAX_OPACITY,
  TRANSLUCENT_SURFACES_MIN_OPACITY,
  translucentSurfacesAlpha,
} from "@/lib/app/translucentSurfaces";

describe("translucentSurfaces", () => {
  it("defaults to solid surfaces (disabled)", () => {
    expect(defaultTranslucentSurfacesSettings()).toEqual({
      enabled: false,
      opacity: TRANSLUCENT_SURFACES_DEFAULT_OPACITY,
    });
  });

  it("normalizes and clamps invalid or out-of-range settings", () => {
    expect(normalizeTranslucentSurfacesSettings(null)).toEqual(defaultTranslucentSurfacesSettings());
    expect(normalizeTranslucentSurfacesSettings({ enabled: true, opacity: 0.1 })).toEqual({
      enabled: true,
      opacity: TRANSLUCENT_SURFACES_MIN_OPACITY,
    });
    expect(normalizeTranslucentSurfacesSettings({ enabled: true, opacity: 1.5 })).toEqual({
      enabled: true,
      opacity: TRANSLUCENT_SURFACES_MAX_OPACITY,
    });
    expect(normalizeTranslucentSurfacesSettings({ enabled: "yes", opacity: Number.NaN })).toEqual({
      enabled: false,
      opacity: TRANSLUCENT_SURFACES_DEFAULT_OPACITY,
    });
    expect(translucentSurfacesAlpha({ opacity: 0.784 })).toBe(0.78);
  });

  it("detects native window transparency strictly from the runtime flag", () => {
    expect(isNativeWindowTransparencyActive(undefined)).toBe(false);
    expect(isNativeWindowTransparencyActive({})).toBe(false);
    expect(isNativeWindowTransparencyActive({ __DBX_LINUX_FLOATING__: false })).toBe(false);
    expect(isNativeWindowTransparencyActive({ __DBX_LINUX_FLOATING__: true })).toBe(true);
  });

  it("applies translucency only when enabled, supported, below 100% opacity, and no wallpaper is active", () => {
    expect(shouldApplyTranslucentSurfaces({ enabled: true, opacity: 0.85 }, { nativeWindowTransparent: true, wallpaperActive: false })).toBe(true);
    expect(shouldApplyTranslucentSurfaces({ enabled: false, opacity: 0.85 }, { nativeWindowTransparent: true, wallpaperActive: false })).toBe(false);
    expect(shouldApplyTranslucentSurfaces({ enabled: true, opacity: 0.85 }, { nativeWindowTransparent: false, wallpaperActive: false })).toBe(false);
    expect(shouldApplyTranslucentSurfaces({ enabled: true, opacity: 0.85 }, { nativeWindowTransparent: true, wallpaperActive: true })).toBe(false);
    expect(shouldApplyTranslucentSurfaces({ enabled: true, opacity: 1 }, { nativeWindowTransparent: true, wallpaperActive: false })).toBe(false);
  });

  it("tints sidebar and editor surfaces while leaving cards and popovers opaque", () => {
    expect(TRANSLUCENT_SURFACE_VARS).toContain("--sidebar");
    expect(TRANSLUCENT_SURFACE_VARS).toContain("--background");
    expect(TRANSLUCENT_SURFACE_VARS).toContain("--dbx-content");
    expect(TRANSLUCENT_SURFACE_VARS).toContain("--dbx-editor-toolbar");
    expect(TRANSLUCENT_SURFACE_VARS).not.toContain("--card");
    expect(TRANSLUCENT_SURFACE_VARS).not.toContain("--popover");
  });
});
