import { useToast } from "@/composables/useToast";
import i18n from "@/i18n";

export async function runSidebarConnectionBatch(ids: readonly string[], run: (id: string) => Promise<unknown>, label: "contextMenu.openConnection" | "contextMenu.closeConnection") {
  if (ids.length < 2) return Promise.allSettled(ids.map((id) => run(id)));

  const { toast, dismissToast, persistentMessages } = useToast();
  let completed = 0;
  let failed = 0;
  let toastId: number | undefined;
  const message = () => {
    const counts = i18n.global.t("exportProgress.multiDbTargets", { completed, total: ids.length, success: completed - failed, failed });
    return `${i18n.global.t(label)} · ${counts}`;
  };
  // 快速完成的操作只展示原有的结束提示。进度由当前批次持有，用户关闭后不再弹出。
  const timer = setTimeout(() => {
    toastId = toast(message(), { persistent: true, loading: true });
  }, 250);
  try {
    return await Promise.allSettled(
      ids.map(async (id) => {
        try {
          return await run(id);
        } catch (error) {
          failed++;
          throw error;
        } finally {
          completed++;
          if (toastId !== undefined) {
            const entry = persistentMessages.value.find((item) => item.id === toastId);
            if (entry) entry.message = message();
          }
        }
      }),
    );
  } finally {
    clearTimeout(timer);
    if (toastId !== undefined) dismissToast(toastId);
  }
}
