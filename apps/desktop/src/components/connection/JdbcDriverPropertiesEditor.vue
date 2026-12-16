<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Plus, Trash2 } from "@lucide/vue";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import PasswordInput from "@/components/ui/PasswordInput.vue";
import { uuid } from "@/lib/common/utils";
import { parameterIsSecret } from "@/lib/connection/connectionParameterDocument";
import { countConfiguredJdbcDriverProperties, duplicateJdbcDriverPropertyKeys, hasBlankJdbcDriverPropertyKeyWithValue, type JdbcDriverPropertyRow } from "@/lib/connection/jdbcDriverProperties";

const props = withDefaults(
  defineProps<{
    modelValue: JdbcDriverPropertyRow[];
    labelClass?: string;
    disabled?: boolean;
  }>(),
  {
    labelClass: "justify-self-start text-left",
    disabled: false,
  },
);

const emit = defineEmits<{
  "update:modelValue": [rows: JdbcDriverPropertyRow[]];
}>();

const { t } = useI18n();
const tableContainerRef = ref<HTMLElement | null>(null);
// Mirror props locally so rapid/synchronous edits within the same tick never clobber each other.
const rows = ref<JdbcDriverPropertyRow[]>([...props.modelValue]);

watch(
  () => props.modelValue,
  (next) => {
    rows.value = [...next];
  },
);

const configuredCount = computed(() => countConfiguredJdbcDriverProperties(rows.value));
const duplicateKeys = computed(() => duplicateJdbcDriverPropertyKeys(rows.value));
const hasIgnoredBlankKey = computed(() => hasBlankJdbcDriverPropertyKeyWithValue(rows.value));

function commitRows(nextRows: JdbcDriverPropertyRow[]) {
  rows.value = nextRows;
  emit("update:modelValue", nextRows);
}

function addRow() {
  commitRows([...rows.value, { id: uuid(), key: "", value: "" }]);
  void nextTick(() => {
    const inputs = tableContainerRef.value?.querySelectorAll<HTMLInputElement>("[data-jdbc-driver-property-key]");
    inputs?.[inputs.length - 1]?.focus();
  });
}

function updateRow(id: string, field: "key" | "value", value: string | number | undefined) {
  const text = value == null ? "" : String(value);
  commitRows(rows.value.map((row) => (row.id === id ? { ...row, [field]: text } : row)));
}

function removeRow(id: string) {
  commitRows(rows.value.filter((row) => row.id !== id));
}

function isDuplicateKey(key: string): boolean {
  const trimmed = key.trim();
  return !!trimmed && duplicateKeys.value.has(trimmed);
}
</script>

<template>
  <div data-jdbc-driver-properties-editor class="grid grid-cols-4 items-start gap-4">
    <Label :class="props.labelClass">{{ t("connection.jdbcDriverProperties") }}</Label>
    <div ref="tableContainerRef" class="col-span-3 overflow-hidden rounded-md border bg-muted/10">
      <div class="flex items-center justify-between gap-2 px-3 py-2" :class="rows.length > 0 ? 'border-b bg-muted/20' : ''">
        <div class="flex min-w-0 items-center gap-2">
          <Badge variant="outline" class="h-5 shrink-0 rounded-full px-2 text-[10px] font-medium">
            {{ t("connection.jdbcDriverPropertiesCount", { count: configuredCount }) }}
          </Badge>
          <span class="truncate text-xs text-muted-foreground" :title="t('connection.jdbcDriverPropertiesHint')">
            {{ t("connection.jdbcDriverPropertiesHint") }}
          </span>
        </div>
        <Button type="button" variant="outline" size="sm" class="h-7 shrink-0 gap-1 px-2.5 text-xs" :disabled="props.disabled" data-jdbc-driver-property-add @click="addRow">
          <Plus class="h-3.5 w-3.5" />
          {{ t("connection.jdbcDriverPropertiesAdd") }}
        </Button>
      </div>

      <template v-if="rows.length > 0">
        <div class="grid grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)_2rem] gap-2 border-b bg-muted/20 px-2.5 py-1.5 text-[11px] font-medium text-muted-foreground">
          <span>{{ t("connection.jdbcDriverPropertiesKey") }}</span>
          <span>{{ t("connection.jdbcDriverPropertiesValue") }}</span>
          <span class="sr-only">{{ t("connection.jdbcDriverPropertiesRemove") }}</span>
        </div>

        <div class="max-h-52 divide-y overflow-y-auto bg-background/60">
          <div v-for="row in rows" :key="row.id" data-jdbc-driver-property-row class="grid grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)_2rem] items-center gap-2 px-2.5 py-1.5">
            <Input
              :model-value="row.key"
              :disabled="props.disabled"
              data-jdbc-driver-property-key
              class="h-8 font-mono text-xs"
              :class="isDuplicateKey(row.key) ? 'border-amber-500/70 focus-visible:ring-amber-500/40' : ''"
              :placeholder="t('connection.jdbcDriverPropertiesKeyPlaceholder')"
              :aria-label="t('connection.jdbcDriverPropertiesKey')"
              spellcheck="false"
              autocomplete="off"
              @update:model-value="updateRow(row.id, 'key', $event)"
            />
            <PasswordInput
              v-if="parameterIsSecret(row.key)"
              :model-value="row.value"
              :disabled="props.disabled"
              data-jdbc-driver-property-value
              input-class="h-8 font-mono text-xs"
              :placeholder="t('connection.jdbcDriverPropertiesValuePlaceholder')"
              :aria-label="t('connection.jdbcDriverPropertiesValue')"
              autocomplete="off"
              @update:model-value="updateRow(row.id, 'value', $event)"
            />
            <Input
              v-else
              :model-value="row.value"
              :disabled="props.disabled"
              data-jdbc-driver-property-value
              class="h-8 font-mono text-xs"
              :placeholder="t('connection.jdbcDriverPropertiesValuePlaceholder')"
              :aria-label="t('connection.jdbcDriverPropertiesValue')"
              spellcheck="false"
              autocomplete="off"
              @update:model-value="updateRow(row.id, 'value', $event)"
            />
            <Button
              type="button"
              variant="ghost"
              size="icon"
              class="h-8 w-8 shrink-0 text-muted-foreground hover:text-destructive"
              :disabled="props.disabled"
              data-jdbc-driver-property-remove
              :aria-label="t('connection.jdbcDriverPropertiesRemove')"
              :title="t('connection.jdbcDriverPropertiesRemove')"
              @click="removeRow(row.id)"
            >
              <Trash2 class="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>

        <p v-if="duplicateKeys.size > 0" role="status" data-jdbc-driver-property-duplicate-warning class="border-t bg-amber-500/5 px-3 py-1.5 text-[11px] leading-4 text-amber-700 dark:text-amber-400">
          {{ t("connection.jdbcDriverPropertiesDuplicateHint", { keys: Array.from(duplicateKeys).join(", ") }) }}
        </p>
        <p v-if="hasIgnoredBlankKey" role="status" data-jdbc-driver-property-blank-hint class="border-t px-3 py-1.5 text-[11px] leading-4 text-muted-foreground">
          {{ t("connection.jdbcDriverPropertiesBlankKeyHint") }}
        </p>
      </template>
    </div>
  </div>
</template>
