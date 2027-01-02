import { watch } from "vue";
import type { DesktopIconTheme } from "@/stores/settingsStore";

// The app can force a theme independently of the system. Read the native
// preference after subscribing, on system notifications and after restoring
// an icon from desktop settings while automatic appearance is still enabled.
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
      let iconChanged = false;
      // A backup or another window can replace icon_theme without changing
      // the follow setting. Observe optimistic writes and rollbacks synchronously
      // so they stay inside the refresh that initiated them.
      const stopWatchingIcon = watch(
        current,
        () => {
          if (reading) iconChanged = true;
          else void refresh();
        },
        { flush: "sync" },
      );
      onCleanup(() => {
        stopped = true;
        stopWatchingIcon();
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
            if (!pending && !stopped && enabled() && current() !== icon) {
              iconChanged = false;
              await setIcon(icon);
              // Reconcile a concurrent restore only after a successful save.
              // A failed write rolls back and must not trigger a retry loop.
              if (iconChanged && !stopped && enabled() && current() !== icon) pending = true;
            }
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
