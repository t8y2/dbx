<script setup lang="ts">
import { computed, markRaw, onBeforeUnmount, ref, shallowRef, useId, watch } from "vue";
import { useI18n } from "vue-i18n";
import { VueFlow, type NodeTypesObject } from "@vue-flow/core";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { translateBackendError } from "@/i18n/backend-errors";
import { multiDatabaseGraph, readDiagramDatabases } from "@/lib/diagram/multiDatabaseDiagram";
import type { DiagramTable } from "@/lib/diagram/erDiagram";
import TableNode from "./TableNode.vue";

const props = defineProps<{
  database: string;
  databases: string[];
  read: (database: string, active: () => boolean) => Promise<DiagramTable[]>;
}>();
const emit = defineEmits<{ close: [] }>();
const { t } = useI18n();
const id = useId();
const nodeTypes = { table: markRaw(TableNode) } as NodeTypesObject;
const selected = ref(props.database && props.databases.includes(props.database) ? [props.database] : []);
const tables = shallowRef<DiagramTable[]>([]);
const loading = ref(false);
const error = ref("");
const search = ref("");
const graph = computed(() => multiDatabaseGraph(tables.value, search.value));
let generation = 0;
function reset() {
  generation++;
  loading.value = false;
  error.value = "";
  tables.value = [];
  search.value = "";
}
watch(selected, reset, { deep: true, flush: "sync" });
onBeforeUnmount(reset);
async function load() {
  reset();
  const request = generation;
  const active = () => request === generation;
  loading.value = true;
  try {
    const result = await readDiagramDatabases(selected.value, active, (database) => props.read(database, active));
    if (active()) tables.value = result;
  } catch (reason) {
    if (active()) error.value = translateBackendError(t, reason);
  } finally {
    if (active()) loading.value = false;
  }
}
</script>
<template>
  <Dialog
    :open="true"
    @update:open="
      (value) => {
        if (!value) emit('close');
      }
    "
  >
    <DialogContent class="flex h-[85dvh] flex-col sm:max-w-[92vw]">
      <DialogHeader>
        <DialogTitle>{{ t("diagram.multiDatabase") }}</DialogTitle>
        <DialogDescription>{{ t("diagram.multiDatabaseHint") }}</DialogDescription>
      </DialogHeader>
      <div class="flex min-h-0 flex-1 gap-4">
        <div class="flex w-52 shrink-0 flex-col gap-2">
          <div class="min-h-0 flex-1 overflow-y-auto">
            <label v-for="name in databases" :key="name" class="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-sm hover:bg-accent">
              <input v-model="selected" type="checkbox" :value="name" />
              <span class="break-all">{{ name }}</span>
            </label>
          </div>
          <Button :disabled="selected.length < 2 || loading" @click="load">{{ t("diagram.open") }}</Button>
        </div>
        <div class="flex min-w-0 flex-1 flex-col gap-2">
          <Input v-model="search" :placeholder="t('diagram.searchTables')" :aria-label="t('diagram.searchTables')" />
          <p v-if="error" role="alert" class="break-words text-sm text-destructive">{{ error }}</p>
          <p v-else-if="loading" role="status" class="text-sm text-muted-foreground">{{ t("diagram.loading") }}</p>
          <p v-else-if="!graph.nodes.length" class="text-sm text-muted-foreground">{{ t("common.noResults") }}</p>
          <VueFlow
            v-else
            :key="search"
            :id="id"
            :nodes="graph.nodes"
            :edges="graph.edges"
            :node-types="nodeTypes"
            :delete-key-code="null"
            :nodes-connectable="false"
            :edges-updatable="false"
            :min-zoom="0.05"
            :fit-view-options="{ maxZoom: 1, padding: 0.1 }"
            fit-view-on-init
            only-render-visible-elements
            class="min-h-0 flex-1 rounded border"
          />
        </div>
      </div>
    </DialogContent>
  </Dialog>
</template>
