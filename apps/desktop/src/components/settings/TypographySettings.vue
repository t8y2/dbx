<script setup lang="ts">
import { computed, ref, useId } from "vue";
import { useI18n } from "vue-i18n";
import { RotateCcw } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { normalizeTypographyFamilyInput, normalizeTypographySize, readableFontFamily, SYSTEM_UI_FONT_FAMILY, TYPOGRAPHY_CATEGORIES, typographyDefaults, typographyFontFamilyForName, type TypographyCategory, type TypographySettings } from "@/lib/app/appFonts";
import { buildFontFamilyOptions, displayFontFamily, loadSystemFontNames } from "@/lib/app/fontFamilyOptions";

const props = defineProps<{ draft: TypographySettings; highlightClass: (target: string) => string }>();
const emit = defineEmits<{
  change: [patch: Partial<TypographySettings>];
  preview: [font: string];
  highlight: [font: string | undefined];
  restorePreview: [];
}>();

const { t } = useI18n();
const id = useId();
const sizeDrafts = ref<Partial<Record<TypographyCategory, string>>>({});
const systemFonts = ref<string[]>([]);
const systemFontsLoading = ref(false);
let systemFontsLoaded = false;

const rows = computed(() =>
  (Object.keys(TYPOGRAPHY_CATEGORIES) as TypographyCategory[]).map((role) => {
    const { familyKey, sizeKey, family, size, min, max } = TYPOGRAPHY_CATEGORIES[role];
    const selectedFamily = props.draft[familyKey] || family;
    const options = role === "code" ? buildFontFamilyOptions(systemFonts.value, [selectedFamily]) : [...new Set([family, SYSTEM_UI_FONT_FAMILY, selectedFamily, ...systemFonts.value.map((name) => typographyFontFamilyForName(role, name))])];
    return { role, familyKey, sizeKey, family, size, min, max, selectedFamily, selectedSize: props.draft[sizeKey], options };
  }),
);

function fontLabel(value: string, role: TypographyCategory): string {
  if (value === SYSTEM_UI_FONT_FAMILY) return t("settings.uiFontSystemDefault");
  if (role !== "code" && value === TYPOGRAPHY_CATEGORIES[role].family) return t("settings.uiFontAppDefault");
  return displayFontFamily(value);
}

async function onFontOpen(role: TypographyCategory, open: boolean) {
  if (!open) {
    if (role === "operation") emit("restorePreview");
    return;
  }
  if (systemFontsLoaded || systemFontsLoading.value) return;
  systemFontsLoading.value = true;
  try {
    systemFonts.value = await loadSystemFontNames();
    systemFontsLoaded = true;
  } catch {
    // Presets and custom input are available without the system font list.
  } finally {
    systemFontsLoading.value = false;
  }
}

function changeSize(role: TypographyCategory, event: Event) {
  const input = event.target as HTMLInputElement;
  const size = normalizeTypographySize(role, input.valueAsNumber);
  delete sizeDrafts.value[role];
  input.value = String(size);
  emit("change", { [TYPOGRAPHY_CATEGORIES[role].sizeKey]: size });
}

function resetRole(role: TypographyCategory) {
  const { sizeKey, familyKey, size, family } = TYPOGRAPHY_CATEGORIES[role];
  emit("change", { [sizeKey]: size, [familyKey]: family });
}
</script>

<template>
  <div class="grid min-w-0 grid-cols-[repeat(auto-fit,minmax(min(100%,22rem),1fr))] gap-3">
    <fieldset v-for="row in rows" :key="row.role" class="min-w-0 space-y-2 rounded-md border px-3 pb-3" :class="highlightClass(`appearance-typography-${row.role}`)" :data-settings-search-id="`appearance-typography-${row.role}`">
      <legend class="px-1 text-sm font-medium">{{ t(`settings.typographyCategories.${row.role}`) }}</legend>
      <div class="flex flex-wrap items-end gap-x-3 gap-y-2">
        <div class="min-w-0 flex-[2_1_9rem] space-y-1">
          <Label :for="`${id}-${row.role}-family`">{{ t("settings.typographyFontFamily") }}</Label>
          <SearchableSelect
            :trigger-id="`${id}-${row.role}-family`"
            :model-value="row.selectedFamily"
            :options="row.options"
            :loading="systemFontsLoading"
            :placeholder="t('settings.selectFont')"
            :search-placeholder="t('settings.searchFont')"
            :empty-text="t('settings.noFontsFound')"
            :loading-text="t('settings.loadingFonts')"
            :display-name="(value) => fontLabel(value, row.role)"
            :normalize-custom="(value) => normalizeTypographyFamilyInput(row.role, value)"
            allow-custom
            content-class="w-[var(--reka-popover-trigger-width)] min-w-[min(14rem,90vw)]"
            @update:model-value="(family) => emit('change', { [row.familyKey]: family })"
            @update:open="(open) => onFontOpen(row.role, open)"
            @option-hover="(font) => row.role === 'operation' && emit('preview', font)"
            @option-highlight="(font) => row.role === 'operation' && emit('highlight', font)"
            @option-leave="row.role === 'operation' && emit('restorePreview')"
          >
            <template #trigger-label="{ label }">
              <span class="truncate" :style="{ fontFamily: row.selectedFamily }">{{ label }}</span>
            </template>
            <template #option-label="{ option, label }">
              <span class="truncate" :style="{ fontFamily: option }">{{ label }}</span>
            </template>
            <template #custom-option-label="{ value }">
              <span class="truncate" :style="{ fontFamily: value }">{{ t("settings.useCustomFont", { font: readableFontFamily(value) }) }}</span>
            </template>
          </SearchableSelect>
        </div>
        <div class="min-w-0 flex-[1_0_5rem] space-y-1">
          <Label :for="`${id}-${row.role}-size`">{{ t("settings.fontSize") }}</Label>
          <div class="flex min-w-0 items-center gap-1.5">
            <Input
              :id="`${id}-${row.role}-size`"
              type="number"
              :model-value="sizeDrafts[row.role] ?? row.selectedSize"
              :min="row.min"
              :max="row.max"
              :step="row.role === 'code' ? 'any' : 1"
              class="h-8 min-w-0"
              @input="sizeDrafts[row.role] = ($event.target as HTMLInputElement).value"
              @change="changeSize(row.role, $event)"
              @blur="delete sizeDrafts[row.role]"
            />
            <span class="text-xs text-muted-foreground">px</span>
          </div>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          class="shrink-0"
          :disabled="row.selectedSize === row.size && row.selectedFamily === row.family"
          :title="t('settings.reset')"
          :aria-label="`${t('settings.reset')} · ${t(`settings.typographyCategories.${row.role}`)}`"
          @click="resetRole(row.role)"
        >
          <RotateCcw class="size-4" />
        </Button>
      </div>
      <div class="break-words rounded bg-muted/40 px-2 py-1.5 [overflow-wrap:anywhere]" :style="{ fontFamily: row.selectedFamily, fontSize: `${row.selectedSize}px`, lineHeight: 1.4 }">
        {{ t(`settings.typographySamples.${row.role}`) }}
      </div>
    </fieldset>
    <Button type="button" variant="outline" size="sm" class="col-span-full justify-self-end" :disabled="rows.every((row) => row.selectedSize === row.size && row.selectedFamily === row.family)" @click="emit('change', typographyDefaults())">
      <RotateCcw class="size-4" />
      {{ t("settings.typographyResetAll") }}
    </Button>
  </div>
</template>
