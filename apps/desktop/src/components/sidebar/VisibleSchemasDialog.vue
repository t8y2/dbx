<script setup lang="ts">
import { computed, ref, shallowRef, useId, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Loader2 } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { isSystemSchemaName } from "@/lib/database/visibleDatabases";
import type { DatabaseType } from "@/types/database";
import { initialVisibleSchemaSelection, selectVisibleSchemas } from "./visibleSchemasDialogState";
import SchemaSelectionList from "./SchemaSelectionList.vue";

const props = defineProps<{
  open: boolean;
  connectionName: string;
  databaseType?: DatabaseType;
  username?: string;
  draftSchemaNames?: string[];
  draftInitialSelection?: string[];
  systemSchemaNames?: ReadonlySet<string>;
  draftLoading?: boolean;
  draftError?: string;
  applyToOtherDatabases?: (selectedNames: string[]) => Promise<void>;
}>();

const emit = defineEmits<{
  "update:open": [value: boolean];
  "draft:save": [selectedNames: string[]];
}>();

const { t } = useI18n();
const selectedNames = shallowRef<Set<string>>(new Set());
const applyAcrossDatabases = ref(false);
const batchSaving = ref(false);
const batchSaveError = ref("");
const databaseScopeHintId = useId();

const isLoadingState = computed(() => props.draftLoading);
const errorMessageState = computed(() => props.draftError || "");
const allSchemaNames = computed(() => props.draftSchemaNames || []);

const canSaveSelection = computed(() => !isLoadingState.value && !errorMessageState.value);

watch(
  () => props.open,
  (open) => {
    if (!open) return;
    applyAcrossDatabases.value = false;
    batchSaveError.value = "";
    initializeSelection(allSchemaNames.value, props.draftInitialSelection);
  },
  { immediate: true },
);

function initializeSelection(names: string[], configured: string[] | undefined) {
  const hasExplicitSelection = Array.isArray(configured);
  const initial = hasExplicitSelection ? initialVisibleSchemaSelection(names, configured) : selectVisibleSchemas(names.filter((name) => !(props.systemSchemaNames?.has(name) ?? isSystemSchemaName(props.databaseType, name))));
  selectedNames.value = initial;
}

async function saveSelection() {
  if (!canSaveSelection.value || batchSaving.value) return;
  const selected = [...selectedNames.value];
  if (selected.length && applyAcrossDatabases.value && props.applyToOtherDatabases) {
    batchSaving.value = true;
    batchSaveError.value = "";
    try {
      await props.applyToOtherDatabases(selected);
    } catch (error) {
      batchSaveError.value = error instanceof Error ? error.message : String(error);
      return;
    } finally {
      batchSaving.value = false;
    }
  } else {
    emit("draft:save", selected);
  }
  emit("update:open", false);
}
</script>

<template>
  <Dialog
    :open="open"
    @update:open="
      (value: boolean) => {
        if (!batchSaving) emit('update:open', value);
      }
    "
  >
    <DialogContent class="overflow-y-auto sm:max-w-[720px]">
      <DialogHeader>
        <DialogTitle>{{ t("visibleSchemas.title") }}</DialogTitle>
        <p class="text-sm text-muted-foreground">
          {{ t("visibleSchemas.description", { connection: connectionName }) }}
        </p>
      </DialogHeader>

      <div v-if="isLoadingState || errorMessageState" class="h-72 min-h-24 overflow-y-auto rounded-md border bg-background/50 p-1">
        <div v-if="isLoadingState" class="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground">
          <Loader2 class="h-4 w-4 animate-spin" />
          {{ t("common.loading") }}
        </div>
        <div v-else-if="errorMessageState" class="p-3 text-sm text-destructive">
          {{ t("visibleSchemas.loadFailed", { message: errorMessageState }) }}
        </div>
      </div>
      <SchemaSelectionList v-else :key="String(open)" v-model="selectedNames" :names="allSchemaNames" :database-type="databaseType" :system-names="systemSchemaNames" :disabled="batchSaving" />

      <div v-if="props.applyToOtherDatabases" class="space-y-1">
        <label class="flex items-center gap-2 text-sm">
          <input v-model="applyAcrossDatabases" type="checkbox" class="h-3.5 w-3.5 shrink-0 accent-primary" :aria-describedby="databaseScopeHintId" :disabled="!canSaveSelection || !selectedNames.size || batchSaving" />
          {{ t("visibleSchemas.applyToOtherDatabases") }}
        </label>
        <p :id="databaseScopeHintId" class="pl-5 text-xs text-muted-foreground">{{ t("visibleSchemas.applyToOtherDatabasesHint") }}</p>
        <p v-if="batchSaveError" role="alert" class="text-xs text-destructive">{{ t("visibleSchemas.batchSaveFailed", { message: batchSaveError }) }}</p>
      </div>

      <DialogFooter class="shrink-0">
        <Button type="button" variant="outline" :disabled="batchSaving" @click="emit('update:open', false)">{{ t("dangerDialog.cancel") }}</Button>
        <Button type="button" :disabled="!canSaveSelection || batchSaving" @click="saveSelection">
          <Loader2 v-if="batchSaving" class="mr-1.5 h-4 w-4 animate-spin" />
          {{ t("visibleSchemas.save") }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
