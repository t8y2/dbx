<script setup lang="ts" generic="Id extends string">
import { computed, shallowRef, ref, watch } from "vue";
import { ArrowDown, ArrowUp, GripVertical } from "@lucide/vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { MENU_PLACEMENTS, type createMenuPreferenceModel, type MenuPlacement, type MenuPreferences } from "@/lib/menu/menuPreferences";

const props = defineProps<{
  open: boolean;
  title: string;
  description: string;
  model: ReturnType<typeof createMenuPreferenceModel<Id>>;
  preferences: MenuPreferences<Id>;
  groupLabel?: string;
  labelForAction?: (id: Id) => string;
  savePreferences: (preferences: MenuPreferences<Id>) => Promise<void>;
}>();
const emit = defineEmits<{ "update:open": [open: boolean] }>();
const { t } = useI18n();
const draft = shallowRef(props.model.normalize(undefined));
const saving = ref(false);
const error = ref("");
const dragging = ref<Id | null>(null);
const dropTarget = ref<Id | null>(null);
const primary = computed(() => props.model.topOrder(draft.value));
const sections = computed(() => [
  { label: t("sidebarMenu.primaryTab"), ids: primary.value, sortable: true },
  { label: t("contextMenu.menuPreferencesSecondaryActions"), ids: props.model.ids.filter((id) => props.model.placement(id, draft.value) !== "top"), sortable: false },
]);

watch(
  () => props.open,
  (open) => {
    if (!open) return;
    draft.value = props.model.normalize(props.preferences);
    error.value = "";
    endDrag();
  },
  { immediate: true },
);

function actionLabel(id: Id) {
  return props.labelForAction?.(id) ?? t(props.model.catalog[id][0]);
}

const placementKeys = {
  top: "sidebarMenu.primaryTab",
  group: "contextMenu.menuPreferencesInGroup",
  hidden: "contextMenu.menuPreferencesHidden",
} satisfies Record<MenuPlacement, string>;

function placementLabel(placement: MenuPlacement) {
  return placement === "group" && props.groupLabel ? props.groupLabel : t(placementKeys[placement]);
}

function setPlacement(id: Id, placement: unknown) {
  if (saving.value || props.model.isFixed(id)) return;
  if (placement !== "top" && placement !== "group" && placement !== "hidden") return;
  if (placement === props.model.placement(id, draft.value)) return;
  const previousOrder = primary.value;
  draft.value = props.model.normalize({
    placements: { ...draft.value.placements, [id]: placement },
    order: placement === "top" ? [...previousOrder, id] : previousOrder.filter((entry) => entry !== id),
  });
  endDrag();
}

function move(from: number, to: number) {
  if (saving.value) return;
  const next = [...primary.value];
  if (from < 0 || from >= next.length || to < 0 || to >= next.length || from === to) return;
  next.splice(to, 0, next.splice(from, 1)[0]!);
  draft.value = { ...draft.value, order: next };
}

function startDrag(event: DragEvent, id: Id) {
  if (saving.value) {
    event.preventDefault();
    return;
  }
  dragging.value = id;
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", id);
  }
}

function allowDrop(event: DragEvent, id: Id) {
  if (!dragging.value || saving.value) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
  dropTarget.value = id;
}

function endDrag() {
  dragging.value = null;
  dropTarget.value = null;
}

function drop(event: DragEvent, id: Id) {
  if (!dragging.value || saving.value) return;
  event.preventDefault();
  move(primary.value.indexOf(dragging.value), primary.value.indexOf(id));
  endDrag();
}

function reset() {
  draft.value = props.model.normalize(undefined);
  endDrag();
}

async function save() {
  saving.value = true;
  error.value = "";
  try {
    await props.savePreferences(draft.value);
    emit("update:open", false);
  } catch (cause) {
    error.value = t("sidebarMenu.saveFailed", { message: String(cause) });
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <Dialog :open="open" @update:open="!saving && emit('update:open', $event)">
    <DialogContent class="sm:max-w-[560px]">
      <DialogHeader>
        <DialogTitle>{{ title }}</DialogTitle>
        <DialogDescription>{{ description }}</DialogDescription>
      </DialogHeader>

      <div class="max-h-[min(52vh,440px)] overflow-y-auto overscroll-contain pr-2">
        <section v-for="section in sections" :key="section.label" class="mb-3 last:mb-0">
          <h3 class="sticky top-0 z-10 bg-background px-2 py-1.5 text-xs font-medium text-muted-foreground">{{ section.label }}</h3>
          <div v-for="(id, index) in section.ids" :key="id" class="flex min-h-9 items-center gap-2 rounded-md px-1 py-0.5" :class="{ 'bg-accent': dropTarget === id }" :data-menu-preference="id" @dragover="section.sortable && allowDrop($event, id)" @drop="section.sortable && drop($event, id)">
            <Button v-if="section.sortable" type="button" variant="ghost" size="icon" class="size-7 shrink-0 cursor-grab" :disabled="saving" draggable="true" :aria-label="t('sidebarMenu.dragAction', { name: actionLabel(id) })" @dragstart="startDrag($event, id)" @dragend="endDrag">
              <GripVertical class="size-4" />
            </Button>
            <span v-else class="size-7 shrink-0" />
            <span class="min-w-0 flex-1 text-sm">{{ actionLabel(id) }}</span>
            <div v-if="section.sortable" class="flex shrink-0">
              <Button type="button" variant="ghost" size="icon" class="size-6" :disabled="saving || index === 0" :aria-label="t('sidebarMenu.moveUp', { name: actionLabel(id) })" @click="move(index, index - 1)"><ArrowUp class="size-3.5" /></Button>
              <Button type="button" variant="ghost" size="icon" class="size-6" :disabled="saving || index === section.ids.length - 1" :aria-label="t('sidebarMenu.moveDown', { name: actionLabel(id) })" @click="move(index, index + 1)"><ArrowDown class="size-3.5" /></Button>
            </div>
            <span v-if="model.isFixed(id)" class="w-28 shrink-0 px-2 text-xs text-muted-foreground">{{ placementLabel(model.placement(id, draft)) }}</span>
            <Select v-else :model-value="model.placement(id, draft)" :disabled="saving" @update:model-value="setPlacement(id, $event)">
              <SelectTrigger size="sm" class="h-7 w-28 shrink-0 text-xs" :aria-label="actionLabel(id)">
                <SelectValue>{{ placementLabel(model.placement(id, draft)) }}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem v-for="placement in MENU_PLACEMENTS" :key="placement" :value="placement" class="text-xs">{{ placementLabel(placement) }}</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </section>
      </div>

      <p v-if="error" class="text-sm text-destructive" role="alert">{{ error }}</p>
      <DialogFooter class="sm:justify-between">
        <Button type="button" variant="ghost" :disabled="saving" @click="reset">{{ t("sidebarMenu.reset") }}</Button>
        <div class="flex justify-end gap-2">
          <Button type="button" variant="outline" :disabled="saving" @click="emit('update:open', false)">{{ t("common.cancel") }}</Button>
          <Button type="button" :disabled="saving" @click="save">{{ t(saving ? "common.processing" : "common.save") }}</Button>
        </div>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
