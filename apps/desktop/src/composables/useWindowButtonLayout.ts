import { onMounted, onUnmounted, shallowRef } from "vue";
import { DEFAULT_WINDOW_BUTTON_LAYOUT, parseWindowButtonLayout } from "@/lib/app/windowButtonLayout";
import { getPlatform } from "@/lib/backend/platform";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";

export const LINUX_WINDOW_BUTTON_LAYOUT_CHANGED_EVENT = "linux-window-button-layout-changed";

/** Side and order of the window buttons, following the Linux desktop setting live. */
export function useWindowButtonLayout() {
  const layout = shallowRef(DEFAULT_WINDOW_BUTTON_LAYOUT);
  let unlisten: (() => void) | null = null;
  let unmounted = false;

  onMounted(async () => {
    if (getPlatform() !== "linux" || !isTauriRuntime()) return;
    try {
      const [{ invoke }, { listen }] = await Promise.all([import("@tauri-apps/api/core"), import("@tauri-apps/api/event")]);
      let changed = false;
      const stop = await listen<string | null>(LINUX_WINDOW_BUTTON_LAYOUT_CHANGED_EVENT, ({ payload }) => {
        changed = true;
        layout.value = parseWindowButtonLayout(payload);
      });
      if (unmounted) {
        stop();
        return;
      }
      unlisten = stop;
      const current = await invoke<string | null>("get_linux_window_button_layout");
      // A change event received meanwhile is newer than this reply.
      if (!changed) layout.value = parseWindowButtonLayout(current);
    } catch (error) {
      console.error("[DBX][window:button-layout]", error);
    }
  });

  onUnmounted(() => {
    unmounted = true;
    unlisten?.();
  });

  return layout;
}
