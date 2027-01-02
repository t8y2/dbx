<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { ArrowRight, GripHorizontal, X } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import * as api from "@/lib/backend/api";
import type { ConnectionConfig } from "@/types/database";
import McpMaskingScopePicker from "./McpMaskingScopePicker.vue";
import { applyMaskingActionToString, normalizeMaskingScopeTargets, validateRegexPattern, type MaskingVisibleConnectionItem, type McpCustomMaskingRule, type McpMaskingAction, type McpMaskingMatchMode, type McpMaskingRuleScopeMode, type McpMaskingScopeTarget } from "@/lib/mcp/mcpMasking";

const props = withDefaults(
  defineProps<{
    open: boolean;
    mode: "create" | "edit" | "clone";
    initialRule?: Partial<McpCustomMaskingRule> | null;
    visibleConnections: readonly MaskingVisibleConnectionItem[];
    onlyMcpChannelActive?: boolean;
    defaultOnlyShowMcpOpen?: boolean;
    loadDatabases?: (connection: ConnectionConfig) => Promise<string[]>;
    databaseCache?: Map<string, string[]>;
    stableHashes?: Readonly<Record<string, string>>;
  }>(),
  {
    initialRule: null,
    onlyMcpChannelActive: false,
    defaultOnlyShowMcpOpen: false,
    loadDatabases: undefined,
    databaseCache: undefined,
    stableHashes: undefined,
  },
);

const emit = defineEmits<{
  "update:open": [value: boolean];
  save: [rule: McpCustomMaskingRule];
}>();

const { t } = useI18n();

// Form draft fields
const ruleId = ref("");
const ruleName = ref("");
const scopeMode = ref<McpMaskingRuleScopeMode>("all");
const scopes = ref<McpMaskingScopeTarget[]>([]);
const skipScopes = ref<McpMaskingScopeTarget[]>([]);
const matchMode = ref<McpMaskingMatchMode>("column_wildcard");
const tablePattern = ref("");
const pattern = ref("");
const actionType = ref<McpMaskingAction["type"]>("partial_mask");
const prefixKeep = ref(3);
const suffixKeep = ref(4);
const maskChar = ref("*");
const fixedReplacement = ref("******");

// Draggable floating window state (aligned with DdlViewDialog.vue, resets on open)
const DIALOG_DRAG_THRESHOLD_PX = 4;
const dragOffset = ref({ x: 0, y: 0 });
const isDragging = ref(false);
const dragStartPointer = ref({ x: 0, y: 0 });
const dialogStartRect = ref({ left: 0, top: 0, width: 768, height: 520 });
const activePointerId = ref<number | null>(null);

function resetDragPosition() {
  dragOffset.value = { x: 0, y: 0 };
  isDragging.value = false;
  activePointerId.value = null;
}

function hydrateFromInitial() {
  const src = props.initialRule;
  ruleId.value = props.mode === "edit" && src?.id ? src.id : `rule-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  ruleName.value = src?.name ?? "";
  scopeMode.value = src?.scopeMode === "selected" ? "selected" : "all";
  scopes.value = normalizeMaskingScopeTargets(src?.scopes ?? []);
  skipScopes.value = normalizeMaskingScopeTargets(src?.skipScopes ?? []);
  matchMode.value = src?.matchMode ?? "column_wildcard";
  tablePattern.value = src?.tablePattern ?? "";
  pattern.value = src?.pattern ?? "";

  const act = src?.action;
  if (act) {
    actionType.value = act.type;
    if (act.type === "partial_mask") {
      prefixKeep.value = act.prefixKeep;
      suffixKeep.value = act.suffixKeep;
      maskChar.value = act.maskChar || "*";
    } else if (act.type === "fixed_replace") {
      fixedReplacement.value = act.replacement || "******";
    }
  } else {
    actionType.value = "partial_mask";
    prefixKeep.value = 3;
    suffixKeep.value = 4;
    maskChar.value = "*";
    fixedReplacement.value = "******";
  }
}

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) {
      resetDragPosition();
      hydrateFromInitial();
    } else {
      resetDragPosition();
    }
  },
  { immediate: true },
);

function onHeaderPointerDown(event: PointerEvent) {
  const target = event.target;
  if ((event.button !== undefined && event.button !== 0) || (target instanceof Element && target.closest("button"))) {
    return;
  }
  isDragging.value = false;
  activePointerId.value = event.pointerId;
  dragStartPointer.value = { x: event.clientX, y: event.clientY };
  const headerEl = event.currentTarget as HTMLElement | null;
  const dialogRect = headerEl?.closest<HTMLElement>("[data-slot='dialog-content']")?.getBoundingClientRect();
  if (dialogRect && dialogRect.width > 0 && dialogRect.height > 0) {
    dialogStartRect.value = {
      left: dialogRect.left,
      top: dialogRect.top,
      width: dialogRect.width,
      height: dialogRect.height,
    };
  } else {
    const fallbackWidth = Math.min(768, Math.max(320, window.innerWidth - 32));
    const fallbackHeight = Math.min(520, Math.max(280, window.innerHeight - 32));
    dialogStartRect.value = {
      left: (window.innerWidth - fallbackWidth) / 2 + dragOffset.value.x,
      top: (window.innerHeight - fallbackHeight) / 2 + dragOffset.value.y,
      width: fallbackWidth,
      height: fallbackHeight,
    };
  }
  headerEl?.setPointerCapture?.(event.pointerId);
}

function onHeaderPointerMove(event: PointerEvent) {
  if (activePointerId.value === null || event.pointerId !== activePointerId.value) return;
  const dx = event.clientX - dragStartPointer.value.x;
  const dy = event.clientY - dragStartPointer.value.y;
  if (!isDragging.value) {
    if (Math.hypot(dx, dy) < DIALOG_DRAG_THRESHOLD_PX) return;
    isDragging.value = true;
  }
  const { width, height } = dialogStartRect.value;
  const maxLeft = Math.max(16, window.innerWidth - width - 16);
  const maxTop = Math.max(16, window.innerHeight - height - 16);
  const left = Math.max(16, Math.min(maxLeft, dialogStartRect.value.left + dx));
  const top = Math.max(16, Math.min(maxTop, dialogStartRect.value.top + dy));
  dragOffset.value = {
    x: left - (window.innerWidth - width) / 2,
    y: top - (window.innerHeight - height) / 2,
  };
}

function onHeaderPointerEnd(event: PointerEvent) {
  if (activePointerId.value === null || event.pointerId !== activePointerId.value) return;
  isDragging.value = false;
  activePointerId.value = null;
  try {
    (event.currentTarget as HTMLElement | null)?.releasePointerCapture?.(event.pointerId);
  } catch {
    // Pointer capture may already have been released.
  }
}

const dialogTransformStyle = computed(() => {
  const moved = isDragging.value || dragOffset.value.x !== 0 || dragOffset.value.y !== 0;
  return {
    transform: moved ? `translate(${dragOffset.value.x}px, ${dragOffset.value.y}px)` : undefined,
    transition: isDragging.value ? "none" : "transform 0.12s ease-out",
  };
});

const currentAction = computed<McpMaskingAction>(() => {
  switch (actionType.value) {
    case "partial_mask":
      return {
        type: "partial_mask",
        prefixKeep: Math.max(0, Math.min(64, Number(prefixKeep.value) || 0)),
        suffixKeep: Math.max(0, Math.min(64, Number(suffixKeep.value) || 0)),
        maskChar: [...(maskChar.value || "*")][0] ?? "*",
      };
    case "email_mask":
      return { type: "email_mask" };
    case "fixed_replace":
      return { type: "fixed_replace", replacement: fixedReplacement.value || "******" };
    case "stable_hash":
      return { type: "stable_hash" };
    case "remove_column":
      return { type: "remove_column" };
    case "block_query":
      return { type: "block_query" };
    case "allow":
    default:
      return { type: "allow" };
  }
});

const patternError = computed<string | null>(() => {
  const trimmed = pattern.value.trim();
  if (!trimmed) return null;
  if (matchMode.value === "column_regex" || matchMode.value === "value_regex") {
    return validateRegexPattern(trimmed);
  }
  return null;
});

const scopeValid = computed<boolean>(() => scopeMode.value === "all" || scopes.value.length > 0);
const canSave = computed<boolean>(() => Boolean(pattern.value.trim()) && !patternError.value && scopeValid.value);

const previewSampleInput = computed<string>(() => {
  if (actionType.value === "email_mask") return "zhangsan@company.com";
  const lower = pattern.value.toLowerCase();
  if (lower.includes("mail")) return "zhangsan@company.com";
  if (lower.includes("card") || lower.includes("id_")) return "110101199003071234";
  if (lower.includes("salary") || lower.includes("pay") || lower.includes("amount")) return "35000.00";
  if (lower.includes("memo") || lower.includes("note")) return t("settings.mcpMasking.sampleMemoShort");
  return "13800138000";
});

const localStableHashes = ref<Record<string, string>>({});
const mergedStableHashes = computed<Record<string, string>>(() => ({
  ...props.stableHashes,
  ...localStableHashes.value,
}));

watch(
  [() => props.open, actionType, previewSampleInput],
  async ([isOpen, act, sample]) => {
    if (!isOpen || act !== "stable_hash" || !sample || mergedStableHashes.value[sample]) return;
    try {
      const resolved = await api.computeDataMaskingHashes([sample]);
      if (resolved && Object.keys(resolved).length > 0) {
        localStableHashes.value = { ...localStableHashes.value, ...resolved };
      }
    } catch {
      // Fallback to deterministic preview hash in offline test mode
    }
  },
  { immediate: true },
);

const previewSampleOutput = computed<string>(() => {
  if (actionType.value === "remove_column") return t("settings.mcpMasking.previewColumnRemoved");
  if (actionType.value === "block_query") return t("settings.mcpMasking.previewQueryBlocked");
  if (actionType.value === "allow") return `${previewSampleInput.value} (${t("settings.mcpMasking.actionAllow")})`;
  return applyMaskingActionToString(previewSampleInput.value, currentAction.value, mergedStableHashes.value);
});

const dialogTitle = computed(() => t(props.mode === "edit" ? "settings.mcpMasking.ruleDialogTitleEdit" : props.mode === "clone" ? "settings.mcpMasking.ruleDialogTitleClone" : "settings.mcpMasking.ruleDialogTitleCreate"));

function close() {
  emit("update:open", false);
}

function submit() {
  if (!canSave.value) return;
  const trimmedName = ruleName.value.trim();
  const trimmedTable = tablePattern.value.trim();
  emit("save", {
    id: ruleId.value,
    ...(trimmedName ? { name: trimmedName } : {}),
    enabled: props.initialRule?.enabled ?? true,
    scopeMode: scopeMode.value,
    scopes: scopeMode.value === "selected" ? normalizeMaskingScopeTargets(scopes.value) : [],
    ...(skipScopes.value.length > 0 ? { skipScopes: skipScopes.value } : {}),
    ...(trimmedTable && matchMode.value !== "value_regex" ? { tablePattern: trimmedTable } : {}),
    matchMode: matchMode.value,
    pattern: pattern.value.trim(),
    action: currentAction.value,
  });
  close();
}
</script>

<template>
  <Dialog :open="props.open" @update:open="!$event && close()">
    <!-- Non-blurring ultra-light overlay so underlying existing rules remain crystal-clear when dragged aside,
         while registering in `useDialogLayerOrder` so child Select/Popover portals stack above this dialog. -->
    <DialogContent :style="dialogTransformStyle" :show-close-button="false" overlay-class="bg-black/10 dark:bg-black/20 backdrop-blur-none" class="flex max-h-[88vh] w-full max-w-3xl flex-col gap-0 overflow-hidden bg-background p-0 text-foreground shadow-xl sm:max-w-3xl" data-mcp-masking-rule-dialog>
      <!-- Draggable Header -->
      <header class="flex shrink-0 cursor-move select-none items-center justify-between gap-3 border-b bg-muted/30 px-4 py-3" data-mcp-masking-rule-dialog-header @pointerdown="onHeaderPointerDown" @pointermove="onHeaderPointerMove" @pointerup="onHeaderPointerEnd" @pointercancel="onHeaderPointerEnd">
        <div class="flex min-w-0 items-center gap-2">
          <GripHorizontal class="size-4 shrink-0 text-muted-foreground" />
          <div class="min-w-0">
            <DialogTitle class="truncate text-sm font-semibold">{{ dialogTitle }}</DialogTitle>
            <p class="mt-0.5 truncate text-[11px] text-muted-foreground">{{ t("settings.mcpMasking.ruleDialogDragHint") }}</p>
          </div>
        </div>
        <Button type="button" variant="ghost" size="icon" class="size-7 shrink-0" :aria-label="t('common.close')" @pointerdown.stop @click="close">
          <X class="size-4" />
        </Button>
      </header>

      <!-- Scrollable Form Body -->
      <div class="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
        <!-- Step 1: Effective Scope -->
        <section class="space-y-2">
          <Label class="text-xs font-semibold">{{ t("settings.mcpMasking.ruleStepScope") }}</Label>
          <div class="flex flex-wrap gap-2">
            <label class="flex cursor-pointer items-center gap-2 rounded-md border px-3 py-2 text-xs transition-colors" :class="scopeMode === 'all' ? 'border-primary bg-primary/5 font-medium' : 'hover:bg-muted/40'">
              <input v-model="scopeMode" type="radio" value="all" class="m-0" />
              <span>{{ t("settings.mcpMasking.ruleScopeAllConnections") }}</span>
            </label>
            <label class="flex cursor-pointer items-center gap-2 rounded-md border px-3 py-2 text-xs transition-colors" :class="scopeMode === 'selected' ? 'border-primary bg-primary/5 font-medium' : 'hover:bg-muted/40'">
              <input v-model="scopeMode" type="radio" value="selected" class="m-0" />
              <span>{{ t("settings.mcpMasking.ruleScopeSelectedConnections") }}</span>
            </label>
          </div>

          <McpMaskingScopePicker v-if="scopeMode === 'selected'" v-model="scopes" :visible-connections="visibleConnections" :only-mcp-channel-active="onlyMcpChannelActive" :default-only-show-mcp-open="defaultOnlyShowMcpOpen" :load-databases="loadDatabases" :database-cache="databaseCache" />
          <p v-if="scopeMode === 'selected' && !scopes.length" class="text-xs text-amber-700 dark:text-amber-300">
            {{ t("settings.mcpMasking.ruleScopeRequiredHint") }}
          </p>
        </section>

        <!-- Step 2: Match Target -->
        <section class="space-y-3 border-t pt-3">
          <Label class="text-xs font-semibold">{{ t("settings.mcpMasking.ruleStepTarget") }}</Label>
          <div class="grid gap-3 sm:grid-cols-2">
            <div class="space-y-1.5">
              <Label class="text-xs text-muted-foreground">{{ t("settings.mcpMasking.ruleMatchModeLabel") }}</Label>
              <Select v-model="matchMode">
                <SelectTrigger class="h-8 w-full text-xs" data-mcp-masking-rule-match-mode>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="column_wildcard">{{ t("settings.mcpMasking.matchModeColumnWildcard") }}</SelectItem>
                  <SelectItem value="column_regex">{{ t("settings.mcpMasking.matchModeColumnRegex") }}</SelectItem>
                  <SelectItem value="value_regex">{{ t("settings.mcpMasking.matchModeValueRegex") }}</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div class="space-y-1.5">
              <Label class="text-xs text-muted-foreground">{{ t("settings.mcpMasking.ruleOptionalNameLabel") }}</Label>
              <Input v-model="ruleName" class="h-8 text-xs" :placeholder="t('settings.mcpMasking.ruleOptionalNamePlaceholder')" />
            </div>
          </div>

          <div v-if="matchMode !== 'value_regex'" class="space-y-1.5">
            <Label class="text-xs text-muted-foreground">{{ t("settings.mcpMasking.ruleTablePatternLabel") }}</Label>
            <Input v-model="tablePattern" class="h-8 font-mono text-xs" :placeholder="t('settings.mcpMasking.ruleTablePatternPlaceholder')" spellcheck="false" />
          </div>

          <div class="space-y-1.5">
            <Label class="text-xs text-muted-foreground">
              {{ t(matchMode === "column_wildcard" ? "settings.mcpMasking.ruleColumnWildcardLabel" : matchMode === "column_regex" ? "settings.mcpMasking.ruleColumnRegexLabel" : "settings.mcpMasking.ruleValueRegexLabel") }}
            </Label>
            <Input
              v-model="pattern"
              class="h-8 font-mono text-xs"
              :placeholder="t(matchMode === 'column_wildcard' ? 'settings.mcpMasking.ruleColumnWildcardPlaceholder' : matchMode === 'column_regex' ? 'settings.mcpMasking.ruleColumnRegexPlaceholder' : 'settings.mcpMasking.ruleValueRegexPlaceholder')"
              spellcheck="false"
              data-mcp-masking-rule-pattern
            />
            <p v-if="patternError" role="alert" class="text-xs text-destructive">
              {{ t("settings.mcpMasking.ruleInvalidRegex", { error: patternError }) }}
            </p>
          </div>
        </section>

        <!-- Step 3: Masking Action -->
        <section class="space-y-3 border-t pt-3">
          <Label class="text-xs font-semibold">{{ t("settings.mcpMasking.ruleStepAction") }}</Label>
          <div class="grid gap-3 sm:grid-cols-2">
            <div class="space-y-1.5">
              <Label class="text-xs text-muted-foreground">{{ t("settings.mcpMasking.ruleActionTypeLabel") }}</Label>
              <Select v-model="actionType">
                <SelectTrigger class="h-8 w-full text-xs" data-mcp-masking-rule-action-type>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="partial_mask">{{ t("settings.mcpMasking.actionPartialMask") }}</SelectItem>
                  <SelectItem value="email_mask">{{ t("settings.mcpMasking.actionEmailMask") }}</SelectItem>
                  <SelectItem value="fixed_replace">{{ t("settings.mcpMasking.actionFixedReplace") }}</SelectItem>
                  <SelectItem value="stable_hash">{{ t("settings.mcpMasking.actionStableHash") }}</SelectItem>
                  <SelectItem value="remove_column">{{ t("settings.mcpMasking.actionRemoveColumn") }}</SelectItem>
                  <SelectItem value="block_query">{{ t("settings.mcpMasking.actionBlockQuery") }}</SelectItem>
                  <SelectItem value="allow">{{ t("settings.mcpMasking.actionAllow") }}</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div v-if="actionType === 'partial_mask'" class="grid grid-cols-3 gap-2">
              <div class="space-y-1.5">
                <Label class="text-xs text-muted-foreground">{{ t("settings.mcpMasking.prefixKeepLabel") }}</Label>
                <Input v-model.number="prefixKeep" type="number" min="0" max="64" class="h-8 text-xs" />
              </div>
              <div class="space-y-1.5">
                <Label class="text-xs text-muted-foreground">{{ t("settings.mcpMasking.suffixKeepLabel") }}</Label>
                <Input v-model.number="suffixKeep" type="number" min="0" max="64" class="h-8 text-xs" />
              </div>
              <div class="space-y-1.5">
                <Label class="text-xs text-muted-foreground">{{ t("settings.mcpMasking.maskCharLabel") }}</Label>
                <Input v-model="maskChar" maxlength="1" class="h-8 font-mono text-xs" placeholder="*" />
              </div>
            </div>

            <div v-else-if="actionType === 'fixed_replace'" class="space-y-1.5">
              <Label class="text-xs text-muted-foreground">{{ t("settings.mcpMasking.replacementTextLabel") }}</Label>
              <Input v-model="fixedReplacement" class="h-8 font-mono text-xs" placeholder="******" />
            </div>
          </div>

          <!-- Live inline transformation preview -->
          <div class="flex flex-wrap items-center gap-2 rounded-md border bg-muted/30 px-3 py-2 text-xs">
            <span class="text-muted-foreground">{{ t("settings.mcpMasking.liveEffectLabel") }}</span>
            <code class="rounded border bg-background px-1.5 py-0.5 font-mono text-[11px]">{{ previewSampleInput }}</code>
            <ArrowRight class="size-3.5 text-muted-foreground" />
            <code class="rounded border bg-background px-1.5 py-0.5 font-mono text-[11px] font-medium text-primary">{{ previewSampleOutput }}</code>
          </div>
        </section>
      </div>

      <!-- Footer -->
      <footer class="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t bg-muted/20 px-4 py-2.5">
        <span class="text-[11px] text-muted-foreground">{{ t("settings.mcpMasking.ruleDialogDraftHint") }}</span>
        <div class="ml-auto flex items-center gap-2">
          <Button type="button" variant="outline" size="sm" @click="close">{{ t("common.cancel") }}</Button>
          <Button type="button" size="sm" :disabled="!canSave" data-mcp-masking-rule-submit @click="submit">{{ t("common.confirm") }}</Button>
        </div>
      </footer>
    </DialogContent>
  </Dialog>
</template>
