import { safeLocalStorageGet, safeLocalStorageSet } from "@/lib/backend/safeStorage";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { APP_CORNER_STYLE_STORAGE_KEY, APP_CUSTOM_UI_DARK_STORAGE_KEY, APP_CUSTOM_UI_STORAGE_KEY, APP_THEME_PALETTE_STORAGE_KEY, APP_THEME_STORAGE_KEY, type AppCustomUiColors, type AppCornerStyle, type AppThemeMode, type AppThemePalette } from "@/lib/app/appTheme";

export interface AppAppearanceSettings {
  locale?: string | null;
  themeMode?: AppThemeMode | string | null;
  themePalette?: AppThemePalette | string | null;
  customUiColors?: AppCustomUiColors | null;
  customUiColorsDark?: AppCustomUiColors | null;
  cornerStyle?: AppCornerStyle | string | null;
  uiAnimationsEnabled?: boolean;
}

// Desktop windows of one data directory share a scope. Separate DBX processes
// can use the same browser profile, so storage events alone cannot distinguish them.
const appearanceScope = (globalThis as typeof globalThis & { __DBX_APPEARANCE_SCOPE__?: string }).__DBX_APPEARANCE_SCOPE__;
const appearanceScopeSuffix = appearanceScope ? `:${appearanceScope}` : "";
export const UI_ANIMATIONS_STORAGE_KEY = `dbx-ui-animations${appearanceScopeSuffix}`;
export const UI_ANIMATIONS_WRITE_KEY = `dbx-ui-animations-write${appearanceScopeSuffix}`;

export type AppAppearanceSettingsPatch = Partial<AppAppearanceSettings>;

type TauriInvoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

let hydrationPromise: Promise<void> | null = null;
let persistenceQueue: Promise<void> = Promise.resolve();

function warn(action: string, error: unknown) {
  console.warn(`[DBX][appearance:${action}]`, error);
}

async function invokeTauri<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = (await import("@tauri-apps/api/core")) as { invoke: TauriInvoke };
  return invoke<T>(command, args);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function validThemeMode(value: unknown): value is AppThemeMode {
  return value === "light" || value === "dark" || value === "system" || value === "soft-light" || value === "soft-dark" || value === "soft-system";
}

function validThemePalette(value: unknown): value is AppThemePalette {
  return (
    value === "pearl" ||
    value === "mist" ||
    value === "graphite" ||
    value === "cobalt" ||
    value === "sage" ||
    value === "amber" ||
    value === "blush" ||
    value === "vscode" ||
    value === "idea" ||
    value === "xcode" ||
    value === "jetbrains" ||
    value === "cursor" ||
    value === "claude" ||
    value === "custom"
  );
}

function validCornerStyle(value: unknown): value is AppCornerStyle {
  return value === "none" || value === "small" || value === "large";
}

function parseColorObject(raw: string | null): AppCustomUiColors | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as AppCustomUiColors) : undefined;
  } catch {
    return undefined;
  }
}

export function readUiAnimationsPreference(): boolean | undefined {
  const choice = safeLocalStorageGet(UI_ANIMATIONS_WRITE_KEY)?.match(/^choice:[^:]+:(true|false)$/);
  const value = choice?.[1] ?? safeLocalStorageGet(UI_ANIMATIONS_STORAGE_KEY);
  return value === "true" ? true : value === "false" ? false : undefined;
}

function localAppearance(): AppAppearanceSettings {
  return {
    locale: safeLocalStorageGet("dbx-locale"),
    themeMode: safeLocalStorageGet(APP_THEME_STORAGE_KEY),
    themePalette: safeLocalStorageGet(APP_THEME_PALETTE_STORAGE_KEY),
    customUiColors: parseColorObject(safeLocalStorageGet(APP_CUSTOM_UI_STORAGE_KEY)),
    customUiColorsDark: parseColorObject(safeLocalStorageGet(APP_CUSTOM_UI_DARK_STORAGE_KEY)),
    cornerStyle: safeLocalStorageGet(APP_CORNER_STYLE_STORAGE_KEY),
    uiAnimationsEnabled: readUiAnimationsPreference(),
  };
}

function backendField<T>(settings: Record<string, unknown>, camelCase: string, snakeCase: string): T | undefined {
  const value = settings[camelCase] ?? settings[snakeCase];
  return value as T | undefined;
}

export function setLocalAppearance(patch: AppAppearanceSettingsPatch) {
  if (nonEmptyString(patch.locale)) safeLocalStorageSet("dbx-locale", patch.locale);
  if (validThemeMode(patch.themeMode)) safeLocalStorageSet(APP_THEME_STORAGE_KEY, patch.themeMode);
  if (validThemePalette(patch.themePalette)) safeLocalStorageSet(APP_THEME_PALETTE_STORAGE_KEY, patch.themePalette);
  if (patch.customUiColors && typeof patch.customUiColors === "object") {
    safeLocalStorageSet(APP_CUSTOM_UI_STORAGE_KEY, JSON.stringify(patch.customUiColors));
  }
  if (patch.customUiColorsDark && typeof patch.customUiColorsDark === "object") {
    safeLocalStorageSet(APP_CUSTOM_UI_DARK_STORAGE_KEY, JSON.stringify(patch.customUiColorsDark));
  }
  if (validCornerStyle(patch.cornerStyle)) safeLocalStorageSet(APP_CORNER_STYLE_STORAGE_KEY, patch.cornerStyle);
  if (typeof patch.uiAnimationsEnabled === "boolean") safeLocalStorageSet(UI_ANIMATIONS_STORAGE_KEY, String(patch.uiAnimationsEnabled));
}

function enqueuePersistence(operation: () => Promise<void>, action: string) {
  persistenceQueue = persistenceQueue
    .catch(() => {})
    .then(operation)
    .catch((error) => warn(action, error));
}

async function persistAppearanceWrite(patch: AppAppearanceSettingsPatch, motionWrite?: string | null) {
  const effectivePatch = { ...patch };
  if (motionWrite !== undefined && safeLocalStorageGet(UI_ANIMATIONS_WRITE_KEY) !== motionWrite) delete effectivePatch.uiAnimationsEnabled;
  if (Object.keys(effectivePatch).length) await invokeTauri("update_app_appearance_settings", { patch: effectivePatch });
  if (typeof effectivePatch.uiAnimationsEnabled === "boolean" && motionWrite !== undefined) {
    // Another window may have saved a newer choice before this native write
    // finished. Repair the stored value without replaying it into the UI.
    let completedWrite = motionWrite;
    while (true) {
      const latestWrite = safeLocalStorageGet(UI_ANIMATIONS_WRITE_KEY);
      if (latestWrite === null || latestWrite === completedWrite) break;
      const latestChoice = readUiAnimationsPreference();
      if (latestChoice === undefined) break;
      await invokeTauri("update_app_appearance_settings", { patch: { uiAnimationsEnabled: latestChoice } });
      completedWrite = latestWrite;
    }
  }
  // Same-origin windows receive motion choices immediately from localStorage.
  // Do not replay them after saving, when a newer choice may already be visible.
  const { uiAnimationsEnabled: _motion, ...broadcastPatch } = effectivePatch;
  if (Object.keys(broadcastPatch).length) {
    const { emit } = await import("@tauri-apps/api/event");
    await emit("dbx:appearance-changed", broadcastPatch);
  }
}

/**
 * Hydrate the renderer's legacy storage keys from the durable Tauri app
 * settings record before i18n and the theme composable are imported. Backend
 * values win; existing localStorage values are migrated when a field is new.
 */
export async function hydrateAppAppearance(): Promise<void> {
  if (!isTauriRuntime()) return;
  if (!hydrationPromise) {
    hydrationPromise = (async () => {
      const animationsAtStart = safeLocalStorageGet(UI_ANIMATIONS_STORAGE_KEY);
      const animationsWriteAtStart = safeLocalStorageGet(UI_ANIMATIONS_WRITE_KEY);
      let raw: unknown;
      try {
        raw = await invokeTauri("load_app_appearance_settings");
      } catch (error) {
        warn("load", error);
        return;
      }
      const backend = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
      const local = localAppearance();
      const migrate: AppAppearanceSettingsPatch = {};

      const locale = backendField<string>(backend, "locale", "locale");
      if (nonEmptyString(locale)) setLocalAppearance({ locale });
      else if (nonEmptyString(local.locale)) migrate.locale = local.locale;

      const themeMode = backendField<string>(backend, "themeMode", "theme_mode");
      if (validThemeMode(themeMode)) setLocalAppearance({ themeMode });
      else if (validThemeMode(local.themeMode)) migrate.themeMode = local.themeMode;

      const themePalette = backendField<string>(backend, "themePalette", "theme_palette");
      if (validThemePalette(themePalette)) setLocalAppearance({ themePalette });
      else if (validThemePalette(local.themePalette)) migrate.themePalette = local.themePalette;

      const customUiColors = backendField<AppCustomUiColors>(backend, "customUiColors", "custom_ui_colors");
      if (customUiColors && typeof customUiColors === "object" && !Array.isArray(customUiColors)) setLocalAppearance({ customUiColors });
      else if (local.customUiColors) migrate.customUiColors = local.customUiColors;

      const customUiColorsDark = backendField<AppCustomUiColors>(backend, "customUiColorsDark", "custom_ui_colors_dark");
      if (customUiColorsDark && typeof customUiColorsDark === "object" && !Array.isArray(customUiColorsDark)) setLocalAppearance({ customUiColorsDark });
      else if (local.customUiColorsDark) migrate.customUiColorsDark = local.customUiColorsDark;

      const cornerStyle = backendField<string>(backend, "cornerStyle", "corner_style");
      if (validCornerStyle(cornerStyle)) setLocalAppearance({ cornerStyle });
      else if (validCornerStyle(local.cornerStyle)) migrate.cornerStyle = local.cornerStyle;

      // A newer choice can be queued in another window when this read starts,
      // or arrive and finish writing while the read is in flight.
      if (safeLocalStorageGet(UI_ANIMATIONS_WRITE_KEY) === animationsWriteAtStart && safeLocalStorageGet(UI_ANIMATIONS_STORAGE_KEY) === animationsAtStart) {
        const uiAnimationsEnabled = backendField<boolean>(backend, "uiAnimationsEnabled", "ui_animations_enabled");
        const pendingChoice = local.uiAnimationsEnabled;
        if ((animationsWriteAtStart?.startsWith("choice:") || animationsWriteAtStart?.startsWith("pending:")) && typeof pendingChoice === "boolean") {
          // A window may have closed before its save or repair completed.
          if (uiAnimationsEnabled !== pendingChoice) {
            enqueuePersistence(() => persistAppearanceWrite({ uiAnimationsEnabled: pendingChoice }, animationsWriteAtStart), "motion-recovery");
          }
        } else if (typeof uiAnimationsEnabled === "boolean") {
          setLocalAppearance({ uiAnimationsEnabled });
        } else if (typeof pendingChoice === "boolean") {
          migrate.uiAnimationsEnabled = pendingChoice;
        }
      }

      if (Object.keys(migrate).length > 0) {
        try {
          await persistAppearanceWrite(migrate, typeof migrate.uiAnimationsEnabled === "boolean" ? animationsWriteAtStart : undefined);
        } catch (error) {
          warn("migrate", error);
        }
      }
    })().finally(() => {
      hydrationPromise = null;
    });
  }
  await hydrationPromise;
}

export function persistAppAppearancePatch(patch: AppAppearanceSettingsPatch) {
  const desktop = isTauriRuntime();
  // Keep the choice and its order together across windows. The older key is
  // also used by the Web app and by browsers upgrading from the untracked value.
  const motionWrite = desktop && typeof patch.uiAnimationsEnabled === "boolean" ? `choice:${globalThis.crypto?.randomUUID?.() ?? Math.random()}:${patch.uiAnimationsEnabled}` : null;
  const recorded = motionWrite !== null && safeLocalStorageSet(UI_ANIMATIONS_WRITE_KEY, motionWrite);
  setLocalAppearance(patch);
  if (!desktop) return;
  enqueuePersistence(() => persistAppearanceWrite(patch, recorded ? motionWrite : undefined), "save");
}

export function persistAppLocale(locale: string) {
  setLocalAppearance({ locale });
  if (!isTauriRuntime()) return;
  enqueuePersistence(async () => {
    await invokeTauri("set_app_locale", { locale });
    const { emit } = await import("@tauri-apps/api/event");
    await emit("dbx:appearance-changed", { locale });
  }, "locale");
}
