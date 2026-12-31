import { watch } from "vue";
import type { DesktopIconTheme } from "@/stores/settingsStore";

// The app can force a theme independently of the system. Read the native
// preference after subscribing, then only on actual system notifications.
export function followDockAppearance(enabled: () => boolean, readSystemDark: () => Promise<boolean>, current: () => DesktopIconTheme, setIcon: (icon: DesktopIconTheme) => Promise<void>, listen: (refresh: () => void) => Promise<() => void>) {
  return watch(
    enabled,
    (active, _previous, onCleanup) => {
      if (!active) return;
      let stopped = false;
      let unlisten: (() => void) | undefined;
      let retry: ReturnType<typeof setTimeout> | undefined;
      let reading = false;
      let pending = false;
      onCleanup(() => {
        stopped = true;
        clearTimeout(retry);
        unlisten?.();
      });
      async function refresh() {
        if (stopped || !enabled()) return;
        pending = true;
        if (reading) return;
        reading = true;
        while (pending && !stopped && enabled()) {
          pending = false;
          try {
            const icon = (await readSystemDark()) ? "black" : "default";
            if (!pending && !stopped && enabled() && current() !== icon) await setIcon(icon);
          } catch (error) {
            console.error("Unable to update the Dock icon", error);
          }
        }
        reading = false;
      }
      async function start() {
        try {
          const remove = await listen(() => void refresh());
          if (stopped) {
            remove();
            return;
          }
          unlisten = remove;
        } catch (error) {
          if (stopped) return;
          console.error("Unable to observe the system appearance", error);
          // A transient IPC startup failure should not disable future changes.
          retry = setTimeout(start, 5000);
        }
        await refresh();
      }
      void start();
    },
    { immediate: true },
  );
}
