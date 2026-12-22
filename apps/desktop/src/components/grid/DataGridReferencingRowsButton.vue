<script setup lang="ts">
import { computed } from "vue";
import { useI18n } from "vue-i18n";
import { ArrowDownLeft, RotateCw } from "@lucide/vue";
import type { ReferencingTarget } from "@/lib/dataGrid/dataGridReferencingRows";

const { t } = useI18n();
const props = defineProps<{ targets: ReferencingTarget[]; canRetry?: boolean }>();
const emit = defineEmits<{ navigate: [target?: ReferencingTarget] }>();
const directTarget = computed(() => (props.targets.length === 1 ? props.targets[0] : undefined));
const label = computed(() => {
  if (props.canRetry) return `${t("grid.referencingRows")} · ${t("common.retry")}`;
  return directTarget.value ? t("grid.foreignKeyNavigate", { table: directTarget.value.table }) : t("grid.referencingRows");
});
</script>

<template>
  <button
    v-if="targets.length || canRetry"
    type="button"
    class="flex h-5 w-5 items-center justify-center rounded bg-background/90 text-muted-foreground shadow-sm ring-1 ring-border hover:text-foreground"
    :title="label"
    :aria-label="label"
    @mousedown.stop
    @click.stop="emit('navigate', directTarget)"
  >
    <RotateCw v-if="canRetry" class="h-3 w-3" />
    <ArrowDownLeft v-else class="h-3 w-3" />
  </button>
</template>
