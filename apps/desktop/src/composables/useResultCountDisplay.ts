import { computed } from "vue";
import { useI18n } from "vue-i18n";
import { useSettingsStore } from "@/stores/settingsStore";

export function useResultCountDisplay() {
  const { locale } = useI18n();
  const settingsStore = useSettingsStore();
  const groupedCount = computed(() => new Intl.NumberFormat(locale.value, { useGrouping: true }));

  return (count: number | undefined) => {
    return settingsStore.editorSettings.globalNumberGrouping && typeof count === "number" ? groupedCount.value.format(count) : count;
  };
}
