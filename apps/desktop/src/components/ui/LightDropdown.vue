<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, type Component } from "vue";
import { Check, ChevronDown } from "@lucide/vue";
import LightTooltip from "@/components/ui/LightTooltip.vue";

export interface LightDropdownItem {
  label: string;
  value: string;
  groupLabel?: string;
  title?: string;
  tooltip?: string;
  role?: "menuitem" | "menuitemradio" | "menuitemcheckbox";
  icon?: Component;
  iconClass?: string;
  leadingText?: string;
  disabled?: boolean;
  separatorBefore?: boolean;
  indentLevel?: number;
  trailingAction?: { label: string; icon: Component };
}

const props = withDefaults(
  defineProps<{
    modelValue: string;
    items: LightDropdownItem[];
    ariaLabel?: string;
    contentClass?: string;
    triggerClass?: string;
    triggerTitle?: string;
    triggerIcon?: Component;
    triggerLabel?: string;
    disabled?: boolean;
    showTriggerLabel?: boolean;
    showChevron?: boolean;
    checkPosition?: "left" | "right" | "none";
    align?: "start" | "end";
    triggerIconClass?: string;
    itemIconClass?: string;
    itemClass?: string;
    labelClass?: string;
    selectedValues?: string[];
    highlightSelected?: boolean;
    selectedItemClass?: string;
    selectedCheckClass?: string;
    closeOnSelect?: boolean;
    label?: string;
    matchTriggerWidth?: boolean;
    maxHeight?: string;
  }>(),
  {
    ariaLabel: undefined,
    contentClass: "",
    triggerClass: "flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground",
    triggerTitle: undefined,
    triggerIcon: undefined,
    triggerLabel: undefined,
    disabled: false,
    showTriggerLabel: true,
    showChevron: true,
    checkPosition: "left",
    align: "start",
    triggerIconClass: "h-3 w-3",
    itemIconClass: "h-3 w-3",
    itemClass: "",
    labelClass: "text-muted-foreground px-1.5 py-1 text-xs font-medium",
    selectedValues: undefined,
    highlightSelected: true,
    selectedItemClass: "bg-accent",
    selectedCheckClass: "",
    closeOnSelect: true,
    label: undefined,
    matchTriggerWidth: true,
    maxHeight: "min(420px, calc(100vh - 16px))",
  },
);

const emit = defineEmits<{
  "update:modelValue": [value: string];
  "update:open": [value: boolean];
  "item-action": [value: string];
}>();

const triggerRef = ref<HTMLButtonElement>();
const menuRef = ref<HTMLElement>();
const open = ref(false);
const x = ref(0);
const y = ref(0);
const minWidth = ref(0);
let menuResizeObserver: ResizeObserver | null = null;

const selectedItem = computed(() => props.items.find((item) => item.value === props.modelValue));
const triggerIcon = computed(() => props.triggerIcon ?? selectedItem.value?.icon);
const menuStyle = computed(() => ({
  left: `${x.value}px`,
  top: `${y.value}px`,
  minWidth: props.matchTriggerWidth ? `${minWidth.value}px` : undefined,
  maxHeight: props.maxHeight,
}));

function onScroll(event: Event) {
  const target = event.target;
  if (target instanceof Node && menuRef.value?.contains(target)) return;
  close();
}

function close() {
  const wasOpen = open.value;
  open.value = false;
  menuResizeObserver?.disconnect();
  menuResizeObserver = null;
  document.removeEventListener("pointerdown", onOutsidePointerDown, true);
  document.removeEventListener("keydown", onKeydown);
  window.removeEventListener("scroll", onScroll, true);
  window.removeEventListener("resize", close);
  if (wasOpen) emit("update:open", false);
}

function updatePosition() {
  const trigger = triggerRef.value;
  if (!trigger) return;
  const rect = trigger.getBoundingClientRect();
  x.value = Math.min(Math.max(8, rect.left), window.innerWidth - 8);
  y.value = rect.bottom + 4;
  minWidth.value = rect.width;
}

function fitPositionToViewport() {
  const trigger = triggerRef.value;
  const menu = menuRef.value;
  if (!trigger || !menu) return;
  const triggerRect = trigger.getBoundingClientRect();
  const menuRect = menu.getBoundingClientRect();
  const gap = 4;
  const margin = 8;
  const openBelow = triggerRect.bottom + gap + menuRect.height <= window.innerHeight - margin;
  const preferredX = props.align === "end" ? triggerRect.right - menuRect.width : triggerRect.left;
  x.value = Math.min(Math.max(margin, preferredX), Math.max(margin, window.innerWidth - menuRect.width - margin));
  y.value = openBelow ? triggerRect.bottom + gap : Math.max(margin, triggerRect.top - menuRect.height - gap);
}

function menuItems(): HTMLButtonElement[] {
  return [...(menuRef.value?.querySelectorAll<HTMLButtonElement>('button[role^="menuitem"]:not(:disabled)') ?? [])];
}

function openMenu(focus?: "first" | "last") {
  if (props.disabled) return;
  updatePosition();
  open.value = true;
  emit("update:open", true);
  nextTick(() => {
    fitPositionToViewport();
    if (menuRef.value && typeof ResizeObserver !== "undefined") {
      menuResizeObserver?.disconnect();
      menuResizeObserver = new ResizeObserver(() => fitPositionToViewport());
      menuResizeObserver.observe(menuRef.value);
    }
    if (focus) {
      const items = menuItems();
      (focus === "first" ? items[0] : items[items.length - 1])?.focus();
    }
  });
  document.addEventListener("pointerdown", onOutsidePointerDown, true);
  document.addEventListener("keydown", onKeydown);
  window.addEventListener("scroll", onScroll, true);
  window.addEventListener("resize", close);
}

function toggle() {
  if (open.value) {
    close();
  } else {
    openMenu();
  }
}

function onOutsidePointerDown(event: PointerEvent) {
  const target = event.target as Node;
  if (triggerRef.value?.contains(target) || menuRef.value?.contains(target)) return;
  close();
}

function onKeydown(event: KeyboardEvent) {
  if (event.key === "Escape") {
    event.preventDefault();
    const restoreFocus = menuRef.value?.contains(document.activeElement);
    close();
    if (restoreFocus) triggerRef.value?.focus();
    return;
  }
  if (!menuRef.value?.contains(document.activeElement) && document.activeElement !== triggerRef.value) return;
  const items = menuItems();
  if (!items.length) return;
  const index = items.indexOf(document.activeElement as HTMLButtonElement);
  let next: number;
  switch (event.key) {
    case "ArrowDown":
      next = (index + 1) % items.length;
      break;
    case "ArrowUp":
      next = index < 0 ? items.length - 1 : (index - 1 + items.length) % items.length;
      break;
    case "Home":
      next = 0;
      break;
    case "End":
      next = items.length - 1;
      break;
    default:
      return;
  }
  event.preventDefault();
  event.stopPropagation();
  items[next]?.focus();
}

function onTriggerKeydown(event: KeyboardEvent) {
  if (open.value || (event.key !== "ArrowDown" && event.key !== "ArrowUp")) return;
  event.preventDefault();
  event.stopPropagation();
  openMenu(event.key === "ArrowDown" ? "first" : "last");
}

function isItemSelected(item: LightDropdownItem) {
  if (props.selectedValues) return props.selectedValues.includes(item.value);
  return item.value === props.modelValue;
}

function selectItem(item: LightDropdownItem) {
  if (item.disabled) return;
  emit("update:modelValue", item.value);
  if (props.closeOnSelect) close();
}

function selectItemOnKeyboard(item: LightDropdownItem, event: MouseEvent) {
  // Keyboard activation (Enter/Space) emits a click with detail 0; mouse
  // clicks are already handled by pointerdown, so only pick up keyboard here
  // to avoid selecting twice for one press.
  if (event.detail === 0) selectItem(item);
}

function activateItemAction(item: LightDropdownItem) {
  close();
  triggerRef.value?.focus();
  emit("item-action", item.value);
}

onBeforeUnmount(close);

defineExpose({ close });
</script>

<template>
  <button ref="triggerRef" type="button" :class="triggerClass" :title="triggerTitle ?? selectedItem?.title" :aria-label="ariaLabel" aria-haspopup="menu" :aria-expanded="open" :disabled="disabled" @click="toggle" @keydown="onTriggerKeydown">
    <slot name="trigger-icon" :open="open">
      <component :is="triggerIcon" v-if="triggerIcon" :class="triggerIconClass" />
    </slot>
    <slot v-if="showTriggerLabel" name="trigger-label">
      <span>{{ triggerLabel ?? selectedItem?.label }}</span>
    </slot>
    <ChevronDown v-if="showChevron" class="h-3 w-3 opacity-50" />
  </button>
  <Teleport to="body">
    <div v-if="open" ref="menuRef" class="pointer-events-auto fixed z-(--dbx-floating-layer-z-index) min-w-32 overflow-x-hidden overflow-y-auto rounded-md p-1 cn-menu-translucent text-popover-foreground" :class="contentClass" :style="menuStyle" role="menu" @pointerdown.prevent>
      <div v-if="label" :class="labelClass">{{ label }}</div>
      <div v-if="label" class="bg-border -mx-1 my-1 h-px" />
      <template v-for="item in items" :key="item.value">
        <div v-if="item.separatorBefore" class="bg-border -mx-1 my-1 h-px" />
        <div v-if="item.groupLabel" class="px-1.5 py-1 text-[11px] font-medium text-muted-foreground">{{ item.groupLabel }}</div>
        <div :class="item.trailingAction ? 'group/row relative' : 'contents'" role="presentation">
          <LightTooltip :text="item.tooltip ?? ''" side="right" :delay="1000" :close-delay="0">
            <button
              type="button"
              class="flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-sm outline-hidden hover:bg-accent hover:text-accent-foreground disabled:pointer-events-none disabled:opacity-50"
              :class="[itemClass, item.trailingAction && 'pe-8', highlightSelected && isItemSelected(item) ? selectedItemClass : '']"
              :disabled="item.disabled"
              :title="item.title"
              :style="{ paddingInlineStart: `${0.375 + (item.indentLevel ?? 0) * 0.75}rem` }"
              :role="item.role ?? 'menuitem'"
              :aria-checked="item.role === 'menuitemradio' || item.role === 'menuitemcheckbox' ? isItemSelected(item) : undefined"
              @pointerdown.prevent="selectItem(item)"
              @click="selectItemOnKeyboard(item, $event)"
            >
              <Check v-if="checkPosition === 'left'" class="h-3 w-3 shrink-0" :class="[isItemSelected(item) ? selectedCheckClass : 'opacity-0']" />
              <span v-if="item.leadingText" class="inline-flex h-5 w-6 shrink-0 items-center justify-center text-sm font-medium leading-none">
                {{ item.leadingText }}
              </span>
              <component :is="item.icon" v-if="item.icon" :class="[itemIconClass, 'shrink-0 text-muted-foreground', item.iconClass]" />
              <span class="truncate">{{ item.label }}</span>
              <Check v-if="checkPosition === 'right' && isItemSelected(item)" class="ml-auto h-4 w-4 shrink-0" :class="selectedCheckClass" />
            </button>
          </LightTooltip>
          <button
            v-if="item.trailingAction"
            type="button"
            role="menuitem"
            :aria-label="item.trailingAction.label"
            :title="item.trailingAction.label"
            class="absolute end-0.5 top-1/2 flex size-6 -translate-y-1/2 items-center justify-center rounded-sm text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring pointer-fine:pointer-events-none pointer-fine:opacity-0 pointer-fine:group-hover/row:pointer-events-auto pointer-fine:group-hover/row:opacity-100 pointer-fine:focus-visible:pointer-events-auto pointer-fine:focus-visible:opacity-100"
            @click="activateItemAction(item)"
          >
            <component :is="item.trailingAction.icon" class="size-3.5" />
          </button>
        </div>
      </template>
      <slot />
    </div>
  </Teleport>
</template>
