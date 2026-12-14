<script setup lang="ts">
import { defineAsyncComponent, ref } from "vue";
import { useI18n } from "vue-i18n";
import { Bookmark, FolderOpen, PanelLeft, PanelRight, X } from "@lucide/vue";
import HelpTooltip from "@/components/ui/tooltip/HelpTooltip.vue";
import WorkspaceBookmarksPanel from "./WorkspaceBookmarksPanel.vue";

const SqlFilePanel = defineAsyncComponent(() => import("./SqlFilePanel.vue"));
const fileToolbar = ref<HTMLElement | null>(null);
const tabs = ref<HTMLElement | null>(null);
const active = defineModel<"files" | "bookmarks">({ default: "files" });
defineProps<{ locateRequest?: { id: number; path: string } | null; left: boolean }>();
const emit = defineEmits<{ close: []; locateHandled: [id: number]; move: [] }>();
const { t } = useI18n();

function onTabsKeydown(event: KeyboardEvent) {
  let nextTab: "files" | "bookmarks";
  if (event.key === "Home") nextTab = "files";
  else if (event.key === "End") nextTab = "bookmarks";
  else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
    nextTab = active.value === "files" ? "bookmarks" : "files";
  } else return;
  event.preventDefault();
  active.value = nextTab;
  tabs.value?.querySelector<HTMLElement>(`[data-sql-dock-tab="${nextTab}"]`)?.focus();
}
</script>

<template>
  <div class="sql-dock h-full min-h-0 flex flex-col overflow-hidden rounded-[inherit]">
    <div data-sql-dock-toolbar class="min-h-9 flex items-center border-b shrink-0 gap-0.5 px-0.5 bg-muted/20">
      <div ref="tabs" class="flex flex-1 min-w-0" role="tablist" :aria-label="t('editor.bookmarks.workspaceTitle')" @keydown="onTabsKeydown">
        <button
          id="sql-files-dock-tab"
          type="button"
          role="tab"
          data-sql-dock-tab="files"
          :aria-selected="active === 'files'"
          :tabindex="active === 'files' ? 0 : -1"
          aria-controls="sql-files-dock-panel"
          :aria-label="t('sqlFileTree.title')"
          :title="t('sqlFileTree.title')"
          class="sql-dock-tab flex min-w-0 min-h-8 items-center justify-center px-1 text-xs rounded-sm focus-visible:outline focus-visible:outline-ring"
          :class="active === 'files' ? 'bg-accent text-accent-foreground font-medium' : 'text-muted-foreground hover:bg-accent'"
          @click="active = 'files'"
        >
          <FolderOpen class="sql-dock-tab-icon size-4" aria-hidden="true" />
          <span class="sql-dock-tab-label truncate">{{ t("sqlFileTree.title") }}</span>
        </button>
        <button
          id="bookmarks-dock-tab"
          type="button"
          role="tab"
          data-sql-dock-tab="bookmarks"
          :aria-selected="active === 'bookmarks'"
          :tabindex="active === 'bookmarks' ? 0 : -1"
          aria-controls="bookmarks-dock-panel"
          :aria-label="t('editor.bookmarks.workspaceTitle')"
          :title="t('editor.bookmarks.workspaceTitle')"
          class="sql-dock-tab flex min-w-0 min-h-8 items-center justify-center px-1 text-xs rounded-sm focus-visible:outline focus-visible:outline-ring"
          :class="active === 'bookmarks' ? 'bg-accent text-accent-foreground font-medium' : 'text-muted-foreground hover:bg-accent'"
          @click="active = 'bookmarks'"
        >
          <Bookmark class="sql-dock-tab-icon size-4" aria-hidden="true" />
          <span class="sql-dock-tab-label truncate">{{ t("editor.bookmarks.workspaceTitle") }}</span>
        </button>
      </div>
      <div v-show="active === 'files'" class="flex shrink-0 items-center gap-0.5">
        <HelpTooltip :label="t('sqlFileTree.storageHelp')" side="bottom" :side-offset="4" trigger-class="h-4 w-4" content-class="max-w-[320px] whitespace-pre-line">
          {{ t("sqlFileTree.storageHelp") }}
        </HelpTooltip>
        <div ref="fileToolbar" />
      </div>
      <button type="button" class="shrink-0 p-1 rounded hover:bg-accent" :aria-label="t(left ? 'sqlFileTree.moveDockRight' : 'sqlFileTree.moveDockLeft')" :title="t(left ? 'sqlFileTree.moveDockRight' : 'sqlFileTree.moveDockLeft')" @click="emit('move')">
        <PanelRight v-if="left" class="h-3.5 w-3.5" />
        <PanelLeft v-else class="h-3.5 w-3.5" />
      </button>
      <button type="button" class="shrink-0 p-1 rounded hover:bg-accent" :aria-label="t('common.close')" @click="emit('close')"><X class="h-3.5 w-3.5" /></button>
    </div>
    <div v-show="active === 'files'" id="sql-files-dock-panel" role="tabpanel" aria-labelledby="sql-files-dock-tab" class="flex-1 min-h-0">
      <SqlFilePanel v-if="fileToolbar" :toolbar-target="fileToolbar" :locate-request="locateRequest" @locate-handled="emit('locateHandled', $event)" />
    </div>
    <div v-show="active === 'bookmarks'" id="bookmarks-dock-panel" role="tabpanel" aria-labelledby="bookmarks-dock-tab" class="flex-1 min-h-0"><WorkspaceBookmarksPanel /></div>
  </div>
</template>

<style scoped>
.sql-dock {
  container-type: inline-size;
}

.sql-dock-tab-icon {
  display: none;
}

@container (max-width: 16rem) {
  .sql-dock-tab {
    min-inline-size: 1.5rem;
  }

  .sql-dock-tab-icon {
    display: block;
  }

  .sql-dock-tab-label {
    display: none;
  }
}
</style>
