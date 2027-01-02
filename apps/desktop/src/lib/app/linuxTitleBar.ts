import { ref } from "vue";
import type { WindowControlsStyle } from "@/stores/settingsStore";

// Keep a Linux preference in synced settings, but show the effective choice
// when the settings dialog has no Linux-only item on the current platform.
export function displayedWindowControlsStyle(style: WindowControlsStyle, platform: string): WindowControlsStyle {
  return style === "linux-system" && platform !== "linux" ? "native" : style;
}

// Each Tauri window has its own JS context. The main window publishes the
// effective decoration state only once the window manager accepts the change.
export const nativeLinuxTitleBar = ref(false);

export function createDecorationQueue(apply: (enabled: boolean) => Promise<boolean>, reportError: (error: unknown) => void) {
  let pending = Promise.resolve();
  return (enabled: boolean) => {
    pending = pending.then(async () => {
      try {
        nativeLinuxTitleBar.value = await apply(enabled);
      } catch (error) {
        reportError(error);
      }
    });
    return pending;
  };
}
