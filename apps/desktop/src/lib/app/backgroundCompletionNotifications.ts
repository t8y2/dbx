import { invoke } from "@tauri-apps/api/core";
import { watch, type Ref } from "vue";
import type { ExportTask } from "@/composables/useExportTracker";
import i18n from "@/i18n";
import { supportsBackgroundSystemNotifications } from "@/lib/backend/platform";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { useSettingsStore } from "@/stores/settingsStore";

export async function notifyBackgroundCompletion(kind: "query" | "export"): Promise<void> {
  if (!isTauriRuntime() || !supportsBackgroundSystemNotifications() || document.hasFocus()) return;
  const settings = useSettingsStore();
  if (!settings.editorSettings.notifyBackgroundCompletion) return;

  try {
    const permitted = await invoke<boolean | null>("plugin:notification|is_permission_granted");
    if (!permitted || !settings.editorSettings.notifyBackgroundCompletion || document.hasFocus()) return;
    const message = i18n.global.t(kind === "query" ? "grid.querySuccess" : "grid.exported");
    await invoke("plugin:notification|notify", { options: { title: "DBX", body: message } });
  } catch (error) {
    console.warn("[DBX][background-notification:failed]", { kind, error });
  }
}

function isCompletedManualExport(task: ExportTask): boolean {
  const exportTask = task.kind === "table-export" || task.kind === "database-export";
  const rootTask = !task.manualExportRootId || task.manualExportRootId === task.exportId;
  return exportTask && rootTask && task.status === "Done" && task.databaseExportSource !== "scheduled" && !task.restored && !task.removed;
}

export function watchExportCompletionNotifications(tasks: Ref<ExportTask[]>): void {
  if (!isTauriRuntime() || !supportsBackgroundSystemNotifications()) return;
  watch(
    () => new Set(tasks.value.filter(isCompletedManualExport).map((task) => task.exportId)),
    (completed, previous) => {
      for (const id of completed) {
        if (!previous.has(id)) {
          void notifyBackgroundCompletion("export");
          break;
        }
      }
    },
  );
}
