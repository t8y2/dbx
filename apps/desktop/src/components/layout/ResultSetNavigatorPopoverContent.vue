<script setup lang="ts">
import { computed, nextTick, ref } from "vue";
import { useI18n } from "vue-i18n";
import { Check, Pencil } from "@lucide/vue";
import { PopoverContent } from "@/components/ui/popover";
import { filterResultItems, type ResultItem } from "@/components/layout/resultSetNavigator";

const props = withDefaults(
  defineProps<{
    items: ResultItem[];
    activeIndex: number;
    active: boolean;
    align?: "start" | "center" | "end";
    busy?: boolean;
  }>(),
  {
    align: "start",
  },
);

const emit = defineEmits<{
  select: [item: ResultItem];
  /** 结果集重命名提交；空标题表示恢复自动命名 */
  rename: [item: ResultItem, title: string];
}>();

const { t } = useI18n();
const searchInput = ref<HTMLInputElement | null>(null);
const list = ref<HTMLElement | null>(null);
const search = ref("");
const renameInput = ref<HTMLInputElement | null>(null);
const editingIndex = ref<number | null>(null);
const editingTitle = ref("");
// 进入编辑时的文本，用于区分“未修改直接退出”和真正的重命名
const editingInitial = ref("");

const filteredItems = computed(() => {
  return filterResultItems(props.items, search.value, t);
});

function onOpenAutoFocus() {
  search.value = "";
  searchInput.value?.focus();
}

function select(item: ResultItem) {
  emit("select", item);
}

function startRename(item: ResultItem) {
  if (props.busy) return;
  editingIndex.value = item.index;
  editingTitle.value = item.customLabel ?? item.label ?? "";
  editingInitial.value = editingTitle.value.trim();
  nextTick(() => {
    renameInput.value?.focus();
    renameInput.value?.select();
  });
}

function commitRename() {
  const index = editingIndex.value;
  if (index === null) return;
  editingIndex.value = null;
  const item = props.items.find((entry) => entry.index === index);
  if (!item) return;
  const title = editingTitle.value.trim();
  if (title === editingInitial.value) return;
  emit("rename", item, title);
}

function cancelRename() {
  editingIndex.value = null;
}

// v-for 里的模板 ref 会收成数组，用函数 ref 只保留当前编辑中的输入框
function setRenameInput(element: unknown) {
  renameInput.value = element instanceof HTMLInputElement ? element : null;
}

function focusListItem(index: number) {
  const buttons = list.value?.querySelectorAll<HTMLButtonElement>("[data-result-item]");
  if (!buttons?.length) return;
  buttons[Math.max(0, Math.min(index, buttons.length - 1))]?.focus();
}

function onSearchKeydown(event: KeyboardEvent) {
  if (event.isComposing) return;
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    focusListItem(event.key === "ArrowDown" ? 0 : filteredItems.value.length - 1);
  } else if (event.key === "Enter" && filteredItems.value[0]) {
    event.preventDefault();
    select(filteredItems.value[0]);
  }
}

function onListKeydown(event: KeyboardEvent, index: number) {
  if (event.key === "ArrowUp" && index === 0) {
    event.preventDefault();
    searchInput.value?.focus();
  } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
    event.preventDefault();
    focusListItem(event.key === "Home" ? 0 : event.key === "End" ? filteredItems.value.length - 1 : index + (event.key === "ArrowDown" ? 1 : -1));
  }
}
</script>

<template>
  <PopoverContent :align="align" class="w-96 max-h-[var(--reka-popover-content-available-height)] max-w-[calc(100vw-2rem)] gap-1 p-1" @open-auto-focus.prevent="onOpenAutoFocus">
    <input ref="searchInput" v-model="search" type="search" class="m-1 shrink-0 rounded-md border bg-background px-2 py-1.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring" :placeholder="t('tabs.searchResults')" :aria-label="t('tabs.searchResults')" @keydown="onSearchKeydown" />
    <div ref="list" class="min-h-0 max-h-72 overflow-y-auto overscroll-contain" :aria-label="t('tabs.resultSets')">
      <template v-for="(item, index) in filteredItems" :key="item.index">
        <input
          v-if="editingIndex === item.index"
          :ref="setRenameInput"
          v-model="editingTitle"
          data-result-set-title-input
          :aria-label="t('tabs.resultSetName')"
          class="m-1 w-[calc(100%-0.5rem)] rounded border border-ring bg-background px-2 py-1 text-xs outline-none"
          maxlength="120"
          @keydown.enter.prevent="commitRename"
          @keydown.esc.prevent="cancelRename"
          @blur="commitRename"
        />
        <div v-else class="flex items-center gap-1">
          <button
            type="button"
            data-result-item
            class="flex min-w-0 flex-1 items-center gap-2 rounded px-2 py-1.5 text-left text-xs hover:bg-accent focus-visible:bg-accent focus-visible:outline-none"
            :aria-pressed="active && activeIndex === item.index"
            @click="select(item)"
            @keydown="onListKeydown($event, index)"
          >
            <Check class="h-3.5 w-3.5 shrink-0" :class="{ invisible: !active || activeIndex !== item.index }" />
            <span class="min-w-0 flex-1">
              <span class="block truncate font-medium"
                >{{ t("tabs.resultN", { n: item.n }) }}<template v-if="item.label"> · {{ item.label }}</template></span
              >
              <span v-if="item.title" class="block truncate text-muted-foreground">{{ item.title }}</span>
            </span>
          </button>
          <!-- 列表模式用独立按钮进入重命名：点击行会关闭弹出层，双击来不及渲染输入框 -->
          <button
            type="button"
            class="shrink-0 rounded p-1 text-muted-foreground opacity-60 hover:bg-accent hover:text-foreground hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-none disabled:pointer-events-none disabled:opacity-30"
            :disabled="busy"
            :aria-label="t('tabs.renameResultSet')"
            :title="t('tabs.renameResultSet')"
            @click="startRename(item)"
          >
            <Pencil class="h-3.5 w-3.5" />
          </button>
        </div>
      </template>
      <p v-if="!filteredItems.length" role="status" class="p-4 text-center text-xs text-muted-foreground">{{ t("tabs.noMatchingResults") }}</p>
    </div>
  </PopoverContent>
</template>
