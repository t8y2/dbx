<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Check, ChevronDown, Pipette, RotateCcw } from "@lucide/vue";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { hexToRgba } from "@/lib/common/color";
import {
  CONNECTION_GROUP_COLOR_PRESETS,
  CONNECTION_GROUP_DEFAULT_ICON,
  CONNECTION_GROUP_ICON_PRESETS,
  isDialogPresetConnectionGroupColor,
  normalizeConnectionGroupColor,
  normalizeConnectionGroupIcon,
  parseConnectionGroupCustomColorInput,
  resolveConnectionGroupIconAppearance,
  type ConnectionGroupIconKey,
} from "@/lib/sidebar/connectionGroupAppearance";

const props = defineProps<{
  open: boolean;
  groupId: string;
  initialName: string;
  initialColor?: string;
  initialIcon?: string;
}>();

const emit = defineEmits<{
  "update:open": [value: boolean];
  save: [payload: { groupId: string; name: string; color: string; icon: string }];
}>();

const { t } = useI18n();

const draftName = ref("");
const draftColor = ref("");
const customColorText = ref("");
const draftIcon = ref<ConnectionGroupIconKey>(CONNECTION_GROUP_DEFAULT_ICON);
const nameInputRef = ref<InstanceType<typeof Input> | null>(null);

function syncFromProps() {
  draftName.value = props.initialName;
  const normalizedColor = normalizeConnectionGroupColor(props.initialColor) ?? "";
  draftColor.value = normalizedColor;
  customColorText.value = normalizedColor;
  draftIcon.value = normalizeConnectionGroupIcon(props.initialIcon) ?? CONNECTION_GROUP_DEFAULT_ICON;
}

watch(
  () => [props.open, props.groupId, props.initialName, props.initialColor, props.initialIcon] as const,
  ([isOpen]) => {
    if (!isOpen) return;
    syncFromProps();
    void nextTick(() => {
      const element = nameInputRef.value?.$el as HTMLInputElement | undefined;
      element?.focus();
      element?.select();
    });
  },
  { immediate: true },
);

const isCustomColorInvalid = computed(() => {
  const trimmed = customColorText.value.trim();
  if (!trimmed) return false;
  return parseConnectionGroupCustomColorInput(trimmed) === null;
});

const isCustomColorSelected = computed(() => Boolean(draftColor.value) && !isDialogPresetConnectionGroupColor(draftColor.value));

const nativePickerValue = computed(() => {
  if (/^#[0-9a-f]{6}$/i.test(draftColor.value)) return draftColor.value;
  return "#f59e0b";
});

const previewAppearance = computed(() => resolveConnectionGroupIconAppearance(draftIcon.value, draftColor.value, true));

const previewRowStyle = computed(() => {
  const bg = hexToRgba(previewAppearance.value.color, 0.1);
  return bg ? { backgroundColor: bg } : undefined;
});

const hasCustomAppearance = computed(() => Boolean(draftColor.value) || draftIcon.value !== CONNECTION_GROUP_DEFAULT_ICON);

const canSave = computed(() => draftName.value.trim().length > 0 && !isCustomColorInvalid.value);

function selectDefaultColor() {
  draftColor.value = "";
  customColorText.value = "";
}

function selectPresetColor(color: string) {
  draftColor.value = color;
  customColorText.value = color;
}

function handleNativeColorInput(event: Event) {
  const value = (event.target as HTMLInputElement | null)?.value ?? "";
  const normalized = normalizeConnectionGroupColor(value) ?? "";
  draftColor.value = normalized;
  customColorText.value = normalized;
}

function handleCustomColorTextUpdate(value: string | number) {
  const raw = String(value);
  customColorText.value = raw;
  const trimmed = raw.trim();
  if (!trimmed) {
    draftColor.value = "";
    return;
  }
  const parsed = parseConnectionGroupCustomColorInput(trimmed);
  if (parsed) {
    draftColor.value = parsed;
  }
}

function resetAppearance() {
  draftColor.value = "";
  customColorText.value = "";
  draftIcon.value = CONNECTION_GROUP_DEFAULT_ICON;
}

function submit() {
  if (!canSave.value) return;
  emit("save", {
    groupId: props.groupId,
    name: draftName.value.trim(),
    color: draftColor.value,
    icon: draftIcon.value === CONNECTION_GROUP_DEFAULT_ICON ? "" : draftIcon.value,
  });
  emit("update:open", false);
}
</script>

<template>
  <Dialog :open="open" @update:open="emit('update:open', $event)">
    <DialogContent class="sm:max-w-[420px]" data-connection-group-edit-dialog>
      <DialogHeader>
        <DialogTitle>{{ t("connectionGroup.editGroup") }}</DialogTitle>
      </DialogHeader>

      <div class="space-y-4">
        <div data-group-edit-preview class="flex items-center gap-2 rounded-md border border-border/70 px-2.5 py-2 text-sm" :style="previewRowStyle">
          <ChevronDown class="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <component :is="previewAppearance.icon" class="h-4 w-4 shrink-0" :class="previewAppearance.colorClass" :style="previewAppearance.colorStyle" :data-preview-icon="previewAppearance.iconKey" :data-preview-color="previewAppearance.color || ''" />
          <span class="min-w-0 flex-1 truncate font-medium">{{ draftName.trim() || initialName }}</span>
        </div>

        <label class="grid gap-1.5 text-sm">
          <span class="font-medium">{{ t("connectionGroup.groupName") }}</span>
          <Input ref="nameInputRef" v-model="draftName" data-group-edit-name maxlength="80" :placeholder="t('connectionGroup.groupNamePlaceholder')" class="h-9" @keydown.enter.prevent="submit" />
        </label>

        <fieldset class="grid gap-2">
          <legend class="text-sm font-medium">{{ t("connectionGroup.iconColor") }}</legend>
          <div class="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-group-color-option=""
              class="flex h-6 w-6 items-center justify-center rounded-full border border-dashed border-border bg-transparent text-muted-foreground transition hover:scale-105"
              :class="draftColor === '' ? 'ring-2 ring-ring ring-offset-2 ring-offset-background' : ''"
              :aria-label="t('connectionGroup.defaultColor')"
              :aria-pressed="draftColor === ''"
              :title="t('connectionGroup.defaultColor')"
              @click="selectDefaultColor"
            >
              <RotateCcw class="h-3 w-3" />
            </button>
            <button
              v-for="preset in CONNECTION_GROUP_COLOR_PRESETS"
              :key="preset.value"
              type="button"
              :data-group-color-option="preset.value"
              class="flex h-6 w-6 items-center justify-center rounded-full border border-black/10 transition hover:scale-105 dark:border-white/15"
              :class="draftColor === preset.value ? 'ring-2 ring-ring ring-offset-2 ring-offset-background' : ''"
              :style="{ backgroundColor: preset.value }"
              :aria-label="t(preset.labelKey)"
              :aria-pressed="draftColor === preset.value"
              :title="t(preset.labelKey)"
              @click="selectPresetColor(preset.value)"
            >
              <Check v-if="draftColor === preset.value" class="h-3.5 w-3.5 text-white drop-shadow-[0_1px_1px_rgba(0,0,0,0.45)]" />
            </button>
          </div>

          <div class="flex items-center gap-2 pt-1">
            <label
              class="relative flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md border transition hover:opacity-90"
              :class="isCustomColorSelected ? 'border-ring ring-2 ring-ring/40' : 'border-border'"
              :style="draftColor ? { backgroundColor: draftColor } : undefined"
              :title="t('connection.colorCustom')"
            >
              <Pipette class="pointer-events-none h-3.5 w-3.5" :class="draftColor ? 'text-white drop-shadow-[0_1px_1px_rgba(0,0,0,0.5)]' : 'text-muted-foreground'" />
              <input type="color" data-group-color-picker class="absolute inset-0 h-full w-full cursor-pointer opacity-0" :value="nativePickerValue" :aria-label="t('connection.colorCustom')" @input="handleNativeColorInput" />
            </label>
            <Input :model-value="customColorText" data-group-color-input class="h-7 w-32 font-mono text-xs" placeholder="#3b82f6" :aria-label="t('connection.colorCustom')" :aria-invalid="isCustomColorInvalid" @update:model-value="handleCustomColorTextUpdate" @keydown.enter.prevent="submit" />
            <span v-if="isCustomColorInvalid" data-group-color-error class="text-xs text-destructive">
              {{ t("connectionGroup.invalidColor") }}
            </span>
          </div>
        </fieldset>

        <fieldset class="grid gap-2">
          <legend class="text-sm font-medium">{{ t("connectionGroup.icon") }}</legend>
          <div class="grid grid-cols-5 gap-1.5">
            <button
              v-for="preset in CONNECTION_GROUP_ICON_PRESETS"
              :key="preset.value"
              type="button"
              :data-group-icon-option="preset.value"
              class="flex h-9 flex-col items-center justify-center rounded-md border transition hover:bg-accent"
              :class="draftIcon === preset.value ? 'border-primary bg-primary/10 ring-1 ring-primary/40' : 'border-border/70 bg-background'"
              :aria-label="t(preset.labelKey)"
              :aria-pressed="draftIcon === preset.value"
              :title="t(preset.labelKey)"
              @click="draftIcon = preset.value"
            >
              <component :is="preset.expandedIcon ?? preset.icon" class="h-4 w-4" :class="draftIcon === preset.value ? (draftColor ? '' : 'text-amber-500') : 'text-muted-foreground'" :style="draftIcon === preset.value && draftColor ? { color: draftColor } : undefined" />
            </button>
          </div>
        </fieldset>
      </div>

      <DialogFooter class="sm:justify-between">
        <Button type="button" variant="ghost" data-group-reset-appearance class="mr-auto" :disabled="!hasCustomAppearance" @click="resetAppearance">
          {{ t("connectionGroup.resetAppearance") }}
        </Button>
        <div class="flex justify-end gap-2">
          <Button type="button" variant="outline" @click="emit('update:open', false)">{{ t("common.cancel") }}</Button>
          <Button type="button" data-group-edit-save :disabled="!canSave" @click="submit">{{ t("common.save") }}</Button>
        </div>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
