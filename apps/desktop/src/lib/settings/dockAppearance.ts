import { watch } from "vue";
import type { DesktopIconTheme } from "@/stores/settingsStore";

// WebView media queries follow the forced app theme on macOS. Read the native
// preference only while enabled, scheduling each check after the previous one.
export function followDockAppearance(enabled: () => boolean, readSystemDark: () => Promise<boolean>, current: () => DesktopIconTheme, setIcon: (icon: DesktopIconTheme) => Promise<void>) {
  return watch(
    enabled,
    (active, _previous, onCleanup) => {
      if (!active) return;
      let stopped = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      onCleanup(() => {
        stopped = true;
        clearTimeout(timer);
      });
      async function refresh() {
        try {
          const icon = (await readSystemDark()) ? "black" : "default";
          if (!stopped && enabled() && current() !== icon) await setIcon(icon);
        } catch (error) {
          console.error("Unable to update the Dock icon", error);
        } finally {
          if (!stopped) timer = setTimeout(refresh, 5000);
        }
      }
      void refresh();
    },
    { immediate: true },
  );
}
