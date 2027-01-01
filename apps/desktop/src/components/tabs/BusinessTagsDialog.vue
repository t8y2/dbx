<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { useI18n } from "vue-i18n";
import { FileCode, Pencil, Plus, Table2, Trash2 } from "@lucide/vue";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useQueryStore } from "@/stores/queryStore";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSavedSqlStore } from "@/stores/savedSqlStore";
import { useNavigationTargets } from "@/composables/useNavigationTargets";
import { useToast } from "@/composables/useToast";
import { safeLocalStorageSet } from "@/lib/backend/safeStorage";
import { businessTagEntry, businessTagKey, readBusinessTags, type BusinessTagEntry, type BusinessTag } from "@/lib/tabs/businessTags";

const open = defineModel<boolean>("open", { required: true });
const { t } = useI18n();
const queries = useQueryStore();
const connections = useConnectionStore();
const library = useSavedSqlStore();
const { openTableTarget } = useNavigationTargets({ showFieldLineageDialog: ref(false), showDatabaseSearchDialog: ref(false), showDiagramDialog: ref(false) });
const storageKey = "dbx-business-tags-v1";
const { toast } = useToast();
let snapshot: string | null | undefined;
const tags = ref<BusinessTag[] | null>(null);

// null 表示此窗口还没有标签，访问失败时不能把已有内容当成空列表。
function readSnapshot() {
  try {
    return globalThis.localStorage?.getItem(storageKey);
  } catch {
    return undefined;
  }
}
const editing = ref<BusinessTag>();
const removing = ref<BusinessTag>();
const name = ref("");
const checked = ref<string[]>([]);
const error = ref("");
const busy = ref(false);
const choices = computed(() => {
  const values = new Map<string, BusinessTagEntry>();
  for (const entry of editing.value?.entries ?? []) values.set(businessTagKey(entry), entry);
  for (const tab of queries.tabs) {
    const entry = businessTagEntry(tab);
    if (entry) values.set(businessTagKey(entry), entry);
  }
  return values;
});
const duplicate = computed(() => tags.value?.some((tag) => tag !== editing.value && tag.name === name.value.trim()));

function label(entry: BusinessTagEntry) {
  const config = connections.getConfig(entry.connectionId);
  if (!config) return t("sidebar.locateTargetNotFound");
  if (entry.kind === "query") {
    const file = library.getFile(entry.fileId);
    if (!file || file.connectionId !== entry.connectionId) return t("sidebar.locateTargetNotFound");
    return [config.name, file.database, file.schema, file.name].filter(Boolean).join(" / ");
  }
  return [config.name, entry.catalog, entry.database, entry.schema, entry.tableName].filter(Boolean).join(" / ");
}

function edit(tag: BusinessTag = { name: "", entries: [] }) {
  editing.value = tag;
  name.value = tag.name;
  checked.value = tag.entries.map(businessTagKey);
  error.value = "";
}

function save() {
  if (!tags.value) return;
  const next = [...tags.value];
  if (removing.value) next.splice(next.indexOf(removing.value), 1);
  else if (editing.value && !duplicate.value && name.value.trim()) {
    const entries = [...choices.value].filter(([key]) => checked.value.includes(key)).map(([, entry]) => entry);
    if (!entries.length) return;
    const index = next.indexOf(editing.value);
    next[index < 0 ? next.length : index] = { name: name.value.trim(), entries };
  } else return;
  const json = JSON.stringify(next);
  if (snapshot === undefined || readSnapshot() !== snapshot || !safeLocalStorageSet(storageKey, json)) {
    error.value = t("tabs.businessTagsStorageError");
    return;
  }
  snapshot = json;
  tags.value = next;
  editing.value = removing.value = undefined;
  error.value = "";
}

function findOpenEntry(entry: BusinessTagEntry) {
  return queries.tabs.find((tab) => {
    const current = businessTagEntry(tab);
    return current && businessTagKey(current) === businessTagKey(entry);
  });
}

async function restore(tag: BusinessTag) {
  if (busy.value) return;
  busy.value = true;
  error.value = "";
  let background = false;
  try {
    const pending = [];
    for (const entry of tag.entries) {
      if (!open.value) return;
      const connection = connections.getConfig(entry.connectionId);
      if (!connection) throw new Error(t("sidebar.locateTargetNotFound"));
      const existing = findOpenEntry(entry);
      if (existing) {
        queries.switchTab(existing.id);
      } else if (entry.kind === "query") {
        const file = await library.ensureFileContent(entry.fileId);
        if (!open.value) return;
        if (!file || file.connectionId !== entry.connectionId || connections.getConfig(entry.connectionId) !== connection || queries.tabs.some((tab) => tab.savedSqlId === entry.fileId)) throw new Error(t("sidebar.locateTargetNotFound"));
        queries.openSavedSql(file, { targetMode: "saved" });
      } else {
        pending.push({ entry, connection });
      }
    }
    open.value = false;
    background = true;
    // 先恢复已有页和 SQL 库查询，再逐表读取，避免慢查询占用对话框或同时占满连接池。
    for (const { entry, connection } of pending) {
      if (connections.getConfig(entry.connectionId) !== connection) throw new Error(t("sidebar.locateTargetNotFound"));
      if (findOpenEntry(entry)) continue;
      // 只打开表的当前数据，不从标签恢复任意过滤条件或历史 SQL。
      await openTableTarget({ connectionId: entry.connectionId, database: entry.database, catalog: entry.catalog, schema: entry.schema, tableName: entry.tableName, tableType: entry.tableType });
    }
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (background) toast(message, 5000);
    else error.value = message;
  } finally {
    busy.value = false;
  }
}

async function loadTags() {
  snapshot = readSnapshot();
  tags.value = snapshot === undefined ? null : readBusinessTags(snapshot);
  error.value = "";
  if (!tags.value) {
    error.value = t(snapshot === undefined ? "tabs.businessTagsStorageError" : "tabs.businessTagsInvalid");
    return;
  }
  if (tags.value.length === 0) edit();
  try {
    await library.initFromStorage();
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  }
}

onMounted(loadTags);
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="sm:max-w-2xl">
      <DialogHeader>
        <DialogTitle>{{ t("tabs.businessTags") }}</DialogTitle>
        <DialogDescription>{{ t("tabs.businessTagsHint") }}</DialogDescription>
      </DialogHeader>
      <p v-if="error" role="alert" class="text-destructive text-sm">{{ error }}</p>
      <template v-if="editing">
        <Input v-model="name" maxlength="80" :aria-label="t('tabs.groupName')" :placeholder="t('tabs.groupName')" />
        <p v-if="duplicate" class="text-destructive text-sm">{{ t("multiDbExecute.groupNameExists") }}</p>
        <div class="max-h-[46vh] overflow-auto rounded-md border p-1">
          <p v-if="!choices.size" class="p-3 text-sm text-muted-foreground">{{ t("tabs.emptyGroup") }}</p>
          <label v-for="[key, entry] of choices" :key="key" class="flex items-center gap-3 rounded p-2 text-sm hover:bg-muted">
            <input v-model="checked" type="checkbox" :value="key" />
            <component :is="entry.kind === 'table' ? Table2 : FileCode" class="size-4 shrink-0 text-muted-foreground" />
            <span class="break-all">{{ label(entry) }}</span>
          </label>
        </div>
      </template>
      <p v-else-if="removing" class="break-all text-sm">{{ t("common.delete") }} · {{ removing.name }}</p>
      <div v-else class="max-h-[48vh] overflow-auto">
        <div v-for="tag in tags" :key="tag.name" class="flex items-center gap-2 border-b py-2">
          <button type="button" class="flex min-w-0 flex-1 flex-col gap-1 rounded p-2 text-left hover:bg-muted" :disabled="busy" @click="restore(tag)">
            <span class="break-all text-sm font-medium">{{ tag.name }} ({{ tag.entries.length }})</span>
            <span class="line-clamp-2 break-all text-xs text-muted-foreground">{{ tag.entries.map(label).join(" · ") }}</span>
          </button>
          <Button variant="ghost" size="icon" :aria-label="t('common.edit')" :disabled="busy" @click="edit(tag)"><Pencil class="size-4" /></Button>
          <Button variant="ghost" size="icon" :aria-label="t('common.delete')" :disabled="busy" @click="removing = tag"><Trash2 class="size-4" /></Button>
        </div>
      </div>
      <DialogFooter>
        <template v-if="editing || removing">
          <Button
            variant="outline"
            @click="
              editing = removing = undefined;
              error = '';
            "
            >{{ t("common.cancel") }}</Button
          >
          <Button :disabled="!!editing && (!name.trim() || !checked.length || duplicate)" @click="save">{{ t(removing ? "common.delete" : "common.save") }}</Button>
        </template>
        <Button v-else-if="tags" :disabled="busy" @click="edit()"><Plus class="size-4" />{{ t("connectionGroup.newGroup") }}</Button>
        <Button v-else variant="outline" @click="loadTags">{{ t("common.retry") }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
