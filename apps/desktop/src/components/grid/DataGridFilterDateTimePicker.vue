<script setup lang="ts">
import { computed } from "vue";
import { CalendarClock } from "@lucide/vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { DateTimePicker, formatLocalDateTime, parseLocalDateTime } from "@/components/ui/date-time-picker";

const props = defineProps<{ modelValue: string; label: string; compact?: boolean; disabled?: boolean }>();
const emit = defineEmits<{ "update:modelValue": [value: string] }>();
const { t } = useI18n();
const dateTime = computed(() => parseLocalDateTime(props.modelValue));
</script>

<template>
  <span class="inline-flex shrink-0">
    <DateTimePicker :model-value="dateTime" :disabled="disabled" :labels="{ inputLabel: label, timeLabel: 'HH:mm:ss', cancel: t('common.cancel'), apply: t('common.confirm') }" @update:model-value="(value) => emit('update:modelValue', formatLocalDateTime(value))">
      <template #trigger>
        <Button type="button" variant="outline" size="icon" :class="compact ? 'h-6 w-6 rounded-none border-0 bg-transparent shadow-none' : 'h-7 w-7'" :disabled="disabled" :title="label" :aria-label="label">
          <CalendarClock class="h-3.5 w-3.5" />
        </Button>
      </template>
    </DateTimePicker>
  </span>
</template>
