<script setup lang="ts">
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";
import { FileCode } from "@lucide/vue";
import { RecycleScroller } from "vue-virtual-scroller";
import { Input } from "@/components/ui/input";
import { useToast } from "@/composables/useToast";
import { translateBackendError } from "@/i18n/backend-errors";
import { refreshSavedSqlEditorPositions } from "@/lib/app/savedSqlEditorPosition";
import { savedSqlFilesForDatabase } from "@/lib/savedSql/savedSqlDatabaseTree";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { useSavedSqlStore } from "@/stores/savedSqlStore";

const props = defineProps<{ connectionId: string; database: string; catalog?: string }>();
const { t } = useI18n();
const { toast } = useToast();
const connections = useConnectionStore();
const queries = useQueryStore();
const savedSql = useSavedSqlStore();
const search = ref("");
const searchInput = ref<InstanceType<typeof Input>>();
const scopedFiles = computed(() => savedSqlFilesForDatabase(savedSql.allFiles, props));
const visibleFiles = computed(() => {
  const needle = search.value.trim().toLocaleLowerCase();
  return needle ? scopedFiles.value.filter((file) => file.name.toLocaleLowerCase().includes(needle)) : scopedFiles.value;
});

function focusSearch(): boolean {
  searchInput.value?.$el?.focus();
  return Boolean(searchInput.value);
}

function refresh(): boolean {
  void savedSql.refreshFromStorage().catch((error) => toast(translateBackendError(t, error), 5000));
  return true;
}

async function openQuery(id: string) {
  try {
    const file = await savedSql.ensureFileContent(id);
    if (!file) return;
    await refreshSavedSqlEditorPositions();
    const tabId = queries.openSavedSql(file);
    connections.activeConnectionId = queries.tabs.find((tab) => tab.id === tabId)?.connectionId ?? file.connectionId;
    void savedSql.recordFileUsage(id);
  } catch (error) {
    toast(translateBackendError(t, error), 5000);
  }
}

defineExpose({ focusSearch, refresh });
</script>

<template>
  <section class="flex h-full min-h-0 min-w-0 flex-col">
    <header class="flex shrink-0 items-center gap-3 border-b px-3 py-2">
      <h2 class="shrink-0 text-sm font-medium">{{ t("tree.queries") }}</h2>
      <Input ref="searchInput" v-model="search" class="h-7 max-w-sm text-xs" :placeholder="t('sqlFileTree.searchPlaceholder')" :aria-label="t('sqlFileTree.searchPlaceholder')" />
    </header>
    <RecycleScroller v-if="visibleFiles.length" :items="visibleFiles" :item-size="34" key-field="id" class="dbx-workspace-scrollbar min-h-0 flex-1">
      <template #default="{ item }">
        <button type="button" class="flex h-[34px] w-full min-w-0 items-center gap-2 border-b px-3 text-left text-sm hover:bg-accent focus-visible:bg-accent" :title="item.name" @click="openQuery(item.id)">
          <FileCode class="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span class="truncate">{{ item.name }}</span>
        </button>
      </template>
    </RecycleScroller>
    <div v-else class="flex flex-1 items-center justify-center text-sm text-muted-foreground">{{ scopedFiles.length ? t("common.noMatches") : t("sqlLibrary.empty") }}</div>
  </section>
</template>
