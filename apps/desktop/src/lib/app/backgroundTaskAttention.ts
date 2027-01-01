import { watch, type Ref } from "vue";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import type { ExportTask } from "@/composables/useExportTracker";

let clearPageReminder: (() => void) | undefined;

// Only a generic, localized status may appear outside the window. Query text,
// tab titles and connection details can all contain sensitive information.
export async function requestTaskAttention(message: string) {
  if (document.hasFocus()) return;
  if (isTauriRuntime()) {
    try {
      const { getCurrentWindow, UserAttentionType } = await import("@tauri-apps/api/window");
      if (!document.hasFocus()) await getCurrentWindow().requestUserAttention(UserAttentionType.Informational);
    } catch {
      // The in-app message remains available if the desktop shell declines.
    }
    return;
  }

  const reminder = `${message} · DBX`;
  if (document.title === reminder) return;
  clearPageReminder?.();
  const title = document.title;
  document.title = reminder;
  clearPageReminder = () => {
    if (document.title === reminder) document.title = title;
    if (clearPageReminder) window.removeEventListener("focus", clearPageReminder);
    clearPageReminder = undefined;
  };
  window.addEventListener("focus", clearPageReminder);
}

export function watchBackgroundTaskCompletion(tasks: Readonly<Ref<ExportTask[]>>, enabled: () => boolean, notify: () => void) {
  // 只比较当前窗口观察到的活动任务，历史恢复和初次开启提醒都不能补发通知。
  return watch(
    () => (enabled() ? new Set(tasks.value.filter((task) => !task.restored && task.status !== "Done" && task.status !== "Error" && task.status !== "Cancelled" && task.status !== "Cancelling")) : undefined),
    (active, previous) => {
      if (!active || !previous || document.hasFocus()) return;
      for (const task of previous) {
        if (!active.has(task) && !task.restored && (task.status === "Done" || task.status === "Error")) {
          notify();
          return;
        }
      }
    },
  );
}
