import { computed, ref } from "vue";
import { APP_THEME_PALETTE_STORAGE_KEY, normalizeAppThemePalette } from "@/lib/app/appTheme";
import { APP_NAVICAT_MENUBAR_COLLAPSED_STORAGE_KEY, APP_NAVICAT_PREV_PALETTE_STORAGE_KEY, APP_UI_SHELL_STORAGE_KEY, normalizeAppUiShell, parseNavicatMenuBarCollapsed, resolveInitialUiShell, type AppUiShell } from "@/lib/app/uiShell";
import { safeLocalStorageGet, safeLocalStorageSet } from "@/lib/backend/safeStorage";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { useTheme } from "@/composables/useTheme";

export type { AppUiShell };

export interface SharedUiShellPatch {
  uiShell?: AppUiShell;
  menuBarCollapsed?: boolean;
}

export const UI_SHELL_CHANGED_EVENT = "dbx:ui-shell-changed";

const storedUiShell = safeLocalStorageGet(APP_UI_SHELL_STORAGE_KEY);
const uiShell = ref<AppUiShell>(resolveInitialUiShell(storedUiShell, safeLocalStorageGet(APP_THEME_PALETTE_STORAGE_KEY)));
if (storedUiShell === null) {
  safeLocalStorageSet(APP_UI_SHELL_STORAGE_KEY, uiShell.value);
}
const isNavicatShell = computed(() => uiShell.value === "navicat");
const menuBarCollapsed = ref<boolean>(parseNavicatMenuBarCollapsed(safeLocalStorageGet(APP_NAVICAT_MENUBAR_COLLAPSED_STORAGE_KEY)));

let isListeningForStorage = false;

function applyUiShell() {
  if (typeof document === "undefined") return;
  document.documentElement.dataset.uiShell = uiShell.value;
}

function broadcastUiShellChange(patch: SharedUiShellPatch) {
  if (!isTauriRuntime()) return;
  void import("@tauri-apps/api/event").then(({ emit }) => emit(UI_SHELL_CHANGED_EVENT, patch)).catch(() => {});
}

export function applySharedUiShell(patch: SharedUiShellPatch) {
  if (patch.uiShell === "navicat" || patch.uiShell === "dbx") {
    uiShell.value = patch.uiShell;
    applyUiShell();
  }
  if (typeof patch.menuBarCollapsed === "boolean") {
    menuBarCollapsed.value = patch.menuBarCollapsed;
  }
}

function setupStorageSyncListener() {
  if (isListeningForStorage || typeof window === "undefined") return;
  window.addEventListener("storage", (event: StorageEvent) => {
    if (event.key === APP_UI_SHELL_STORAGE_KEY) {
      if (event.newValue === "navicat" || event.newValue === "dbx") {
        applySharedUiShell({ uiShell: event.newValue });
      }
    } else if (event.key === APP_NAVICAT_MENUBAR_COLLAPSED_STORAGE_KEY) {
      applySharedUiShell({ menuBarCollapsed: parseNavicatMenuBarCollapsed(event.newValue) });
    }
  });
  isListeningForStorage = true;
}

function setUiShell(next: AppUiShell, options?: { syncPalette?: boolean }) {
  const normalized = normalizeAppUiShell(next);
  const previous = uiShell.value;
  uiShell.value = normalized;
  safeLocalStorageSet(APP_UI_SHELL_STORAGE_KEY, normalized);

  if (options?.syncPalette !== false) {
    const theme = useTheme();
    if (previous !== "navicat" && normalized === "navicat") {
      const currentSavedPalette = theme.savedThemePalette.value;
      if (currentSavedPalette !== "navicat") {
        safeLocalStorageSet(APP_NAVICAT_PREV_PALETTE_STORAGE_KEY, currentSavedPalette);
      }
      theme.clearThemePalettePreview();
      theme.setThemePalette("navicat");
    } else if (previous === "navicat" && normalized === "dbx") {
      if (theme.savedThemePalette.value === "navicat" || theme.themePalette.value === "navicat") {
        const previousPaletteRaw = safeLocalStorageGet(APP_NAVICAT_PREV_PALETTE_STORAGE_KEY);
        const restored = previousPaletteRaw && previousPaletteRaw !== "navicat" ? normalizeAppThemePalette(previousPaletteRaw) : "pearl";
        theme.clearThemePalettePreview();
        theme.setThemePalette(restored);
      }
    }
  }

  applyUiShell();
  broadcastUiShellChange({ uiShell: normalized });
}

function setMenuBarCollapsed(collapsed: boolean) {
  menuBarCollapsed.value = Boolean(collapsed);
  safeLocalStorageSet(APP_NAVICAT_MENUBAR_COLLAPSED_STORAGE_KEY, menuBarCollapsed.value ? "true" : "false");
  broadcastUiShellChange({ menuBarCollapsed: menuBarCollapsed.value });
}

function toggleMenuBarCollapsed() {
  setMenuBarCollapsed(!menuBarCollapsed.value);
}

if (typeof document !== "undefined") {
  applyUiShell();
}
setupStorageSyncListener();

export function useUiShell() {
  setupStorageSyncListener();
  return {
    uiShell,
    isNavicatShell,
    menuBarCollapsed,
    applyUiShell,
    setUiShell,
    setMenuBarCollapsed,
    toggleMenuBarCollapsed,
  };
}
