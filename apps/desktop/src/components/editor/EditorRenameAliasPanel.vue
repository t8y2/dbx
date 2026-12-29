<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Check, PencilLine, X } from "@lucide/vue";
import type { EditorView } from "@codemirror/view";
import type { SqlBracedParameterOptions } from "@/lib/sql/sqlBracedParameter";
import { buildSqlAliasRenamePlan, type SqlAliasRenameErrorReason } from "@/lib/sql/semantic/aliasRename";
import { applySqlAliasRenameSession, setSqlAliasRenameHighlightsEffect, type SqlAliasRenameSession } from "@/lib/editor/codemirrorSqlAliasRename";
import type { DatabaseType } from "@/types/database";
import type { QueryEditorProps } from "./queryEditorTypes";

const props = defineProps<{
  view: EditorView | null;
  databaseType?: DatabaseType;
  dialect?: QueryEditorProps["dialect"];
  parameterOptions?: SqlBracedParameterOptions;
}>();

const emit = defineEmits<{
  open: [];
  close: [];
}>();

const { t } = useI18n();

const visible = ref(false);
const activeSession = ref<SqlAliasRenameSession | null>(null);
const aliasInput = ref("");
const errorMessage = ref("");
const panelRef = ref<HTMLElement>();
const inputRef = ref<HTMLInputElement>();
const anchorStyle = ref<Record<string, string>>({});

const occurrenceCount = computed(() => activeSession.value?.documentOccurrences.length ?? 0);

function semanticOptions() {
  return {
    databaseType: props.databaseType,
    dialect: props.dialect,
    parameterOptions: props.parameterOptions,
  };
}

function errorMessageFor(reason: SqlAliasRenameErrorReason, detail?: string): string {
  switch (reason) {
    case "empty":
      return t("editor.renameAlias.empty");
    case "reserved":
      return t("editor.renameAlias.reserved");
    case "conflict":
      return t("editor.renameAlias.conflict", { name: detail ?? "" });
    default:
      return t("editor.renameAlias.invalid");
  }
}

function updatePanelPosition(view: EditorView, session: SqlAliasRenameSession) {
  const container = (panelRef.value?.offsetParent as HTMLElement | null | undefined) ?? view.dom.parentElement;
  const coords = view.coordsAtPos(session.documentActiveSpan.start);
  if (!coords || !container) {
    anchorStyle.value = { right: "16px", top: "12px" };
    return;
  }

  const containerRect = container.getBoundingClientRect();
  if (containerRect.width <= 0 || containerRect.height <= 0) {
    anchorStyle.value = { right: "16px", top: "12px" };
    return;
  }
  const panelWidth = panelRef.value?.offsetWidth || 300;
  const panelHeight = panelRef.value?.offsetHeight || 68;
  const padding = 8;

  const rawLeft = coords.left - containerRect.left;
  const maxLeft = Math.max(padding, containerRect.width - panelWidth - padding);
  const left = Math.min(Math.max(padding, rawLeft), maxLeft);

  const belowTop = coords.bottom - containerRect.top + 6;
  const aboveTop = coords.top - containerRect.top - panelHeight - 6;
  const top = belowTop + panelHeight <= containerRect.height - padding || aboveTop < padding ? Math.max(padding, belowTop) : aboveTop;

  anchorStyle.value = { left: `${Math.round(left)}px`, top: `${Math.round(top)}px` };
}

function clearHighlights(view: EditorView | null = props.view) {
  if (!view) return;
  view.dispatch({ effects: setSqlAliasRenameHighlightsEffect.of(null) });
}

function handleDocumentPointerDown(event: PointerEvent) {
  if (!visible.value) return;
  const target = event.target as Node | null;
  if (target && panelRef.value?.contains(target)) return;
  closeRenameAlias(false);
}

function detachOutsideListener() {
  if (typeof document !== "undefined") {
    document.removeEventListener("pointerdown", handleDocumentPointerDown, true);
  }
}

function attachOutsideListener() {
  if (typeof document !== "undefined") {
    document.addEventListener("pointerdown", handleDocumentPointerDown, true);
  }
}

function openRenameAlias(session: SqlAliasRenameSession): boolean {
  const view = props.view;
  if (!view) return false;
  activeSession.value = session;
  aliasInput.value = session.target.currentName;
  errorMessage.value = "";
  visible.value = true;
  updatePanelPosition(view, session);

  view.dispatch({
    effects: setSqlAliasRenameHighlightsEffect.of({
      occurrences: session.documentOccurrences,
      active: session.documentActiveSpan,
    }),
  });

  emit("open");
  attachOutsideListener();

  void nextTick(() => {
    if (!visible.value || !props.view || activeSession.value !== session) return;
    updatePanelPosition(props.view, session);
    const input = inputRef.value;
    if (!input) return;
    input.focus();
    input.select();
  });
  return true;
}

function closeRenameAlias(restoreFocus = true): boolean {
  if (!visible.value) return false;
  visible.value = false;
  activeSession.value = null;
  errorMessage.value = "";
  detachOutsideListener();
  clearHighlights();
  emit("close");
  if (restoreFocus) props.view?.focus();
  return true;
}

function validateInput(showEmptyError: boolean): boolean {
  const session = activeSession.value;
  if (!session) return false;
  const plan = buildSqlAliasRenamePlan(session.statementSql, session.target, aliasInput.value, semanticOptions());
  if (!plan.ok) {
    if (plan.reason === "empty" && !showEmptyError) {
      errorMessage.value = "";
      return false;
    }
    errorMessage.value = errorMessageFor(plan.reason, plan.detail);
    return false;
  }
  errorMessage.value = "";
  return true;
}

function applyRename(): boolean {
  const view = props.view;
  const session = activeSession.value;
  if (!view || !session) return false;

  const result = applySqlAliasRenameSession(view, session, aliasInput.value, semanticOptions());
  if (!result) {
    // Document changed out from under the rename session; close cleanly.
    closeRenameAlias(true);
    return false;
  }
  if (!result.ok) {
    errorMessage.value = errorMessageFor(result.reason, result.detail);
    inputRef.value?.focus();
    return false;
  }

  visible.value = false;
  activeSession.value = null;
  errorMessage.value = "";
  detachOutsideListener();
  emit("close");
  view.focus();
  return true;
}

function onInput() {
  validateInput(false);
}

function onKeydown(event: KeyboardEvent) {
  if (event.isComposing) return;
  if (event.key === "Enter") {
    event.preventDefault();
    event.stopPropagation();
    applyRename();
    return;
  }
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    closeRenameAlias(true);
  }
}

watch(
  () => props.view,
  (nextView, previousView) => {
    if (previousView && previousView !== nextView && visible.value) {
      clearHighlights(previousView);
      visible.value = false;
      activeSession.value = null;
      errorMessage.value = "";
      detachOutsideListener();
      emit("close");
    }
  },
);

onBeforeUnmount(() => {
  detachOutsideListener();
  if (visible.value) clearHighlights();
});

defineExpose({
  openRenameAlias,
  closeRenameAlias,
  isOpen: visible,
});
</script>

<template>
  <Transition enter-active-class="transition-[transform,opacity] duration-150 will-change-[transform,opacity]" leave-active-class="transition-[transform,opacity] duration-100 will-change-[transform,opacity]" enter-from-class="opacity-0 -translate-y-1" leave-to-class="opacity-0 -translate-y-1">
    <div v-if="visible" ref="panelRef" data-sql-rename-alias-panel class="editor-rename-alias-panel absolute z-[9999] isolate flex flex-col gap-1 rounded-lg border border-border bg-popover p-2 text-popover-foreground shadow-xl ring-1 ring-border/60" :style="anchorStyle">
      <div class="flex items-center gap-1.5">
        <span class="flex h-7 w-7 shrink-0 items-center justify-center text-muted-foreground" :title="t('editor.contextMenu.renameAlias')" aria-hidden="true">
          <PencilLine class="h-4 w-4" />
        </span>
        <div
          class="flex h-8 w-44 items-center rounded-md border border-input bg-background focus-within:bg-background-solid focus-within:border-ring focus-within:ring-1 focus-within:ring-ring"
          :class="errorMessage && 'border-destructive focus-within:border-destructive focus-within:ring-destructive'"
        >
          <input
            ref="inputRef"
            v-model="aliasInput"
            data-sql-rename-alias-input
            autocapitalize="off"
            autocorrect="off"
            spellcheck="false"
            class="h-full min-w-0 flex-1 bg-transparent px-2 font-mono text-sm text-foreground outline-none placeholder:text-muted-foreground"
            :placeholder="t('editor.renameAlias.placeholder')"
            :aria-label="t('editor.contextMenu.renameAlias')"
            :aria-invalid="!!errorMessage"
            @input="onInput"
            @keydown="onKeydown"
          />
          <span class="shrink-0 pr-2 text-xs text-muted-foreground" data-sql-rename-alias-count>
            {{ t("editor.renameAlias.occurrences", { count: occurrenceCount }) }}
          </span>
        </div>
        <button type="button" data-sql-rename-alias-confirm class="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground" :title="t('common.confirm')" :aria-label="t('common.confirm')" @click="applyRename">
          <Check class="h-4 w-4" />
        </button>
        <button
          type="button"
          data-sql-rename-alias-cancel
          class="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground"
          :title="t('common.cancel')"
          :aria-label="t('common.cancel')"
          @click="closeRenameAlias(true)"
        >
          <X class="h-4 w-4" />
        </button>
      </div>
      <div v-if="errorMessage" data-sql-rename-alias-error class="max-w-72 pl-8 text-xs text-destructive" aria-live="polite">
        {{ errorMessage }}
      </div>
      <div v-else class="pl-8 text-[11px] text-muted-foreground">
        {{ t("editor.renameAlias.hint") }}
      </div>
    </div>
  </Transition>
</template>
