<script setup lang="ts">
import { computed, nextTick, ref } from "vue";
import { useI18n } from "vue-i18n";
import { useOracleDatapumpTask, type OracleDatapumpTaskState } from "@/composables/useOracleDatapumpTask";
import { useDialogSources } from "@/composables/useDialogSources";
import { useViewportDrag } from "@/composables/useViewportDrag";
import TaskPill from "@/components/common/TaskPill.vue";

// 常驻右下角的任务药丸（独立于对话框生命周期）：
// 对话框打开且非最小化时，隐藏"正在对话框里展示"的那个任务；
// 其余任务一律显示。药丸只能由用户手动关闭，任何情况都不自动消失。

const { t } = useI18n();
const dpTask = useOracleDatapumpTask();
const dialogs = useDialogSources();

const pills = computed(() => {
  const viewingActive = dpTask.dialogOpen.value && !dpTask.dialogMinimized.value;
  return dpTask.tasks.value.filter((task) => !(viewingActive && task.taskId === dpTask.activeTaskId.value));
});

function restore(taskId: string) {
  const task = dpTask.tasks.value.find((item) => item.taskId === taskId);
  if (!task) return;
  dialogs.oracleDatapumpPrefillConnectionId.value = task.connectionId;
  dialogs.oracleDatapumpPrefillDatabase.value = task.database;
  dialogs.oracleDatapumpMode.value = task.kind;
  // 对话框可能处于最小化态：必须取消最小化否则内容不显示。
  dpTask.dialogMinimized.value = false;
  dpTask.focusTask(taskId);
  dialogs.showOracleDatapumpDialog.value = true;
  // 对话框挂载时 resetConfigure 会覆盖 activeTaskId；nextTick 后再设一次。
  nextTick(() => {
    dpTask.focusTask(taskId);
  });
}

function pillState(task: OracleDatapumpTaskState): "running" | "success" | "error" {
  return task.running ? "running" : task.progress?.status === "Done" ? "success" : "error";
}

function pillLabel(task: OracleDatapumpTaskState): string {
  const title = t(task.kind === "export" ? "oracleDatapump.exportTitle" : "oracleDatapump.importTitle");
  const status = task.running ? (task.progress?.percent != null ? `${Math.round(task.progress.percent)}%` : "…") : task.error || task.progress?.status === "Error" ? t("oracleDatapump.failed") : t("oracleDatapump.done");
  return `${title} · ${status}`;
}

// 整堆拖拽：行为统一在 useViewportDrag（表格导入药丸共用同一实现）——
// 视口内钳制、按钮不触发拖拽、会话内有效不持久化。
const stackRef = ref<HTMLElement | null>(null);
const { style: pillDragStyle, startDrag: startPillDrag } = useViewportDrag(stackRef);
</script>

<template>
  <Teleport to="body">
    <div v-if="pills.length > 0" ref="stackRef" class="fixed bottom-4 right-4 z-[100] flex max-w-[calc(100vw-2rem)] flex-col gap-2" :style="pillDragStyle">
      <TaskPill
        v-for="task in pills"
        :key="task.taskId"
        :state="pillState(task)"
        :label="pillLabel(task)"
        :detail="task.dumpfile"
        :warning-title="task.running ? t('oracleDatapump.backgroundWarning') : undefined"
        :close-label="t('common.close')"
        :show-restore="false"
        show-close
        class="dbx-floating-drag-handle"
        @pointerdown="startPillDrag"
        @click="restore(task.taskId)"
        @close="dpTask.dismiss(task.taskId)"
      />
    </div>
  </Teleport>
</template>
