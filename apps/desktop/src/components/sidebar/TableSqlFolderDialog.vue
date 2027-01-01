<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { safeLocalStorageGet, safeLocalStorageRemove, safeLocalStorageSet } from "@/lib/backend/safeStorage";
import { savedSqlErrorMessage } from "@/lib/savedSql/savedSqlErrors";
import { ensureSqlExtension } from "@/lib/savedSql/savedSqlFileName";
import { tableSqlFolderKey } from "@/lib/savedSql/savedSqlTableFolders";
import { findSidebarActionTarget } from "@/lib/sidebar/sidebarActionTarget";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { useSavedSqlStore } from "@/stores/savedSqlStore";
import type { TreeNode } from "@/types/database";

const props = defineProps<{ node: TreeNode; file: boolean }>();
const emit = defineEmits<{ close: [] }>();
const { t } = useI18n();
const library = useSavedSqlStore();
const connections = useConnectionStore();
const queries = useQueryStore();
const { connectionId, database, catalog, schema, savedSqlFolderId } = props.node;
const tableName = props.node.tableName || props.node.label;
const table = [catalog, database, schema, tableName].filter(Boolean).join(".");
const root = props.node.type === "table";
const key = tableSqlFolderKey(props.node);
const selection = ref("");
const name = ref(root ? table : "");
const busy = ref(false);
const ready = ref(false);
const error = ref("");
const title = computed(() => t(root ? "savedSql.tableFolder" : props.file ? "savedSql.newQuery" : "savedSql.newSubfolder"));
const folders = computed(() => (connectionId ? library.listChildFolders(connectionId, savedSqlFolderId) : []));
const needsName = computed(() => !root || !selection.value);

onMounted(async () => {
  try {
    await library.initFromStorage();
    const linked = root ? safeLocalStorageGet(key) : null;
    if (linked && folders.value.some((folder) => folder.id === linked)) selection.value = linked;
    ready.value = true;
  } catch (e) {
    error.value = savedSqlErrorMessage(e, t);
  }
});

async function save() {
  const value = name.value.trim();
  if (busy.value || !ready.value || !connectionId || database === undefined || (needsName.value && !value)) return;
  error.value = "";
  busy.value = true;
  try {
    const current = findSidebarActionTarget(connections.treeNodes, props.node);
    if (!current || (!root && (!savedSqlFolderId || !library.allFolders.some((folder) => folder.id === savedSqlFolderId && folder.connectionId === connectionId)))) {
      error.value = t("savedSql.tableFolderUnavailable");
      return;
    }
    if (props.file) {
      const file = await library.saveFile({ connectionId, database, catalog, schema, folderId: savedSqlFolderId, name: ensureSqlExtension(value), sql: "" });
      queries.openSavedSql(file, { targetMode: "saved" });
      connections.activeConnectionId = connectionId;
    } else {
      if (needsName.value) {
        if (folders.value.some((folder) => folder.name === value)) {
          error.value = t("savedSql.nameConflict", { name: value });
          return;
        }
        const folder = await library.createFolder(connectionId, value, savedSqlFolderId);
        if (root) selection.value = folder.id;
      }
      if (root) {
        if (selection.value === "-") safeLocalStorageRemove(key);
        const linked = selection.value === "-" ? !safeLocalStorageGet(key) : folders.value.some((folder) => folder.id === selection.value) && safeLocalStorageSet(key, selection.value);
        if (!linked) {
          error.value = t("savedSql.tableFolderUnavailable");
          return;
        }
        await connections.loadTableGroups(connectionId, database, tableName, schema, props.node.id, catalog);
      }
    }
    if (!root) {
      const parent = findSidebarActionTarget(connections.treeNodes, props.node);
      if (parent) parent.isExpanded = true;
    }
    emit("close");
  } catch (e) {
    error.value = savedSqlErrorMessage(e, t);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <Dialog :open="true" @update:open="(open) => !open && !busy && emit('close')">
    <DialogContent class="max-w-md">
      <DialogHeader>
        <DialogTitle class="break-all">{{ title }} · {{ table }}</DialogTitle>
        <DialogDescription>{{ t("savedSql.tableFolderHint") }}</DialogDescription>
      </DialogHeader>
      <form class="space-y-4" @submit.prevent="save">
        <select v-if="root" v-model="selection" class="h-9 w-full rounded-md border bg-background px-2 text-sm" :disabled="!ready || busy" :aria-label="title">
          <option value="">{{ t("savedSql.newFolder") }}</option>
          <option v-for="folder in folders" :key="folder.id" :value="folder.id">{{ folder.name }}</option>
          <option value="-">{{ t("savedSql.unlinkTableFolder") }}</option>
        </select>
        <Input v-if="needsName" v-model="name" :disabled="!ready || busy" :aria-label="t(file ? 'savedSql.fileName' : 'savedSql.folder')" :placeholder="t(file ? 'savedSql.fileName' : 'savedSql.folder')" />
        <p v-if="error" role="alert" class="text-sm text-destructive">{{ error }}</p>
        <DialogFooter>
          <Button type="button" variant="outline" :disabled="busy" @click="emit('close')">{{ t("common.cancel") }}</Button>
          <Button type="submit" :disabled="!ready || busy || (needsName && !name.trim())">{{ t("common.save") }}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
</template>
