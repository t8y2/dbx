<script setup lang="ts">
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { sanitizeExportBaseName, saveTextFile } from "@/lib/export/saveTextFile";
import { MAX_EXTERNAL_SQL_EDITOR_FILE_BYTES, readBrowserSqlFile } from "@/lib/sql/sqlFileOpen";
import { MAX_QUERY_GROUP_TABS, openQueryTabGroup, parseQueryTabGroup, serializeQueryTabGroup } from "@/lib/tabs/queryTabGroupFile";
import { joinTabTitleParts, TAB_TITLE_SUFFIX_MAX_LENGTH, tabDisplayTitle, tabDisplayTitleParts } from "@/lib/tabs/tabPresentation";
import { useQueryStore } from "@/stores/queryStore";
import type { QueryTab } from "@/types/database";

const props = defineProps<{ tabs: QueryTab[]; source: QueryTab; groupId: string }>();
const emit = defineEmits<{ close: [] }>();
const { t } = useI18n();
const store = useQueryStore();
const name = ref(props.source.titleSuffix ?? "");
const queries = computed(() => props.tabs.filter((tab) => tab.mode === "query" && !tab.objectSource && !tab.sourceView && !tab.sourceLoad && !tab.typeManagementDraft));
const titles = computed(() => tabDisplayTitleParts(store.tabs, t));

function queryTitle(tab: QueryTab, groupName?: string) {
  const parts = titles.value.get(tab.id);
  if (!parts) return tabDisplayTitle(tab, t);
  // 分组名会在导入时作为后缀恢复，重复保存时不再把它拼入标题。
  const title = groupName && tab.titleSuffix === groupName ? parts.base : joinTabTitleParts(parts);
  return title || t("editor.noDatabase");
}

const selected = ref(queries.value.filter((tab) => (name.value ? tab.titleSuffix === name.value : tab.id === props.source.id)).map((tab) => tab.id));
const chosen = computed(() => queries.value.filter((tab) => selected.value.includes(tab.id)));
const picker = ref<HTMLInputElement>();
const busy = ref(false);
const error = ref("");
const preview = ref<ReturnType<typeof parseQueryTabGroup>>(null);

async function saveGroup() {
  busy.value = true;
  error.value = "";
  try {
    const groupName = name.value.trim();
    const text = serializeQueryTabGroup(
      groupName,
      chosen.value.map((tab) => ({ title: queryTitle(tab, groupName), sql: tab.sql })),
    );
    if (new Blob([text]).size > MAX_EXTERNAL_SQL_EDITOR_FILE_BYTES) {
      error.value = t("tabs.queryGroupLimit");
      return;
    }
    const filename = (sanitizeExportBaseName(name.value) || "queries") + ".dbx-group.json";
    if (await saveTextFile(text, filename, t("tabs.queryGroupFile"), "json")) emit("close");
  } catch (reason) {
    error.value = t("savedSql.saveFailed", { message: String(reason) });
  } finally {
    busy.value = false;
  }
}

async function readGroup(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  input.value = "";
  preview.value = null;
  busy.value = true;
  error.value = "";
  try {
    preview.value = parseQueryTabGroup(await readBrowserSqlFile(file));
    if (!preview.value) error.value = t("tabs.queryGroupInvalid");
  } catch (reason) {
    error.value = t("tabs.queryGroupInvalid") + " " + String(reason);
  } finally {
    busy.value = false;
  }
}

function openGroup() {
  if (!preview.value) return;
  store.focusGroup(props.groupId);
  openQueryTabGroup(store, preview.value);
  emit("close");
}
</script>

<template>
  <Dialog :open="true" @update:open="!$event && emit('close')">
    <DialogContent class="sm:max-w-[480px]">
      <DialogHeader>
        <DialogTitle>{{ t("tabs.queryGroupFile") }}</DialogTitle>
      </DialogHeader>
      <p class="text-sm text-muted-foreground">{{ t("tabs.queryGroupHint") }}</p>
      <template v-if="preview">
        <strong class="text-sm">{{ preview.name }}</strong>
        <ol class="max-h-64 list-inside list-decimal overflow-auto rounded-md border p-3 text-sm">
          <li v-for="(tab, index) in preview.tabs" :key="index" class="truncate py-1" :title="tab.title">{{ tab.title }}</li>
        </ol>
      </template>
      <template v-else>
        <label class="grid gap-2 text-sm">{{ t("tabs.groupName") }}<Input v-model="name" :maxlength="TAB_TITLE_SUFFIX_MAX_LENGTH" /></label>
        <div class="max-h-64 overflow-auto rounded-md border p-2">
          <label v-for="tab in queries" :key="tab.id" class="flex cursor-pointer items-center gap-2 rounded px-2 py-1 text-sm hover:bg-muted">
            <input v-model="selected" type="checkbox" :value="tab.id" />
            <span class="truncate">{{ queryTitle(tab) }}</span>
            <span class="ml-auto truncate text-xs text-muted-foreground">{{ tab.database }}</span>
          </label>
        </div>
        <p class="text-xs text-muted-foreground">{{ t("tabs.queryGroupLimit") }}</p>
      </template>
      <p v-if="error" class="text-sm text-destructive" role="alert">{{ error }}</p>
      <DialogFooter>
        <Button variant="outline" @click="emit('close')">{{ t("common.cancel") }}</Button>
        <input ref="picker" type="file" class="hidden" accept=".json" @change="readGroup" />
        <Button variant="secondary" :disabled="busy" @click="picker?.click()">{{ t("tabs.chooseQueryGroup") }}</Button>
        <Button v-if="preview" :disabled="busy" @click="openGroup">{{ t("tabs.openQueryGroup") }}</Button>
        <Button v-else :disabled="busy || !name.trim() || !chosen.length || chosen.length > MAX_QUERY_GROUP_TABS" @click="saveGroup">{{ t("tabs.saveQueryGroup") }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
