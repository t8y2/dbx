<script setup lang="ts">
import { markRaw, ref, shallowRef } from "vue";
import { useI18n } from "vue-i18n";
import { FolderOpen } from "@lucide/vue";
import { VueFlow, type EdgeTypesObject, type NodeTypesObject } from "@vue-flow/core";
import { Background } from "@vue-flow/background";
import { Controls } from "@vue-flow/controls";
import "@vue-flow/core/dist/style.css";
import "@vue-flow/controls/dist/style.css";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { CARD_WIDTH } from "@/lib/diagram/diagram-constants";
import { diagramTableId, layoutDiagramTables } from "@/lib/diagram/erDiagram";
import { parseLocalDdlDiagram } from "@/lib/diagram/localDdlDiagram";
import { pickHandles } from "@/lib/diagram/vue-flow-adapter";
import { MAX_LOCAL_SCHEMA_SQL_LENGTH } from "@/lib/sql/semantic/localSchema";
import TableNode from "./TableNode.vue";
import RelationshipEdge from "./RelationshipEdge.vue";

const { t } = useI18n();
const open = defineModel<boolean>("open", { required: true });
const input = ref<HTMLInputElement>();
const dialect = ref<"mysql" | "postgres">("mysql");
const reading = ref(false);
let revision = 0;
const failed = ref(false);
const graph = shallowRef<ReturnType<typeof readGraph>>();
const nodeTypes = { table: markRaw(TableNode) } as NodeTypesObject;
const edgeTypes = { relationship: markRaw(RelationshipEdge) } as EdgeTypesObject;

function readGraph(name: string, sql: string) {
  const { tables, relationships, skipped } = parseLocalDdlDiagram(sql, dialect.value);
  // 本地文件没有连接身份，不读写当前库的图层、布局或建表草稿。
  const positions = layoutDiagramTables(
    tables.map((table) => ({ name: diagramTableId(table, true), columns: table.columns })),
    { cardWidth: CARD_WIDTH },
  );
  const nodes = tables.map((table) => {
    const id = diagramTableId(table, true);
    return { id, type: "table", position: positions[id], data: { table, isMultiSchema: true, relationships } };
  });
  const edges = relationships.map((relationship) => {
    const { id, sourceTable: source, targetTable: target } = relationship;
    return { id, source, target, type: "relationship", ...pickHandles(positions[source], positions[target]), data: { relationship } };
  });
  return { name, nodes, edges, skipped, revision: ++revision };
}

async function selectFile() {
  const file = input.value?.files?.[0];
  if (!file || reading.value) return;
  input.value!.value = "";
  reading.value = true;
  failed.value = false;
  try {
    if (file.size > MAX_LOCAL_SCHEMA_SQL_LENGTH * 4) throw new Error("SQL file too large");
    const sql = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
    if (open.value) graph.value = readGraph(file.name, sql);
  } catch {
    failed.value = true;
  } finally {
    reading.value = false;
  }
}
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="flex h-[80vh] w-[92vw] max-w-none flex-col gap-3 sm:max-w-none">
      <DialogHeader>
        <DialogTitle>{{ t("diagram.localSql") }}</DialogTitle>
        <DialogDescription>{{ t("diagram.localHint") }}</DialogDescription>
      </DialogHeader>
      <div class="flex flex-wrap items-center gap-3 text-sm">
        <select
          v-model="dialect"
          aria-label="SQL"
          class="h-8 rounded-md border bg-background px-2"
          :disabled="reading"
          @change="
            graph = undefined;
            failed = false;
          "
        >
          <option value="mysql">MySQL</option>
          <option value="postgres">PostgreSQL</option>
        </select>
        <input ref="input" type="file" accept=".sql" hidden @change="selectFile" />
        <Button v-if="graph" size="sm" variant="outline" :disabled="reading" @click="input?.click()"> <FolderOpen class="mr-1.5 size-4" />{{ t("toolbar.openSql") }} </Button>
        <template v-if="graph">
          <span class="truncate max-w-64 font-medium" :title="graph.name">{{ graph.name }}</span>
          <span>{{ t("diagram.tablesCount", { count: graph.nodes.length }) }}</span>
          <span>{{ t("diagram.relationshipsCount", { count: graph.edges.length }) }}</span>
          <span v-if="graph.skipped" class="text-amber-700 dark:text-amber-400">{{ t("diagram.localSkipped", { count: graph.skipped }) }}</span>
        </template>
      </div>
      <p v-if="failed" role="alert" class="text-sm text-destructive">{{ t("diagram.localInvalid") }}</p>
      <div class="min-h-0 flex-1 overflow-hidden rounded-lg border bg-muted/20">
        <VueFlow v-if="graph" id="local-ddl" :key="graph.revision" :nodes="graph.nodes" :edges="graph.edges" :node-types="nodeTypes" :edge-types="edgeTypes" :nodes-connectable="false" :delete-key-code="null" fit-view-on-init :min-zoom="0.05" :fit-view-options="{ padding: 0.16, maxZoom: 1.1 }">
          <Background />
          <Controls :show-interactive="false" />
        </VueFlow>
        <div v-else class="flex h-full items-center justify-center">
          <Button variant="outline" :disabled="reading" @click="input?.click()"><FolderOpen class="mr-2 size-4" />{{ t("toolbar.openSql") }}</Button>
        </div>
      </div>
    </DialogContent>
  </Dialog>
</template>
