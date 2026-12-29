import { useLocalStorage } from "@vueuse/core";
import { ref, watch } from "vue";

export function useDuplicateColumnNotice(getResult: () => unknown) {
  const hiddenDay = useLocalStorage("dbx.grid.duplicateColumnNotice.hiddenDay", "", { writeDefaults: false });
  const duplicateWarningDismissed = ref(false);

  // Recheck the local calendar day on new results without reopening an idle grid at midnight.
  watch(
    [getResult, hiddenDay],
    () => {
      duplicateWarningDismissed.value = hiddenDay.value === new Date().toDateString();
    },
    { immediate: true },
  );

  function hideDuplicateWarningToday() {
    hiddenDay.value = new Date().toDateString();
  }

  return { duplicateWarningDismissed, hideDuplicateWarningToday };
}
