import { defineStore } from "pinia";
import { shallowRef, watch } from "vue";
import type { SqlResultList } from "@/lib/sql/sqlResultList";
import { useSettingsStore } from "./settingsStore";

export const useSqlResultListStore = defineStore("sqlResultList", () => {
  const settings = useSettingsStore();
  const list = shallowRef<SqlResultList>();

  // 变量只在当前窗口保留一份。格式规则变化时作废旧值，避免从临时变量绕过新设置的遮罩。
  watch(
    list,
    (current, _, onCleanup) => {
      if (!current) return;
      onCleanup(watch([() => settings.editorSettings.columnFormatters, () => settings.editorSettings.customColumnFormatters], () => (list.value = undefined), { deep: true, flush: "sync" }));
    },
    { flush: "sync" },
  );
  return { list };
});
