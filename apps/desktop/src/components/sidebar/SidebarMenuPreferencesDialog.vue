<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { ArrowDown, ArrowUp, GripVertical, LockKeyhole, RotateCcw } from "@lucide/vue";
import { useI18n } from "vue-i18n";
import { useSettingsStore } from "@/stores/settingsStore";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import type { ContextMenuItem } from "@/components/ui/customContextMenuRegistry";
import type { SidebarMenuScope, SidebarMenuTargetType } from "@/lib/sidebar/sidebarMenuLayout";
import { customizedMenuOrder, emptyMenuCustomizationProfile, menuCustomizationProfile, menuDomains, MENU_CUSTOMIZATION_SETTING, type MenuCustomizationProfile, type MenuRegion } from "@/lib/sidebar/menuCustomization";
import { buildCustomizedSidebarMenu } from "@/lib/sidebar/customizedSidebarMenu";

const props = defineProps<{ open: boolean; scope: SidebarMenuScope; items: ContextMenuItem[]; targetType?: SidebarMenuTargetType }>();
const emit = defineEmits<{ "update:open": [open: boolean] }>();
const { t } = useI18n();
const settings = useSettingsStore();
const partition = computed(() => (props.scope === "sql-editor" ? "editor" : "navigation"));
const draft = ref<MenuCustomizationProfile>(emptyMenuCustomizationProfile());
const initialProfile = ref("");
const resetLegacy = ref(false);
const draftProfile = computed(() => {
  const previous = resetLegacy.value ? undefined : menuCustomizationProfile(settings.editorSettings, partition.value);
  return { ...draft.value, legacy: previous?.legacy, fullLayout: previous?.fullLayout };
});
const saving = ref(false);
const error = ref("");
const dragging = ref<{ domain: MenuRegion; id: string } | null>(null);
const dropTarget = ref("");
const groups = computed(() =>
  (Object.keys(menuDomains(partition.value)) as MenuRegion[])
    .filter((domain) => (menuDomains(partition.value)[domain]?.length ?? 0) > 0)
    .map((domain) => ({
      id: domain,
      name: t("menuCustomization.domains." + partition.value + "." + domain),
      items: customizedMenuOrder(domain, draft.value, partition.value),
    })),
);
const preview = computed(() => buildCustomizedSidebarMenu(props.items, props.targetType ?? props.scope, t, draftProfile.value));

watch(
  () => props.open,
  (open) => {
    if (!open) return;
    draft.value = copyProfile(menuCustomizationProfile(settings.editorSettings, partition.value));
    initialProfile.value = JSON.stringify(draft.value);
    resetLegacy.value = false;
    error.value = "";
    dragging.value = null;
  },
  { immediate: true },
);

function copyProfile(profile: MenuCustomizationProfile): MenuCustomizationProfile {
  return { hidden: [...profile.hidden], order: Object.fromEntries(Object.entries(profile.order).map(([key, ids]) => [key, [...(ids ?? [])]])) };
}

function actionLabel(id: string) {
  if (id === "setSidebarAlias") return t("contextMenu.setSidebarAlias");
  if (partition.value === "editor" && id === "importData") return t("contextMenu.importData");
  const editorLabels: Record<string, string> = { execute: "execute", debug: "debugEditor", copyInfo: "copyInfo", transfer: "exportResults" };
  return t(partition.value === "editor" && editorLabels[id] ? "menuCustomization." + editorLabels[id] : "menuCustomization.actions." + id);
}

function toggle(id: string, event: Event) {
  const checked = (event.target as HTMLInputElement).checked;
  draft.value.hidden = checked ? draft.value.hidden.filter((value) => value !== id) : [...new Set([...draft.value.hidden, id])];
}
function canMove(domain: MenuRegion, id: string, delta: number) {
  const order = customizedMenuOrder(domain, draft.value, partition.value);
  const target = order[order.indexOf(id) + delta];
  return id !== "pin" && !!target && target !== "pin";
}
function move(domain: MenuRegion, id: string, to: number) {
  const order = customizedMenuOrder(domain, draft.value, partition.value);
  if (id === "pin" || !order[to] || order[to] === "pin") return;
  order.splice(order.indexOf(id), 1);
  order.splice(to, 0, id);
  draft.value.order[domain] = order;
}
function shift(domain: MenuRegion, id: string, delta: number) {
  const order = customizedMenuOrder(domain, draft.value, partition.value);
  move(domain, id, order.indexOf(id) + delta);
}
function startDrag(event: DragEvent, domain: MenuRegion, id: string) {
  if (id === "pin" || saving.value) {
    event.preventDefault();
    return;
  }
  dragging.value = { domain, id };
  event.dataTransfer?.setData("text/plain", id);
  if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
}
function allowDrop(event: DragEvent, domain: MenuRegion, id: string) {
  if (!dragging.value || dragging.value.domain !== domain || id === "pin" || saving.value) return;
  event.preventDefault();
  dropTarget.value = id;
}
function endDrag() {
  dragging.value = null;
  dropTarget.value = "";
}
function drop(event: DragEvent, domain: MenuRegion, id: string) {
  if (!dragging.value || dragging.value.domain !== domain || id === "pin" || saving.value) return;
  event.preventDefault();
  move(domain, dragging.value.id, customizedMenuOrder(domain, draft.value, partition.value).indexOf(id));
  endDrag();
}
function reset() {
  draft.value = emptyMenuCustomizationProfile();
  resetLegacy.value = true;
  endDrag();
}

async function save() {
  if (!resetLegacy.value && JSON.stringify(draft.value) === initialProfile.value) {
    emit("update:open", false);
    return;
  }
  saving.value = true;
  error.value = "";
  try {
    await settings.updateEditorSettingsAndPersist({ [MENU_CUSTOMIZATION_SETTING[partition.value]]: draftProfile.value });
    emit("update:open", false);
  } catch (cause) {
    error.value = t("sidebarMenu.saveFailed", { message: String(cause) });
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <Dialog :open="open" @update:open="(value) => !saving && emit('update:open', value)">
    <DialogContent class="flex max-h-[85vh] flex-col gap-0 overflow-hidden p-0 sm:max-w-4xl">
      <DialogHeader class="shrink-0 border-b px-6 py-5">
        <DialogTitle>{{ t(`menuCustomization.${partition}Title`) }}</DialogTitle>
        <DialogDescription>{{ t(`menuCustomization.${partition}Description`) }}</DialogDescription>
      </DialogHeader>
      <div class="grid min-h-0 flex-1 grid-cols-1 overflow-hidden md:grid-cols-[minmax(0,1fr)_280px]">
        <div class="min-h-0 overflow-y-auto px-5 py-4">
          <p class="mb-4 text-xs text-muted-foreground">{{ t("menuCustomization.orderHint") }}</p>
          <section v-for="group in groups" :key="group.id" class="mb-5">
            <h3 class="settings-group-header settings-group-title mb-1">{{ group.name }}</h3>
            <div
              v-for="id in group.items"
              :key="id"
              :data-menu-customization-id="id"
              class="group flex min-h-9 items-center gap-2 rounded-md border-t-2 border-transparent px-1 py-1"
              :class="dropTarget === id ? 'border-t-primary bg-accent' : 'hover:bg-accent/60'"
              @dragover="allowDrop($event, group.id, id)"
              @dragleave="dropTarget = ''"
              @drop="drop($event, group.id, id)"
            >
              <span v-if="id === 'pin'" class="flex size-7 shrink-0 items-center justify-center text-muted-foreground"><LockKeyhole class="size-3.5" /></span>
              <button
                v-else
                type="button"
                :disabled="saving"
                draggable="true"
                class="flex size-7 shrink-0 cursor-grab items-center justify-center text-muted-foreground"
                :aria-label="t('sidebarMenu.dragAction', { name: actionLabel(id) })"
                @dragstart="startDrag($event, group.id, id)"
                @dragend="endDrag"
              >
                <GripVertical class="size-3.5" />
              </button>
              <label class="flex min-w-0 flex-1 items-center gap-2 text-xs">
                <input type="checkbox" class="size-3.5 shrink-0 accent-primary" :disabled="saving" :checked="!draft.hidden.includes(id)" @change="toggle(id, $event)" />
                <span :class="draft.hidden.includes(id) ? 'text-muted-foreground line-through' : ''">{{ actionLabel(id) }}</span>
              </label>
              <span v-if="id === 'pin'" class="text-px-10 text-muted-foreground">{{ t("menuCustomization.fixedLast") }}</span>
              <div class="flex opacity-0 group-hover:opacity-100 group-focus-within:opacity-100">
                <Button variant="ghost" size="icon" class="size-6" :disabled="saving || !canMove(group.id, id, -1)" :aria-label="t('sidebarMenu.moveUp', { name: actionLabel(id) })" @click="shift(group.id, id, -1)"><ArrowUp class="size-3" /></Button>
                <Button variant="ghost" size="icon" class="size-6" :disabled="saving || !canMove(group.id, id, 1)" :aria-label="t('sidebarMenu.moveDown', { name: actionLabel(id) })" @click="shift(group.id, id, 1)"><ArrowDown class="size-3" /></Button>
              </div>
            </div>
          </section>
        </div>
        <aside class="hidden min-h-0 overflow-y-auto border-l bg-muted/30 p-4 md:block">
          <h3 class="settings-group-title settings-group-header">{{ t("menuCustomization.preview") }}</h3>
          <p class="mb-3 text-px-11 text-muted-foreground">{{ t("menuCustomization.previewHint") }}</p>
          <div class="rounded-md bg-popover p-1 text-popover-foreground shadow-md ring-1 ring-border">
            <template v-for="(item, index) in preview" :key="index">
              <div v-if="item.separator" class="my-1 h-px bg-border" />
              <details v-else-if="item.children?.length" class="text-xs">
                <summary class="cursor-pointer rounded px-2 py-1.5">{{ item.label }}</summary>
                <div class="border-l border-border pl-2">
                  <div v-for="(child, childIndex) in item.children" :key="childIndex" class="px-2 py-1 text-muted-foreground">{{ child.label }}</div>
                </div>
              </details>
              <div v-else class="rounded px-2 py-1.5 text-xs">{{ item.label }}</div>
            </template>
            <p v-if="!preview.length" class="p-3 text-xs text-muted-foreground">{{ t("menuCustomization.emptyPreview") }}</p>
          </div>
        </aside>
      </div>
      <p v-if="error" role="alert" class="px-6 py-2 text-sm text-destructive">{{ error }}</p>
      <DialogFooter class="mx-0 mb-0 shrink-0 rounded-none border-t px-6 py-4 sm:justify-between">
        <Button variant="ghost" :disabled="saving" @click="reset"><RotateCcw class="mr-1 size-3.5" />{{ t("menuCustomization.reset") }}</Button>
        <div class="flex gap-2">
          <Button variant="outline" :disabled="saving" @click="emit('update:open', false)">{{ t("common.cancel") }}</Button>
          <Button :disabled="saving" @click="save">{{ saving ? t("common.processing") : t("common.save") }}</Button>
        </div>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
