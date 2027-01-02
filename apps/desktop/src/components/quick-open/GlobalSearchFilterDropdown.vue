<script setup lang="ts">
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";
import { Check, ChevronDown, Database, Eye, FileCode, Filter, FunctionSquare, Layers3, MessageSquareText, Server, Settings, Table2, Terminal, X } from "@lucide/vue";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import type { GlobalSearchItemTypes } from "@/lib/globalSearch/globalSearchSettings";
import type { QuickSearchInteractiveKind, QuickSearchStructuredFilters } from "@/lib/quickOpen/quickSearch";

const props = defineProps<{
  filters: QuickSearchStructuredFilters;
  enabledItemTypes: GlobalSearchItemTypes;
  disabled?: boolean;
}>();

const emit = defineEmits<{
  "select-kind": [kind: QuickSearchInteractiveKind];
  "toggle-remote": [];
  "toggle-comment": [];
  clear: [];
}>();

const { t } = useI18n();
const open = ref(false);

interface KindOption {
  id: QuickSearchInteractiveKind;
  labelKey: string;
  icon: typeof Table2;
  visible: boolean;
}

const kindOptions = computed<KindOption[]>(() => {
  const enabled = props.enabledItemTypes;
  const all: KindOption[] = [
    { id: "", labelKey: "quickOpen.filterKindAll", icon: Filter, visible: true },
    { id: "table", labelKey: "quickOpen.itemTypeTables", icon: Table2, visible: enabled.table !== false },
    { id: "view_all", labelKey: "quickOpen.itemTypeViews", icon: Eye, visible: enabled.view !== false },
    { id: "column", labelKey: "quickOpen.itemTypeColumns", icon: Layers3, visible: enabled.column !== false },
    { id: "routine", labelKey: "quickOpen.itemTypeRoutines", icon: FunctionSquare, visible: enabled.routine !== false },
    { id: "namespace", labelKey: "quickOpen.filterKindNamespace", icon: Database, visible: enabled.database !== false || enabled.schema !== false },
    { id: "file", labelKey: "quickOpen.itemTypeFiles", icon: FileCode, visible: enabled.file !== false },
    { id: "setting", labelKey: "quickOpen.itemTypeSettings", icon: Settings, visible: enabled.setting !== false },
    { id: "command", labelKey: "quickOpen.itemTypeCommands", icon: Terminal, visible: enabled.command !== false },
  ];
  return all.filter((option) => option.visible);
});

const activeKindOption = computed(() => kindOptions.value.find((option) => option.id === (props.filters.kind ?? "")) ?? kindOptions.value[0]);
const hasActiveFilter = computed(() => Boolean(props.filters.kind || props.filters.remoteOnly || props.filters.commentOnly));

const triggerLabel = computed(() => {
  const parts: string[] = [];
  if (props.filters.kind && activeKindOption.value) parts.push(t(activeKindOption.value.labelKey));
  if (props.filters.remoteOnly) parts.push(t("quickOpen.filterRemoteShort"));
  if (props.filters.commentOnly) parts.push(t("quickOpen.filterCommentShort"));
  if (parts.length === 0) return t("quickOpen.categoryAll");
  if (parts.length === 1) return parts[0]!;
  return `${parts[0]} +${parts.length - 1}`;
});

const triggerIcon = computed(() => {
  if (props.filters.kind && activeKindOption.value) return activeKindOption.value.icon;
  if (props.filters.commentOnly) return MessageSquareText;
  if (props.filters.remoteOnly) return Server;
  return Filter;
});

function chooseKind(kind: QuickSearchInteractiveKind): void {
  emit("select-kind", kind);
  open.value = false;
}

function handleClear(event: MouseEvent): void {
  event.stopPropagation();
  emit("clear");
  open.value = false;
}
</script>

<template>
  <div class="flex shrink-0 items-center">
    <Popover v-model:open="open">
      <PopoverTrigger as-child>
        <button
          type="button"
          data-quick-open-filter-trigger
          :disabled="props.disabled"
          class="inline-flex h-7 items-center gap-1.5 rounded-md border px-2 text-xs transition-colors disabled:opacity-50"
          :class="hasActiveFilter ? 'border-primary/40 bg-primary/10 font-medium text-primary hover:bg-primary/15' : 'border-border/70 bg-muted/40 text-muted-foreground hover:bg-muted hover:text-foreground'"
          :title="t('quickOpen.filterDropdownTitle')"
        >
          <component :is="triggerIcon" class="h-3.5 w-3.5 shrink-0" />
          <span class="max-w-[104px] truncate">{{ triggerLabel }}</span>
          <ChevronDown class="h-3 w-3 shrink-0 opacity-70" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" :side-offset="6" class="w-60 p-2">
        <div class="space-y-2">
          <div>
            <div class="mb-1 px-2 text-[11px] font-medium text-muted-foreground">{{ t("quickOpen.filterGroupType") }}</div>
            <div class="space-y-0.5">
              <button
                v-for="option in kindOptions"
                :key="option.id || 'all'"
                type="button"
                class="flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors"
                :class="(props.filters.kind ?? '') === option.id ? 'bg-accent font-medium text-foreground' : 'text-foreground/85 hover:bg-muted'"
                @click="chooseKind(option.id)"
              >
                <span class="flex min-w-0 items-center gap-2">
                  <component :is="option.icon" class="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  <span class="truncate">{{ t(option.labelKey) }}</span>
                </span>
                <Check v-if="(props.filters.kind ?? '') === option.id" class="h-3.5 w-3.5 shrink-0 text-primary" />
              </button>
            </div>
          </div>

          <div class="border-t pt-2">
            <div class="mb-1 px-2 text-[11px] font-medium text-muted-foreground">{{ t("quickOpen.filterGroupMode") }}</div>
            <div class="space-y-0.5">
              <button type="button" class="flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors" :class="props.filters.remoteOnly ? 'bg-accent font-medium text-foreground' : 'text-foreground/85 hover:bg-muted'" @click="emit('toggle-remote')">
                <span class="flex min-w-0 items-center gap-2">
                  <Server class="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  <span class="truncate">{{ t("quickOpen.filterRemoteOnly") }}</span>
                </span>
                <Check v-if="props.filters.remoteOnly" class="h-3.5 w-3.5 shrink-0 text-primary" />
              </button>
              <button type="button" class="flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors" :class="props.filters.commentOnly ? 'bg-accent font-medium text-foreground' : 'text-foreground/85 hover:bg-muted'" @click="emit('toggle-comment')">
                <span class="flex min-w-0 items-center gap-2">
                  <MessageSquareText class="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  <span class="truncate">{{ t("quickOpen.filterCommentOnly") }}</span>
                </span>
                <Check v-if="props.filters.commentOnly" class="h-3.5 w-3.5 shrink-0 text-primary" />
              </button>
            </div>
          </div>

          <div v-if="hasActiveFilter" class="border-t pt-1.5">
            <button type="button" class="flex w-full items-center justify-center gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground" @click="handleClear">
              <X class="h-3 w-3" />
              {{ t("quickOpen.filterClearAll") }}
            </button>
          </div>
        </div>
      </PopoverContent>
    </Popover>
    <button
      v-if="hasActiveFilter"
      type="button"
      data-quick-open-filter-clear
      :disabled="props.disabled"
      class="ml-1 inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
      :title="t('quickOpen.filterClearAll')"
      :aria-label="t('quickOpen.filterClearAll')"
      @click="handleClear"
    >
      <X class="h-3.5 w-3.5" />
    </button>
  </div>
</template>
