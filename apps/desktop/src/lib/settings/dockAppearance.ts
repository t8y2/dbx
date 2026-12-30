import { watch } from "vue";
import type { DesktopIconTheme } from "@/stores/settingsStore";

// Only the main macOS webview owns this preference. Keep the existing native
// icon enum so older clients still display the last selected Dock asset.
export function followDockAppearance(enabled: () => boolean, dark: () => boolean, current: () => DesktopIconTheme, setIcon: (icon: DesktopIconTheme) => Promise<void>) {
  let pending = Promise.resolve();
  return watch(
    () => (enabled() ? (dark() ? "black" : "default") : null),
    (icon, _previous, onCleanup) => {
      if (!icon) return;
      let stale = false;
      onCleanup(() => {
        stale = true;
      });
      pending = pending
        .then(async () => {
          if (!stale && enabled() && current() !== icon) await setIcon(icon);
        })
        .catch((error) => console.error("Unable to update the Dock icon", error));
    },
    { immediate: true },
  );
}
