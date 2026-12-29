import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { revealExportedPath } from "@/lib/export/exportPath";
import { useSettingsStore } from "@/stores/settingsStore";
import type { ToastAction } from "@/composables/useToast";
import i18n from "@/i18n";
import { translateBackendError } from "@/i18n/backend-errors";

export function shouldAutoRevealExportedFile(): boolean {
  if (!isTauriRuntime()) return false;
  try {
    const settings = useSettingsStore().editorSettings;
    return Boolean(settings?.autoOpenExportFolder);
  } catch {
    return false;
  }
}

export async function revealExportedFile(filePath: string, onError?: (error: unknown) => void): Promise<boolean> {
  const trimmed = filePath?.trim();
  if (!trimmed || !isTauriRuntime()) return false;
  try {
    await revealExportedPath(trimmed);
    return true;
  } catch (error) {
    if (onError) {
      onError(error);
    } else {
      console.warn("Failed to reveal exported file in file manager:", error);
    }
    return false;
  }
}

export interface NotifyExportCompleteOptions {
  filePath?: string | null;
  message: string;
  openFolderLabel?: string;
  toast: (msg: string, duration?: number, action?: ToastAction) => void;
  duration?: number;
}

export function notifyExportComplete(options: NotifyExportCompleteOptions): void {
  const { filePath, message, openFolderLabel, toast, duration } = options;
  const trimmed = filePath?.trim();
  const canReveal = Boolean(trimmed && isTauriRuntime());

  if (canReveal && trimmed && shouldAutoRevealExportedFile()) {
    void revealExportedFile(trimmed);
  }

  if (canReveal && trimmed && openFolderLabel) {
    const action: ToastAction = {
      label: openFolderLabel,
      onClick: async () => {
        const opened = await revealExportedFile(trimmed, (error) => {
          const { t } = i18n.global;
          toast(t("exportProgress.openFolderFailed", { message: translateBackendError(t, error) }), 5000, action);
        });
        if (opened) toast(message, duration ?? 4000, action);
      },
    };
    toast(message, duration ?? 4000, action);
  } else if (duration !== undefined) {
    toast(message, duration);
  } else {
    toast(message);
  }
}
