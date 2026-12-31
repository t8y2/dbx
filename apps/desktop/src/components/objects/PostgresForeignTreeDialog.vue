<script setup lang="ts">
import { ref, computed, onMounted, onBeforeUnmount } from "vue";
import { useI18n } from "vue-i18n";
import { Dialog, DialogContent, DialogTitle, DialogHeader } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { BackendErrorException, formatError } from "@/lib/backend/errorUtils";
import { executeQuery } from "@/lib/backend/api";
import { useConnectionStore } from "@/stores/connectionStore";
import { postgresForeignTree, postgresForeignNamesSql } from "@/lib/database/postgresForeignTree";
const props = defineProps<{ target: { connectionId: string; database: string } }>();
const emit = defineEmits<{ close: [] }>();
const store = useConnectionStore();
const { t } = useI18n();
const filter = ref("");
const rows = ref<unknown[][]>([]);
const busy = ref(false);
const truncated = ref(false);
const error = ref("");
const wrappers = computed(() => postgresForeignTree(rows.value, filter.value));
let disposed = false;
onBeforeUnmount(() => {
  disposed = true;
});
async function load() {
  if (busy.value) return;
  busy.value = true;
  error.value = "";
  rows.value = [];
  truncated.value = false;
  try {
    const { connectionId, database } = props.target;
    await store.ensureConnected(connectionId);
    if (disposed) return;
    const result = await executeQuery(connectionId, database, postgresForeignNamesSql, undefined, undefined, { maxRows: 5001, timeoutSecs: 15 });
    if (disposed) return;
    if (result.execution_error) throw new BackendErrorException(result.error ?? t("common.failed"));
    rows.value = result.rows.slice(0, 5000);
    truncated.value = !!result.truncated || result.rows.length > 5000;
  } catch (e) {
    if (!disposed) error.value = formatError(e);
  } finally {
    if (!disposed) busy.value = false;
  }
}
onMounted(load);
</script>
<template>
  <Dialog
    :open="true"
    @update:open="
      (v) => {
        if (!v) emit('close');
      }
    "
  >
    <DialogContent class="sm:max-w-2xl">
      <DialogHeader
        ><DialogTitle>{{ t("sidebar.foreignObjects") }} · {{ target.database }}</DialogTitle></DialogHeader
      >
      <div class="flex gap-2">
        <Input v-model="filter" :placeholder="t('grid.search')" :aria-label="t('grid.search')" /><Button :disabled="busy" variant="outline" @click="load">{{ t("common.refresh") }}</Button>
      </div>
      <p v-if="error" role="alert" class="text-destructive">{{ error }}</p>
      <p v-else-if="busy">{{ t("common.loading") }}</p>
      <p v-else-if="!wrappers.size">{{ t("sidebar.noForeignTables") }}</p>
      <div v-else class="max-h-[55vh] overflow-auto text-sm break-all">
        <details v-for="[wrapper, servers] in Array.from(wrappers)" :key="wrapper" open>
          <summary class="cursor-pointer font-medium">{{ wrapper }}</summary>
          <details v-for="[server, schemas] in Array.from(servers)" :key="server" open class="pl-4">
            <summary class="cursor-pointer">{{ server }}</summary>
            <details v-for="[schema, tables] in Array.from(schemas)" :key="schema" open class="pl-4">
              <summary class="cursor-pointer">{{ schema }} ({{ tables.length }})</summary>
              <ul class="select-text pl-5">
                <li v-for="table in tables" :key="table">{{ table }}</li>
              </ul>
            </details>
          </details>
        </details>
      </div>
      <p v-if="truncated" class="text-xs text-muted-foreground">{{ t("sidebar.foreignLimit", { count: rows.length }) }}</p>
    </DialogContent></Dialog
  >
</template>
