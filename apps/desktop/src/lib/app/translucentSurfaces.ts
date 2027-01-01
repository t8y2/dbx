export const TRANSLUCENT_SURFACES_ACTIVE_CLASS = "dbx-translucent-surfaces";

export const TRANSLUCENT_SURFACES_MIN_OPACITY = 0.35;
export const TRANSLUCENT_SURFACES_MAX_OPACITY = 1;
export const TRANSLUCENT_SURFACES_DEFAULT_OPACITY = 0.85;

/**
 * Surface variables tinted when opt-in sidebar and editor translucency is
 * active on a natively transparent desktop window (#17476).
 * Floating panels (--card, --popover), controls, text, and icons stay opaque.
 */
export const TRANSLUCENT_SURFACE_VARS = ["--background", "--sidebar", "--dbx-content", "--dbx-editor-toolbar", "--dbx-gutter", "--dbx-sidebar-header"] as const;

export type TranslucentSurfacesSettings = {
  enabled: boolean;
  opacity: number;
};

export function defaultTranslucentSurfacesSettings(): TranslucentSurfacesSettings {
  return {
    enabled: false,
    opacity: TRANSLUCENT_SURFACES_DEFAULT_OPACITY,
  };
}

function clampOpacity(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return TRANSLUCENT_SURFACES_DEFAULT_OPACITY;
  const clamped = Math.min(TRANSLUCENT_SURFACES_MAX_OPACITY, Math.max(TRANSLUCENT_SURFACES_MIN_OPACITY, value));
  return Math.round(clamped * 100) / 100;
}

export function normalizeTranslucentSurfacesSettings(value: unknown): TranslucentSurfacesSettings {
  const source = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  return {
    enabled: source.enabled === true,
    opacity: clampOpacity(source.opacity),
  };
}

export function translucentSurfacesAlpha(settings: Pick<TranslucentSurfacesSettings, "opacity">): number {
  return clampOpacity(settings.opacity);
}

/**
 * True only when the native Tauri window opted into alpha transparency
 * (currently Linux GNOME Wayland floating-frame sessions or explicit
 * `DBX_LINUX_FLOATING_FRAME=1`, signaled via `window.__DBX_LINUX_FLOATING__`).
 */
export function isNativeWindowTransparencyActive(win: { __DBX_LINUX_FLOATING__?: unknown } | undefined = typeof window !== "undefined" ? (window as { __DBX_LINUX_FLOATING__?: unknown }) : undefined): boolean {
  return win?.__DBX_LINUX_FLOATING__ === true;
}

export function shouldApplyTranslucentSurfaces(settings: Pick<TranslucentSurfacesSettings, "enabled" | "opacity">, context: { nativeWindowTransparent: boolean; wallpaperActive: boolean }): boolean {
  if (!settings.enabled || !context.nativeWindowTransparent || context.wallpaperActive) return false;
  return translucentSurfacesAlpha(settings) < TRANSLUCENT_SURFACES_MAX_OPACITY;
}
