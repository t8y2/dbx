<script setup lang="ts">
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";
import { Input } from "@/components/ui/input";

const props = defineProps<{ inputId: string; hintId: string; label: string; globalValue?: number; min: number; max: number; presets: number[]; zeroLabel?: string }>();
const value = defineModel<number | undefined>({ required: true });
const inherit = defineModel<boolean | undefined>("inherit");
const { t } = useI18n();
const custom = ref(false);
const globalValue = computed(() => props.globalValue ?? props.min);
const explicitValue = computed(() => value.value ?? globalValue.value);
const zeroLabel = computed(() => props.zeroLabel ?? t("connection.timeoutUnlimited"));
const globalLabel = computed(() => t("connection.timeoutFollowGlobal", { value: globalValue.value === 0 ? zeroLabel.value : globalValue.value }));
const selection = computed(() => {
  if (inherit.value) return "global";
  if (custom.value || !props.presets.includes(explicitValue.value)) return "custom";
  return String(explicitValue.value);
});

function select(event: Event) {
  const selected = (event.target as HTMLSelectElement).value;
  inherit.value = selected === "global";
  custom.value = selected === "custom";
  if (selected === "custom") value.value ??= globalValue.value;
  if (selected !== "global" && selected !== "custom") value.value = Number(selected);
}

function normalizeCustomValue(event: FocusEvent) {
  const parsed = (event.target as HTMLInputElement).valueAsNumber;
  value.value = Number.isFinite(parsed) ? Math.min(props.max, Math.max(props.min, Math.round(parsed))) : globalValue.value;
}
</script>

<template>
  <div class="flex min-w-0 gap-2">
    <select :id="inputId" :value="selection" :aria-describedby="hintId" data-slot="select-trigger" class="h-9 min-w-0 flex-1 rounded-md border border-input bg-background px-2 text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring" @change="select">
      <option value="global">{{ globalLabel }}</option>
      <option v-for="seconds in presets" :key="seconds" :value="String(seconds)">{{ seconds === 0 ? zeroLabel : seconds }}</option>
      <option value="custom">{{ t("connection.timeoutCustom") }}</option>
    </select>
    <Input v-if="selection === 'custom'" v-model.number="value" type="number" :min="min" :max="max" step="1" :aria-label="label" :aria-describedby="hintId" class="h-9 w-28 max-w-1/2" @input.capture="custom = true" @blur="normalizeCustomValue" />
  </div>
</template>
