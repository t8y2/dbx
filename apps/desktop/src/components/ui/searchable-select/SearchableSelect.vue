<script setup lang="ts">
import type { ObjectIconKind } from "@/components/icons/objectIcons";
import ObjectIcon from "@/components/icons/ObjectIcon.vue";
import { computed, nextTick, ref, watch } from "vue";
import type { ComponentPublicInstance, HTMLAttributes } from "vue";
import { Check, ChevronDown, Search, X } from "@lucide/vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import type { ButtonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { OptionHelpPanel } from "@/components/ui/option-help-panel";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { filterDatabaseOptions } from "@/lib/database/databaseOptionSearch";
import { cn } from "@/lib/common/utils";
import { optionHelpPanelOffsetTop } from "@/lib/common/optionHelpPanelOffset";
import { SEARCHABLE_SELECT_HELP_PANEL_ALIGN, searchableSelectKeyboardTooltipOption, searchableSelectSelectedOrFirstHelpOption } from "@/lib/common/searchableSelectTooltip";

const props = withDefaults(
  defineProps<{
    modelValue: string;
    options: string[];
    placeholder: string;
    searchPlaceholder: string;
    emptyText: string;
    loadingText?: string;
    loading?: boolean;
    disabled?: boolean;
    deferPopup?: boolean;
    allowCustom?: boolean;
    triggerId?: string;
    objectKind?: ObjectIconKind;
    triggerVariant?: ButtonVariants["variant"];
    triggerClass?: HTMLAttributes["class"];
    triggerIconClass?: HTMLAttributes["class"];
    contentClass?: HTMLAttributes["class"];
    contentStyle?: HTMLAttributes["style"];
    listClass?: HTMLAttributes["class"];
    itemClass?: HTMLAttributes["class"];
    displayName?: (option: string) => string;
    optionTooltip?: (option: string) => string | undefined;
    normalizeCustom?: (value: string) => string;
    trimCustom?: boolean;
    clearable?: boolean;
    clearSelectedOption?: boolean;
  }>(),
  {
    loading: false,
    disabled: false,
    allowCustom: false,
    clearable: false,
    clearSelectedOption: false,
    trimCustom: true,
    loadingText: "Loading...",
    triggerVariant: "outline",
    triggerIconClass: "size-4 text-muted-foreground",
    displayName: (option: string) => option,
    optionTooltip: () => undefined,
    normalizeCustom: (value: string) => value,
  },
);

const emit = defineEmits<{
  "update:modelValue": [value: string];
  "update:open": [value: boolean];
  "option-hover": [value: string];
  "option-highlight": [value: string | undefined];
  "option-leave": [];
}>();

const slots = defineSlots<{
  "trigger-label"?(props: { value: string; label: string; loading: boolean }): any;
  "option-action"?(props: { option: string; label: string }): any;
  "option-label"?(props: { option: string; label: string }): any;
  "custom-option-label"?(props: { value: string }): any;
}>();

const open = ref(false);
// On dense grids, instantiate the floating layer only for cells that are used.
// Keep it alive on close for keyboard navigation and focus restoration.
const popupMounted = ref(!props.deferPopup || props.clearable || !!props.objectKind || !!slots["trigger-label"]);
watch(
  open,
  (value) => {
    if (value) popupMounted.value = true;
  },
  { flush: "sync" },
);
const searchText = ref("");
const searchInput = ref<InstanceType<typeof Input>>();
const triggerButton = ref<ComponentPublicInstance | HTMLElement>();
const listContainer = ref<HTMLDivElement>();
const listCard = ref<HTMLElement>();
const helpPanel = ref<{ element?: HTMLElement }>();
const highlightIndex = ref(-1);
const activeHelpOption = ref<string>();
const helpPanelOffsetTop = ref(0);
const { t } = useI18n();

let shouldFocusAdjacentOnClose = false;
let tabDirection: 1 | -1 = 1;
let focusRestoreElement: HTMLElement | null = null;

function getTriggerElement(): HTMLElement | undefined {
  const target = triggerButton.value;
  if (!target) return undefined;
  if (target instanceof HTMLElement) return target;
  return target.$el instanceof HTMLElement ? target.$el : undefined;
}

function getFocusableElements(): HTMLElement[] {
  const selector =
    'button:not([disabled]):not([tabindex="-1"]), input:not([disabled]):not([tabindex="-1"]), select:not([disabled]):not([tabindex="-1"]), textarea:not([disabled]):not([tabindex="-1"]), a[href]:not([tabindex="-1"]), [contenteditable="true"]:not([tabindex="-1"]), [tabindex]:not([tabindex="-1"]):not([disabled])';
  return Array.from(document.querySelectorAll<HTMLElement>(selector)).filter((el) => {
    if (listCard.value?.contains(el)) return false;
    if (el.hidden || el.getAttribute("aria-hidden") === "true") return false;
    const style = window.getComputedStyle ? window.getComputedStyle(el) : el.style;
    return style.display !== "none" && style.visibility !== "hidden";
  });
}

function focusAdjacentElement(direction: 1 | -1) {
  const trigger = getTriggerElement();
  if (!trigger) return;
  const elements = getFocusableElements();
  const index = elements.indexOf(trigger);
  if (index >= 0) {
    const target = elements[index + direction];
    if (target) {
      target.focus();
      return;
    }
  }
  trigger.focus();
}

function handleCloseAutoFocus(event: Event) {
  if (!shouldFocusAdjacentOnClose) return;
  event.preventDefault();
  const dir = tabDirection;
  shouldFocusAdjacentOnClose = false;
  focusAdjacentElement(dir);
}

function isPrintableCharacterKey(event: KeyboardEvent): boolean {
  return event.key.length === 1 && !event.ctrlKey && !event.altKey && !event.metaKey && event.key !== " " && !event.isComposing && event.key !== "Process" && event.keyCode !== 229;
}

function handleTriggerKeydown(event: KeyboardEvent) {
  if (props.disabled) return;
  if (event.isComposing || event.key === "Process" || event.keyCode === 229) return;
  if ((event.key === "Backspace" || event.key === "Delete") && props.clearable && props.modelValue) {
    event.preventDefault();
    emit("update:modelValue", "");
    return;
  }
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    open.value = true;
    return;
  }
  if (isPrintableCharacterKey(event)) {
    event.preventDefault();
    if (open.value) {
      searchText.value += event.key;
    } else {
      searchText.value = event.key;
      open.value = true;
    }
  }
}

const selectedLabel = computed(() => {
  if (!props.modelValue && !props.options.includes("")) return props.placeholder;
  return props.displayName(props.modelValue);
});

const triggerBaseClass = computed(() =>
  props.triggerVariant === "outline"
    ? "dbx-searchable-select-trigger dbx-control-chrome h-8 w-full min-w-0 justify-between gap-1.5 border border-input bg-transparent px-2.5 text-sm font-normal shadow-none hover:bg-muted/40 focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30 dark:hover:bg-input/50"
    : "h-6 w-auto max-w-56 min-w-0 justify-between gap-1 border-0 bg-transparent px-1 text-xs font-normal shadow-none hover:bg-muted/50 focus-visible:ring-0",
);

const filteredOptions = computed(() => filterDatabaseOptions(props.options, searchText.value, props.displayName));
const customOptionValue = computed(() => props.normalizeCustom(props.trimCustom ? searchText.value.trim() : searchText.value));
const canSelectCustom = computed(() => props.allowCustom && !!customOptionValue.value && !props.options.includes(customOptionValue.value));
const closedFilteredOptions: string[] = [];
const openFilteredOptions = computed(() => (open.value ? filteredOptions.value : closedFilteredOptions));
const openOptionsSignature = computed(() => (open.value ? props.options.join("\0") : ""));

function highlightSelectedOption() {
  const selectedIndex = filteredOptions.value.findIndex((option) => option === props.modelValue);
  highlightIndex.value = selectedIndex >= 0 ? selectedIndex : 0;
}

async function scrollHighlightedOptionIntoView() {
  await nextTick();
  const container = listContainer.value;
  if (!container || highlightIndex.value < 0) return;
  const buttons = container.querySelectorAll("button");
  const target = buttons[highlightIndex.value];
  target?.scrollIntoView({ block: "nearest" });
  void updateHelpPanelOffset();
}

function highlightAndScrollSelectedOption() {
  highlightSelectedOption();
  void scrollHighlightedOptionIntoView();
}

function activateInitialHelpOption() {
  activeHelpOption.value = searchableSelectSelectedOrFirstHelpOption(filteredOptions.value, props.modelValue, props.optionTooltip);
}

watch(open, async (value) => {
  emit("update:open", value);
  if (!value) {
    searchText.value = "";
    highlightIndex.value = -1;
    activeHelpOption.value = undefined;
    const restoreTarget = focusRestoreElement;
    focusRestoreElement = null;
    if (shouldFocusAdjacentOnClose) {
      const dir = tabDirection;
      shouldFocusAdjacentOnClose = false;
      await nextTick();
      focusAdjacentElement(dir);
    } else if (restoreTarget) {
      // Reka's modal popover refocuses the trigger synchronously on close, so
      // the restore must land on the next tick to win for shortcut-opened
      // dropdowns.
      await nextTick();
      if (restoreTarget.isConnected) restoreTarget.focus();
    }
    return;
  }
  if (searchText.value) {
    highlightIndex.value = optionCount() > 0 ? 0 : -1;
    activateHelpForHighlightedOption();
  } else {
    highlightSelectedOption();
    activateInitialHelpOption();
  }
  await nextTick();
  const input = searchInput.value?.$el as HTMLInputElement | undefined;
  input?.focus();
  if (input) {
    const len = input.value.length;
    input.setSelectionRange?.(len, len);
  }
  void scrollHighlightedOptionIntoView();
});

watch(searchText, () => {
  if (!open.value) return;
  highlightIndex.value = optionCount() > 0 ? 0 : -1;
  activeHelpOption.value = searchableSelectKeyboardTooltipOption(filteredOptions.value, 0, props.optionTooltip);
});

watch([() => (open.value ? props.modelValue : undefined), openOptionsSignature], ([_modelValue], [previousModelValue]) => {
  if (!open.value || previousModelValue === undefined || searchText.value) return;
  activeHelpOption.value = undefined;
  highlightAndScrollSelectedOption();
  activateInitialHelpOption();
});

watch([highlightIndex, openFilteredOptions], () => {
  if (!open.value) return;
  void scrollHighlightedOptionIntoView();
  emit("option-highlight", filteredOptions.value[highlightIndex.value]);
});

const activeHelpContent = computed(() => (activeHelpOption.value ? props.optionTooltip(activeHelpOption.value) : undefined));

function activateHelpForHighlightedOption() {
  activeHelpOption.value = searchableSelectKeyboardTooltipOption(filteredOptions.value, highlightIndex.value, props.optionTooltip);
}

function activateHelpForOption(option: string) {
  activeHelpOption.value = props.optionTooltip(option) ? option : undefined;
  emit("option-hover", option);
}

async function updateHelpPanelOffset() {
  if (!activeHelpOption.value) {
    helpPanelOffsetTop.value = 0;
    return;
  }
  await nextTick();
  const card = listCard.value;
  const panel = helpPanel.value?.element;
  const optionIndex = filteredOptions.value.indexOf(activeHelpOption.value);
  const option = optionIndex >= 0 ? listContainer.value?.querySelectorAll("button")[optionIndex] : undefined;
  if (!card || !panel || !option) {
    helpPanelOffsetTop.value = 0;
    return;
  }
  helpPanelOffsetTop.value = optionHelpPanelOffsetTop({
    activeItemTop: option.getBoundingClientRect().top - card.getBoundingClientRect().top,
    listCardHeight: card.clientHeight,
    panelHeight: panel.clientHeight,
  });
}

watch([activeHelpOption, openFilteredOptions], () => {
  if (!open.value) return;
  void updateHelpPanelOffset();
});

function selectOption(option: string) {
  emit("update:modelValue", option);
  open.value = false;
}

function selectOrClearOption(option: string) {
  selectOption(props.clearSelectedOption && option === props.modelValue ? "" : option);
}

function selectCustomOption() {
  if (!canSelectCustom.value) return;
  selectOption(customOptionValue.value);
}

function optionTitle(option: string) {
  const label = props.displayName(option);
  return label === option ? option : `${label}\n${option}`;
}

function optionCount() {
  return filteredOptions.value.length + (canSelectCustom.value ? 1 : 0);
}

function handleKeydown(event: KeyboardEvent) {
  if (event.isComposing || event.key === "Process" || event.keyCode === 229) return;
  if (event.key === "ArrowDown") {
    event.preventDefault();
    const total = optionCount();
    if (total === 0) return;
    highlightIndex.value = highlightIndex.value < total - 1 ? highlightIndex.value + 1 : 0;
    activateHelpForHighlightedOption();
  } else if (event.key === "ArrowUp") {
    event.preventDefault();
    const total = optionCount();
    if (total === 0) return;
    highlightIndex.value = highlightIndex.value > 0 ? highlightIndex.value - 1 : total - 1;
    activateHelpForHighlightedOption();
  } else if (event.key === "Enter") {
    if (highlightIndex.value < 0 || highlightIndex.value >= optionCount()) return;
    event.preventDefault();
    if (highlightIndex.value < filteredOptions.value.length) {
      selectOrClearOption(filteredOptions.value[highlightIndex.value]);
    } else {
      selectCustomOption();
    }
  } else if (event.key === "Tab") {
    event.preventDefault();
    if (highlightIndex.value >= 0 && highlightIndex.value < optionCount()) {
      if (highlightIndex.value < filteredOptions.value.length) {
        selectOrClearOption(filteredOptions.value[highlightIndex.value]);
      } else {
        selectCustomOption();
      }
    } else {
      open.value = false;
    }
    shouldFocusAdjacentOnClose = true;
    tabDirection = event.shiftKey ? -1 : 1;
  } else if (event.key === "Escape") {
    open.value = false;
  }
}

defineExpose({
  openDropdown: () => {
    if (props.disabled) return false;
    focusRestoreElement = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    open.value = true;
    return true;
  },
});
</script>

<template>
  <Button
    v-if="!popupMounted"
    :id="triggerId"
    ref="triggerButton"
    type="button"
    aria-haspopup="dialog"
    aria-expanded="false"
    :variant="triggerVariant"
    :disabled="disabled"
    :title="selectedLabel"
    :class="cn('relative', triggerBaseClass, triggerClass)"
    @keydown="handleTriggerKeydown"
    @click="open = true"
  >
    <span class="truncate">{{ loading ? loadingText : selectedLabel }}</span>
    <ChevronDown :class="cn('shrink-0 opacity-60', triggerIconClass)" />
  </Button>
  <Popover v-else v-model:open="open">
    <PopoverTrigger as-child>
      <!--
        Keep the trigger Button as the outermost element: triggerClass carries the layout
        utilities consumers depend on (flex-1 / min-w-0 / max-w-* / w-full / h-*), and any
        wrapper element would become the flex item and swallow them. The clearable overlay
        therefore anchors to this button (relative) instead of a wrapper. The overlay is a
        span (not the svg itself) because the Button base sets [&_svg]:pointer-events-none,
        which is also why the old in-trigger @pointerdown.stop never fired; @click.stop
        keeps Reka's bubble-phase trigger onClick (onOpenToggle) from opening the dropdown.
      -->
      <Button :id="triggerId" ref="triggerButton" type="button" :variant="triggerVariant" :disabled="disabled" :title="selectedLabel" :class="cn('relative', triggerBaseClass, triggerClass)" @keydown="handleTriggerKeydown">
        <ObjectIcon v-if="objectKind" :kind="objectKind" />
        <slot name="trigger-label" :value="modelValue" :label="selectedLabel" :loading="loading">
          <span class="truncate" :class="{ 'flex-1 text-left': objectKind }">{{ loading ? loadingText : selectedLabel }}</span>
        </slot>
        <ChevronDown :class="cn('shrink-0 opacity-60', clearable && !disabled && modelValue && 'invisible', triggerIconClass)" />
        <span
          v-if="clearable && !disabled && modelValue"
          class="absolute right-2 top-1/2 z-10 -translate-y-1/2 flex cursor-pointer items-center justify-center opacity-60 hover:opacity-100"
          :aria-label="t('common.clear')"
          :title="t('common.clear')"
          @click.stop.prevent="emit('update:modelValue', '')"
        >
          <X :class="triggerIconClass" />
        </span>
      </Button>
    </PopoverTrigger>
    <PopoverContent :align="SEARCHABLE_SELECT_HELP_PANEL_ALIGN" :class="cn('w-auto max-w-[calc(100vw-1rem)] border-0 bg-transparent p-0 shadow-none ring-0', contentClass)" :style="contentStyle" @close-auto-focus="handleCloseAutoFocus">
      <div class="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-start">
        <div ref="listCard" :class="cn('shrink-0 rounded-md border bg-popover p-1.5 shadow-md', listClass)">
          <div class="relative rounded-md border bg-background">
            <Search class="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-muted-foreground" />
            <span v-if="!searchText" class="pointer-events-none absolute left-[25px] top-1/2 -translate-y-1/2 text-sm text-muted-foreground">{{ searchPlaceholder }}</span>
            <Input ref="searchInput" :model-value="searchText" class="h-6 border-0 pl-6 pr-2 text-sm caret-foreground shadow-none focus-visible:ring-0" @update:model-value="(value) => (searchText = String(value))" @keydown="handleKeydown" />
          </div>
          <div ref="listContainer" class="dbx-searchable-select-list max-h-64 overflow-y-auto py-1" @scroll="updateHelpPanelOffset" @pointerleave="emit('option-leave')">
            <div v-if="loading" class="px-2 py-2 text-sm text-muted-foreground">
              {{ loadingText }}
            </div>
            <template v-else-if="filteredOptions.length">
              <div v-for="(option, index) in filteredOptions" :key="option" class="flex min-w-0 items-center">
                <button
                  type="button"
                  tabindex="-1"
                  :title="optionTooltip(option) ? undefined : optionTitle(option)"
                  :class="
                    cn(
                      'group flex h-8 w-full flex-1 min-w-0 items-center gap-2 rounded-md px-2 text-left text-sm hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground focus-visible:outline-none',
                      props.itemClass,
                      index === highlightIndex && 'bg-accent text-accent-foreground',
                    )
                  "
                  @pointerenter="activateHelpForOption(option)"
                  @click="selectOrClearOption(option)"
                >
                  <span class="relative h-3.5 w-3.5 shrink-0">
                    <Check :class="cn('absolute inset-0 h-3.5 w-3.5', option !== modelValue ? 'opacity-0' : clearSelectedOption ? 'opacity-100 group-hover:opacity-0 group-focus-visible:opacity-0' : 'opacity-100')" />
                    <X v-if="clearSelectedOption && option === modelValue" class="absolute inset-0 h-3.5 w-3.5 opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100" />
                  </span>
                  <ObjectIcon v-if="objectKind" :kind="objectKind" />
                  <!-- Keep custom labels inside the flex row so long content cannot overlap adjacent UI. -->
                  <div class="dbx-searchable-select-option-label min-w-0 flex-1 overflow-hidden">
                    <slot name="option-label" :option="option" :label="displayName?.(option)">
                      <span class="block truncate">{{ displayName?.(option) }}</span>
                    </slot>
                  </div>
                </button>
                <slot name="option-action" :option="option" :label="displayName?.(option)" />
              </div>
              <button
                v-if="canSelectCustom"
                type="button"
                tabindex="-1"
                :title="customOptionValue"
                :class="
                  cn(
                    'flex h-8 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-sm hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground focus-visible:outline-none',
                    props.itemClass,
                    filteredOptions.length === highlightIndex && 'bg-accent text-accent-foreground',
                  )
                "
                @pointerenter="activateHelpForOption(customOptionValue)"
                @click="selectCustomOption"
              >
                <Check class="h-3.5 w-3.5 shrink-0 opacity-0" />
                <div class="dbx-searchable-select-option-label min-w-0 flex-1 overflow-hidden">
                  <slot name="custom-option-label" :value="customOptionValue">
                    <span class="block truncate">{{ customOptionValue }}</span>
                  </slot>
                </div>
              </button>
            </template>
            <button
              v-else-if="canSelectCustom"
              type="button"
              tabindex="-1"
              :title="customOptionValue"
              :class="
                cn(
                  'flex h-8 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-sm hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground focus-visible:outline-none',
                  props.itemClass,
                  0 === highlightIndex && 'bg-accent text-accent-foreground',
                )
              "
              @pointerenter="activateHelpForOption(customOptionValue)"
              @click="selectCustomOption"
            >
              <Check class="h-3.5 w-3.5 shrink-0 opacity-0" />
              <div class="dbx-searchable-select-option-label min-w-0 flex-1 overflow-hidden">
                <slot name="custom-option-label" :value="customOptionValue">
                  <span class="block truncate">{{ customOptionValue }}</span>
                </slot>
              </div>
            </button>
            <div v-else class="px-2 py-2 text-sm text-muted-foreground">
              {{ emptyText }}
            </div>
          </div>
        </div>
        <OptionHelpPanel v-if="activeHelpContent" ref="helpPanel" :content="activeHelpContent" :offset-top="helpPanelOffsetTop" />
      </div>
    </PopoverContent>
  </Popover>
</template>

<style>
.dbx-searchable-select-list {
  scrollbar-width: thin;
  scrollbar-color: color-mix(in oklch, var(--foreground) 30%, transparent) transparent;
}

.dbx-searchable-select-list::-webkit-scrollbar {
  width: 6px;
  height: 6px;
}

.dbx-searchable-select-list::-webkit-scrollbar-track {
  background: transparent;
}

.dbx-searchable-select-list::-webkit-scrollbar-thumb {
  border: 1px solid transparent;
  border-radius: 999px;
  background: color-mix(in oklch, var(--foreground) 30%, transparent);
  background-clip: padding-box;
}

.dbx-searchable-select-list:hover::-webkit-scrollbar-thumb {
  border: 0;
  background: color-mix(in oklch, var(--foreground) 48%, transparent);
}

.dark .dbx-searchable-select-list {
  scrollbar-color: rgb(82, 82, 91) transparent;
}

.dark .dbx-searchable-select-list::-webkit-scrollbar-thumb {
  background: rgb(82, 82, 91);
  background-clip: padding-box;
}

.dark .dbx-searchable-select-list:hover::-webkit-scrollbar-thumb {
  background: rgb(113, 113, 122);
}
</style>
