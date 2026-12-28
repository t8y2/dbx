import { sqlDocumentText } from "@/lib/editor/sqlDocumentText";
import { type RoutineCompletionTarget } from "./useQueryEditorCompletionMetadata";
import { computed, ref } from "vue";
import { currentCompletions, pickedCompletion, selectedCompletion, setSelectedCompletion, type Completion, type CompletionContext, type CompletionResult } from "@codemirror/autocomplete";
import { EditorSelection, EditorState, StateEffect, Transaction, type ChangeSet, type Text } from "@codemirror/state";
import type { EditorView as EditorViewType } from "@codemirror/view";
import { type QueryCompletionItem, type BatchColumnSelectionActionItem } from "./useQueryEditorBatchSelection";
import type { CompletionMetadataScope } from "./queryEditorTypes";
import { completionMatchRanges } from "@/lib/common/completionMatch";
import { matchesIdentifierSearch } from "@/lib/sql/identifierSearch";
import {
  buildSnippetMenuItems,
  buildSnippetItems,
  buildSqlCompletionItemsFromContext,
  buildPostgresSequenceLiteralCompletionItems,
  getSqlCompletionContext,
  getSqlCompletionResultValidFor,
  getSqlProcedureCall,
  isSqlLikeCompletionStatement,
  matchesTableSearch,
  normalizeIdentifierPart,
  postgresCompletionQualifierMatches,
  postgresCompletionSchema,
  postgresCompletionTableName,
  prepareSqlCompletionReplacement,
  quotedCompletionFilterPrefix,
  recordCompletionSelection,
  shouldAutoOpenSqlCompletion,
  sqlWhitespaceCompletionContext,
  shouldChainSqlCompletionAfterAccept,
  extractCteDefinitions,
} from "@/lib/sql/sqlCompletion";
import { originForSqlCompletionProvider, originForTypedSqlCompletionStart, shouldAllowSqlCompletionTrigger, type SqlCompletionTriggerFacts, type SqlCompletionTriggerOrigin } from "@/lib/sql/sqlCompletionTriggerPolicy";
import { excludedCompletionLabelSet, filterExcludedCompletions } from "@/lib/editor/excludedCompletions";
import { driverProfileHasCompletionCandidates } from "@/lib/database/driverProfileExtensions";
import { buildElasticsearchCompletionItemsFromContext, elasticsearchCompletionNeedsFields, getElasticsearchCompletionContext, getElasticsearchCompletionResultValidFor, shouldAutoOpenElasticsearchCompletion, type ElasticsearchCompletionField } from "@/lib/elasticsearch/elasticsearchCompletion";
import {
  buildMongoCompletionItemsFromContext,
  foldMongoKeySeparator,
  getMongoCompletionContext,
  getMongoCompletionResultValidFor,
  mongoCompletionNeedsCollections,
  mongoCompletionNeedsDatabases,
  mongoCompletionNeedsFields,
  mongoCompletionNeedsIndexes,
  shouldAutoOpenMongoCompletion,
} from "@/lib/mongo/mongoCompletion";
import { buildSoqlCompletionItems, getSoqlCompletionContext, getSoqlCompletionResultValidFor, resolveSoqlFieldCandidates, resolveSoqlValueField, shouldAutoOpenSoqlCompletion, soqlCompletionNeedsObjects, type SoqlCompletionField, type SoqlCompletionObject } from "@/lib/soql/soqlCompletion";
import {
  buildSqlServerUseDatabaseCompletionItems,
  mergeSqlCompletionQualifierNames,
  resolveSqlCompletionRoutineLookupTarget,
  resolveSqlCompletionSchemaLookupDatabase,
  resolveSqlCompletionScope,
  resolveSqlCompletionTableLookupTarget,
  sqlServerUseCompletionDatabaseNames,
  sqlServerUseDatabaseBeforeCursor,
} from "@/lib/sql/sqlCompletionLookupTarget";
import { appendSqlCompletionSpace, additionalSnippetApplyTargets } from "@/lib/editor/sqlCompletionInsertion";
import { completionReplacementTo, shouldResolveSqlColumnCompletion } from "@/lib/editor/batchColumnSelection";
import { completionLabelPresentation } from "@/lib/editor/sqlCompletionPresentation";
import { loadRoutineParameters } from "@/lib/table/routineParameters";
import { tokenizeSqlSemantic } from "@/lib/sql/semantic/tokens";
import { currentExecutableStatementRange } from "@/lib/sql/sqlStatementRanges";
import { isSchemaAware, supportsDatabaseNameCompletion } from "@/lib/database/databaseFeatureSupport";
import { sqlSnippetDatabaseTypeForConnection } from "@/lib/database/jdbcDialect";
import { oracleDatabaseLinkCompletionItems } from "@/lib/sql/oracleDatabaseLinkCompletion";
import { isOracleCompletionDatabase, isSequenceCompletionDatabase, oracleCompletionTablesForScope, type OracleCompletionTableScope } from "@/lib/sql/oracleCompletionSession";
import { buildRedisCompletionItemsFromContext, getRedisCompletionContext, getRedisCompletionResultValidFor, shouldAutoOpenRedisCompletion, takesKeyArgument } from "@/lib/redis/redisCompletion";
import { buildGraphCompletionItems, getGraphCompletionContext, graphCompletionValidFor, shouldAutoOpenGraphCompletion } from "@/lib/graph/graphCompletion";
import { isGraphQueryDatabase, type GraphQueryDatabase } from "@/lib/graph/graphQueryLanguage";
import type { SqlCompletionColumn, SqlCompletionContext, SqlCompletionForeignKey, SqlCompletionItem, SqlCompletionObject, SqlCompletionReferencedTable, SqlCompletionTable } from "@/lib/sql/sqlCompletion";
import type { SqlLocalSchemaOverlay, SqlLocalSchemaTable } from "@/lib/sql/semantic/localSchema";
import type { CompletionAssistantObjectKind, SqlServerCompletionContext, SqlSnippet } from "@/types/database";
import type { SnippetMenuController } from "@/lib/editor/queryEditorSnippetMenu";
import type { ShallowRef, ComputedRef } from "vue";
import type { Composer } from "vue-i18n";
import type { CompletionRemoteObserver, useConnectionStore } from "@/stores/connectionStore";
import type { useSettingsStore } from "@/stores/settingsStore";
import type { useQueryEditorBatchSelection } from "./useQueryEditorBatchSelection";
import type { useQueryEditorCompletionMetadata } from "./useQueryEditorCompletionMetadata";
import type { QueryEditorProps } from "./queryEditorTypes";

interface QueryEditorCompletionRuntime {
  codeMirrorCompletionStatus: typeof import("@codemirror/autocomplete").completionStatus | null;
  codeMirrorInsertCompletionText: typeof import("@codemirror/autocomplete").insertCompletionText | null;
  codeMirrorSnippetCompletion: typeof import("@codemirror/autocomplete").snippetCompletion;
  codeMirrorStartCompletion: typeof import("@codemirror/autocomplete").startCompletion | null;
  imeCompositionActive: boolean;
  snippetMenu: Pick<SnippetMenuController, "isActive"> | null;
}
interface QueryEditorCompletionOptions {
  props: Readonly<QueryEditorProps>;
  view: ShallowRef<EditorViewType | null>;
  connectionStore: ReturnType<typeof useConnectionStore>;
  settingsStore: ReturnType<typeof useSettingsStore>;
  sqlDriverProfile: ComputedRef<string | undefined>;
  t: Composer["t"];
  metadata: ReturnType<typeof useQueryEditorCompletionMetadata>;
  batchSelection: ReturnType<typeof useQueryEditorBatchSelection>;
  runtime: QueryEditorCompletionRuntime;
  isEditorComposing: (view: EditorViewType) => boolean;
  debounceDelayMs?: number;
  triggerDeferDelayMs: number;
  maxCompletionTables: number;
  onDemandTableLimit: number;
  semanticCompletionEnabled: boolean;
}

/**
 * Applies one snippet acceptance to the main selection and every additional
 * cursor that carries the same typed prefix, as a single transaction.
 *
 * CodeMirror's snippet apply dispatches its own transaction and keeps exactly
 * one active snippet session. Calling it repeatedly (the previous approach)
 * split one acceptance into several undo steps and left the session on the
 * first document target. Here each apply runs against a captured transaction,
 * the change sets are composed into one edit, and only the main target's
 * selection/effects (its snippet session) are dispatched. Tab field navigation
 * therefore stays on the line the user typed in, while Undo/Redo treats all
 * expanded lines as one edit.
 */
function applySnippetWithAdditionalCursors(view: EditorViewType, originalApply: (view: EditorViewType, completion: unknown, from: number, to: number) => void, completionItem: unknown, from: number, to: number, replaceTo: number): void {
  const extraTargets = additionalSnippetApplyTargets(view.state, from, to);
  if (extraTargets.length === 0) {
    originalApply(view, completionItem, from, replaceTo);
    return;
  }

  let combinedChanges: ChangeSet | undefined;
  let workingState = view.state;
  let appendConfig: StateEffect<unknown> | undefined;
  const applyCaptured = (targetFrom: number, targetTo: number): Transaction => {
    let captured: Transaction | undefined;
    const captureView = {
      state: workingState,
      dispatch(transaction: Transaction) {
        captured = transaction;
      },
    } as unknown as EditorViewType;
    originalApply(captureView, completionItem, targetFrom, targetTo);
    if (!captured) throw new Error("snippet apply did not produce a transaction");
    const transaction = captured;
    // The first apply sees the real editor state, so its appendConfig effect is
    // exactly the snippet field/keymap installation the final dispatch needs.
    // Later applies already run against a captured state that has the field.
    if (!appendConfig) {
      appendConfig = transaction.effects.find((effect) => effect.is(StateEffect.appendConfig));
    }
    combinedChanges = combinedChanges ? combinedChanges.compose(transaction.changes) : transaction.changes;
    workingState = transaction.state;
    return transaction;
  };

  for (const target of [...extraTargets].sort((left, right) => left.from - right.from)) {
    const targetFrom = combinedChanges ? combinedChanges.mapPos(target.from, 1) : target.from;
    const targetTo = combinedChanges ? combinedChanges.mapPos(target.to, 1) : target.to;
    applyCaptured(targetFrom, targetTo);
  }
  if (combinedChanges) {
    // Snippet apply reads the current main selection and extends a completion
    // range that starts exactly at it. After expanding an earlier target the
    // captured state's main selection is that target's placeholder, so the
    // main range could swallow the text just inserted next to it. Restore the
    // original main selection (mapped through the expansions) before applying
    // the main target.
    const originalMain = view.state.selection.main;
    const mappedMain = EditorSelection.single(combinedChanges.mapPos(originalMain.from, 1), combinedChanges.mapPos(originalMain.to, 1));
    workingState = workingState.update({ selection: mappedMain }).state;
  }
  const mainFrom = combinedChanges ? combinedChanges.mapPos(from, 1) : from;
  const mainTo = combinedChanges ? combinedChanges.mapPos(replaceTo, 1) : replaceTo;
  const main = applyCaptured(mainFrom, mainTo);
  const picked = main.annotation(pickedCompletion);
  const addToHistory = main.annotation(Transaction.addToHistory);

  view.dispatch(
    view.state.update({
      changes: combinedChanges!,
      selection: main.selection,
      effects: [...(appendConfig ? [appendConfig] : []), ...main.effects],
      annotations: picked ? pickedCompletion.of(picked) : undefined,
      userEvent: "input.complete",
      ...(addToHistory === false ? { addToHistory: false } : {}),
      scrollIntoView: main.scrollIntoView,
    }),
  );
}

export function useQueryEditorCompletion(options: QueryEditorCompletionOptions) {
  const { props, view, connectionStore, settingsStore, sqlDriverProfile, t, runtime, isEditorComposing } = options;
  const completionMetadata = options.metadata;
  const {
    supportsDatabaseSchemaQualifierCompletion,
    sqlCompletionDialectOptions,
    getEditorSqlCompletionContext,
    getEditorSqlCompletionAnalysis,
    cancelEditorSqlCompletionAnalysis,
    supportsDatabaseQualifierCompletion,
    completionObjectsForScope,
    completionCacheKey,
    getCachedColumnsForTable,
    completionQualifiedTableTarget,
    completionTablesMatch,
    lookupCachedPrefixColumns,
    completionMetadataTarget,
    completionColumnRequestContext,
    isVirtualCompletionTableReference,
    completionForeignKeyTarget,
    usesLocalOnlyCompletionMetadata,
    usesOnDemandOnlyCompletionColumns,
    mergeCompletionTables,
    ensureForeignKeysForTables,
    mergeCompletionObjects,
    completionObjectsDiffer,
    completionObjectScopeKey,
    refreshCompletionColumnsForEditor,
    listCompletionColumnsForEditor,
    listCompletionTablesWithLatencyBudget,
    allowsOnDemandQualifiedTableCompletion,
    completionPrefixCacheKey,
    cachePrefixColumns,
  } = completionMetadata;
  const { clearBatchColumnSelectionSession, prepareBatchColumnSelectionSession, batchColumnSelectionAllSelected, isBatchColumnSelectionAction, toggleAllBatchColumnSelection, applyBatchColumnSelection, batchColumnSelectionMarkerForItem, cacheBatchColumnSelectionOption } = options.batchSelection;
  const COMPLETION_TRIGGER_DEFER_DELAY_MS = options.triggerDeferDelayMs;
  const MAX_COMPLETION_TABLES = options.maxCompletionTables;
  const PRESTO_ON_DEMAND_TABLE_COMPLETION_LIMIT = options.onDemandTableLimit;
  let analyzedCtes: { sql: string; definitions: ReturnType<typeof extractCteDefinitions> } | null = null;

  const snippetDatabaseType = computed(() => {
    const connection = props.connectionId ? connectionStore.getConfig(props.connectionId) : undefined;
    return sqlSnippetDatabaseTypeForConnection(connection) ?? props.databaseType;
  });

  const SQL_FUNCTION_NAMES = [
    "COUNT",
    "SUM",
    "AVG",
    "MIN",
    "MAX",
    "GROUP_CONCAT",
    "STRING_AGG",
    "CONCAT",
    "CONCAT_WS",
    "SUBSTRING",
    "REPLACE",
    "TRIM",
    "UPPER",
    "LOWER",
    "LENGTH",
    "REGEXP_REPLACE",
    "DATE_FORMAT",
    "DATEDIFF",
    "DATE_ADD",
    "DATE_SUB",
    "EXTRACT",
    "NOW",
    "CURRENT_DATE",
    "CURRENT_TIME",
    "CURRENT_TIMESTAMP",
    "CURDATE",
    "CURTIME",
    "LOCALTIME",
    "LOCALTIMESTAMP",
    "UTC_DATE",
    "UTC_TIME",
    "UTC_TIMESTAMP",
    "SYSDATE",
    "DATE",
    "TIME",
    "TIMESTAMPDIFF",
    "YEAR",
    "MONTH",
    "DAY",
    "HOUR",
    "MINUTE",
    "SECOND",
    "DAYOFWEEK",
    "DAYOFYEAR",
    "LAST_DAY",
    "STR_TO_DATE",
    "IF",
    "LEFT",
    "RIGHT",
    "SUBSTRING_INDEX",
    "CHAR_LENGTH",
    "INSTR",
    "LOCATE",
    "LPAD",
    "RPAD",
    "FIND_IN_SET",
    "RAND",
    "MD5",
    "SHA1",
    "SHA2",
    "ROUND",
    "FLOOR",
    "CEIL",
    "ABS",
    "MOD",
    "COALESCE",
    "IFNULL",
    "NULLIF",
    "CAST",
    "JSON_EXTRACT",
    "JSON_VALUE",
    "JSON_OBJECT",
    "JSON_ARRAY",
  ] as const;

  const completionTranslations = computed(() => ({
    nullValue: t("editor.completion.nullValue"),
    isNull: t("editor.completion.isNull"),
    isNotNull: t("editor.completion.isNotNull"),
    stringLiteral: t("editor.completion.stringLiteral"),
    numericLiteral: t("editor.completion.numericLiteral"),
    booleanValue: t("editor.completion.booleanValue"),
    starExpansionColumns: t("editor.completion.starExpansionColumns"),
    tableAlias: t("editor.completion.tableAlias"),
    functionDescriptions: Object.fromEntries(SQL_FUNCTION_NAMES.map((name) => [name, t(`editor.completion.functionDescriptions.${name}`)])) as Record<string, string>,
  }));

  let deferredCompletionTriggerTimer: ReturnType<typeof setTimeout> | null = null;

  let completionEpoch = 0;
  const metadataLoading = ref(false);
  const optionIdentities = new WeakMap<Completion, string>();
  type MetadataSession = {
    epoch: number;
    view: EditorViewType;
    context: CompletionContext;
    build?: () => CompletionResult | null;
    refreshPending: boolean;
    requests: Set<Promise<unknown>>;
    tableTimer?: ReturnType<typeof setTimeout>;
    loadingTimer?: ReturnType<typeof setTimeout>;
  };
  let metadataSession: MetadataSession | undefined;
  let publishedResult: CompletionResult | undefined;

  function clearMetadataSession() {
    clearTimeout(metadataSession?.tableTimer);
    clearTimeout(metadataSession?.loadingTimer);
    metadataSession = undefined;
    metadataLoading.value = false;
  }

  function isCurrentMetadataSession(session: MetadataSession): boolean {
    return metadataSession === session && session.epoch === completionEpoch && view.value === session.view && !session.context.aborted && session.view.state.doc === session.context.state.doc && session.view.state.selection.main.head === session.context.pos;
  }

  function trackRemoteMetadata(session: MetadataSession | undefined, request: Promise<unknown>) {
    if (!session || !isCurrentMetadataSession(session) || session.requests.has(request)) return;
    session.requests.add(request);
    if (!metadataLoading.value && !session.loadingTimer) {
      session.loadingTimer = setTimeout(() => {
        session.loadingTimer = undefined;
        if (isCurrentMetadataSession(session) && session.requests.size > 0) metadataLoading.value = true;
      }, 200);
    }
    const settled = () => {
      session.requests.delete(request);
      if (metadataSession !== session || session.requests.size > 0) return;
      clearTimeout(session.loadingTimer);
      session.loadingTimer = undefined;
      metadataLoading.value = false;
    };
    void request.then(settled, settled);
  }

  function withMetadataRefresh(result: CompletionResult | null): CompletionResult | null {
    if (!result || result.filter === false) {
      return result ? { ...result, update: () => (publishedResult ? withMetadataRefresh(publishedResult) : null) } : result;
    }
    const { validFor } = result;
    const pattern = validFor instanceof RegExp ? new RegExp(`^(?:${validFor.source})$`, validFor.flags) : validFor;
    return {
      ...result,
      validFor: pattern
        ? (text, from, to, state) => {
            if (publishedResult) return false;
            if (typeof pattern === "function") return pattern(text, from, to, state);
            pattern.lastIndex = 0;
            return pattern.test(text);
          }
        : undefined,
      update: () => (publishedResult ? withMetadataRefresh(publishedResult) : null),
    };
  }

  function flushMetadataRefresh(session: MetadataSession) {
    if (!isCurrentMetadataSession(session) || !session.refreshPending || runtime.codeMirrorCompletionStatus?.(session.view.state) !== "active") return;
    session.refreshPending = false;
    const result = session.build?.();
    if (!result) return;
    const editor = session.view;
    const previousSelection = selectedCompletion(editor.state);
    const selectedKey = previousSelection && optionIdentities.get(previousSelection);
    publishedResult = result;
    try {
      // CodeMirror's update hook replaces the open result without a new source request.
      editor.dispatch({ userEvent: "input.type.dbxCompletionRefresh" });
    } finally {
      publishedResult = undefined;
    }
    if (!selectedKey || !isCurrentMetadataSession(session)) return;
    const matches = currentCompletions(editor.state).flatMap((option, index) => (optionIdentities.get(option) === selectedKey ? [index] : []));
    if (matches.length === 1) editor.dispatch({ effects: setSelectedCompletion(matches[0]!) });
  }

  function syncMetadataCompletion(status: "active" | "pending" | null) {
    const session = metadataSession;
    if (!session) return;
    if (!status || !isCurrentMetadataSession(session)) {
      if (session.epoch === completionEpoch) completionEpoch++;
      clearMetadataSession();
    } else if (status === "active" && session.refreshPending) queueMicrotask(() => flushMetadataRefresh(session));
  }

  let tableCompletionRefreshActive = false;

  let latestTableCompletionRefresh: (() => Promise<void>) | null = null;

  function queueTableCompletionRefresh(task: () => Promise<void>): void {
    latestTableCompletionRefresh = task;
    if (tableCompletionRefreshActive) return;
    tableCompletionRefreshActive = true;
    void (async () => {
      while (latestTableCompletionRefresh) {
        const next = latestTableCompletionRefresh;
        latestTableCompletionRefresh = null;
        await next();
      }
    })().finally(() => {
      tableCompletionRefreshActive = false;
    });
  }

  let typedCompletionActivationUntil = 0;

  let suppressNextSqlCompletionAutoStartUntil = 0;

  let activeCompletionOrigin: SqlCompletionTriggerOrigin | null = null;
  let whitespaceOnlyInputDoc: Text | null = null;
  let confirmedKeywordDoc: Text | null = null;

  function markTypedCompletionActivation() {
    typedCompletionActivationUntil = Date.now() + 500;
  }

  function isTypedCompletionActivation(explicit: boolean) {
    return explicit && typedCompletionActivationUntil >= Date.now();
  }

  function markCompletionAccepted(item: QueryCompletionItem | BatchColumnSelectionActionItem) {
    clearBatchColumnSelectionSession();
    const shouldContinueCompletion = shouldChainSqlCompletionAfterAccept(item) || (props.databaseType === "sqlserver" && item.type === "keyword" && item.label.toUpperCase() === "USE");
    suppressNextSqlCompletionAutoStartUntil = shouldContinueCompletion ? 0 : Date.now() + 750;
    completionEpoch++;
  }

  function consumeSqlCompletionAutoStartSuppression() {
    if (suppressNextSqlCompletionAutoStartUntil < Date.now()) {
      suppressNextSqlCompletionAutoStartUntil = 0;
      return false;
    }
    suppressNextSqlCompletionAutoStartUntil = 0;
    return true;
  }

  function buildCompletionResult(sourceItems: Array<QueryCompletionItem | BatchColumnSelectionActionItem>, from: number, validFor?: RegExp, prefix?: string, queryText?: string, routineScope?: CompletionMetadataScope) {
    const items = filterExcludedCompletions(sourceItems, excludedCompletionLabelSet(settingsStore.editorSettings.excludedCompletionItems));
    if (items.length === 0) return null;
    const matcherBypass = !!prefix && shouldBypassCompletionFilter(prefix, items);
    // CodeMirror matches each label against `queryText` (the document span from
    // `from` to the cursor). Inside a quoted identifier that span keeps the
    // opening quote, so no label ever matches and the menu comes up empty
    // (#12008). The provider already filtered by the unquoted prefix, so take
    // over matching for exactly that case, like the Han/pinyin bypass does.
    const quotedBypassPrefix = prefix && queryText ? quotedCompletionFilterPrefix(queryText, prefix) : undefined;
    const bypassFilter = matcherBypass || !!quotedBypassPrefix;
    const resultItems = matcherBypass && prefix ? completionItemsForBypassedFilter(prefix, items) : items;
    const compact = settingsStore.editorSettings.compactSqlCompletionSources !== false;
    const candidates = compact ? resultItems.filter((item) => !isBatchColumnSelectionAction(item)) : [];
    const columnCandidates = candidates.filter((item) => !("singleSourceColumnExpansion" in item && item.singleSourceColumnExpansion));
    const sourceCandidates = columnCandidates.every((item) => item.type === "column") ? columnCandidates : candidates;
    const first = sourceCandidates[0];
    const source = first && "popupSource" in first ? first.popupSource : undefined;
    // A shared section keeps the existing ranking, including the expansion and batch actions.
    const section = first && source && sourceCandidates.every((item) => item.type === first.type && "popupSource" in item && item.popupSource?.key === source.key && item.popupSource.name === source.name) ? source.schema || source.name : undefined;
    const databaseScopes = new Set(candidates.flatMap((item) => ("popupSource" in item && item.popupSource?.databaseScope ? [item.popupSource.databaseScope] : [])));
    return {
      from,
      // Keep CodeMirror's live filtering enabled so an already-open menu follows the typed prefix.
      options: resultItems.map((item) => {
        const option = completionOptionForItem(item, section, compact, databaseScopes.size > 1, routineScope);
        const insertion = "apply" in item && typeof item.apply === "string" ? item.apply : undefined;
        optionIdentities.set(option, JSON.stringify([item.type, item.label, insertion, "dedupeKey" in item ? item.dedupeKey : undefined, "sessionKey" in item ? item.sessionKey : undefined]));
        return option;
      }),
      validFor: bypassFilter ? undefined : validFor,
      // When bypassing CodeMirror's matcher, supply our own highlight ranges so
      // the matched characters (Han substring or pinyin initials) stay marked.
      // Ranges must target the rendered text, which is displayLabel when set.
      ...(bypassFilter && prefix
        ? { filter: false as const, getMatch: (option: { label: string; displayLabel?: string }) => completionMatchRanges(option.displayLabel ?? option.label, prefix, typeof settingsStore !== "undefined" ? settingsStore?.editorSettings?.completionMatchMode : undefined) }
        : {}),
    };
  }

  function buildSqlCompletionResult(items: SqlCompletionItem[], completionContext: SqlCompletionContext, fullDoc: string, position: number, scope?: CompletionMetadataScope) {
    const replacement = prepareSqlCompletionReplacement(fullDoc, position, completionContext, items);
    const session = prepareBatchColumnSelectionSession(replacement.items, fullDoc, replacement.from, position);
    const actions: BatchColumnSelectionActionItem[] = session
      ? [
          {
            label: batchColumnSelectionAllSelected(session) ? t("editor.completion.deselectAllColumns") : t("editor.completion.selectAllColumns"),
            filterText: completionContext.prefix,
            type: "text",
            detail: t("editor.completion.selectAllColumnsDetail"),
            // Keep ordinary single-field completion as the default Enter target.
            boost: -1000,
            batchColumnSelectionAction: true,
            batchColumnSelectionToggleAll: true,
            sessionKey: session.key,
          },
          {
            label: t("editor.completion.insertSelectedColumns", { count: session.selectedKeys.size }),
            filterText: completionContext.prefix,
            type: "text",
            detail: t("editor.completion.insertSelectedColumnsDetail"),
            // Keep ordinary single-field completion as the default Enter target.
            boost: -1000,
            batchColumnSelectionAction: true,
            sessionKey: session.key,
          },
        ]
      : [];
    const routineScope = scope && props.databaseType === "sqlserver" && completionContext.contextKind === "exec" ? routineCompletionTargetForContext(completionContext, scope) : undefined;
    return buildCompletionResult(actions.length > 0 ? [...replacement.items, ...actions] : replacement.items, replacement.from, getSqlCompletionResultValidFor(fullDoc, position), completionContext.prefix, fullDoc.slice(replacement.from, position), routineScope);
  }

  // The "Show snippets in autocomplete" toggle removes snippets from typing
  // suggestions — an empty list, never undefined, or the engine would fall
  // back to its built-in snippets. The explicit snippet menu reads the list
  // directly and ignores the toggle.
  function activeEditorSnippets(): SqlSnippet[] | undefined {
    return settingsStore.editorSettings.snippetSuggestions === false ? [] : settingsStore.editorSettings.snippets;
  }

  function buildSnippetMenuCompletionResult(state: import("@codemirror/state").EditorState, position: number) {
    // Filter from the word head so the menu follows typing. No `validFor`:
    // re-running the (cheap, synchronous) source per keystroke keeps the
    // exact-trigger boost in sync with the typed word instead of freezing it
    // at menu-open time, while CodeMirror still narrows the live list.
    const word = state.wordAt(position);
    const from = word ? word.from : position;
    const typedPrefix = word ? state.sliceDoc(from, position) : "";
    const items = buildSnippetMenuItems(settingsStore.editorSettings.snippets, settingsStore.editorSettings.sqlFormatter.keywordCase, snippetDatabaseType.value, typedPrefix);
    if (items.length === 0) return null;
    return buildCompletionResult(items, from);
  }

  function itemHasHanText(item: QueryCompletionItem | BatchColumnSelectionActionItem): boolean {
    if (/\p{Script=Han}/u.test(item.label)) return true;
    if ("comment" in item && typeof item.comment === "string" && /\p{Script=Han}/u.test(item.comment)) return true;
    if (typeof item.detail === "string" && /\p{Script=Han}/u.test(item.detail)) return true;
    return false;
  }

  // CodeMirror's built-in matcher only matches single-character queries against
  // the label start, and cannot match pinyin initials against Han labels. Our
  // provider already filters and ranks items itself (substring + pinyin), so
  // skip the second-stage filter exactly in the cases it would break.
  function shouldBypassCompletionFilter(prefix: string, items: Array<QueryCompletionItem | BatchColumnSelectionActionItem>): boolean {
    if (!prefix) return false;
    if (typeof settingsStore !== "undefined" && settingsStore?.editorSettings?.completionMatchMode === "contains") return true;
    if (/\p{Script=Han}/u.test(prefix)) return true;
    if (/^[a-z0-9]+$/i.test(prefix) && items.some(itemHasHanText)) return true;
    const matchMode = typeof settingsStore !== "undefined" ? settingsStore?.editorSettings?.completionMatchMode : undefined;
    const normalizedPrefix = prefix.toLowerCase();
    return items.some((item) => {
      const renderedLabel = "displayLabel" in item && typeof item.displayLabel === "string" ? item.displayLabel : item.label;
      if (renderedLabel.toLowerCase().startsWith(normalizedPrefix)) return false;
      const filterText = "filterText" in item && typeof item.filterText === "string" ? item.filterText : undefined;
      if (filterText?.toLowerCase().startsWith(normalizedPrefix)) return false;
      if ("comment" in item && typeof item.comment === "string" && matchesIdentifierSearch(item.comment, prefix, matchMode)) return true;
      if (typeof item.detail === "string" && matchesIdentifierSearch(item.detail, prefix, matchMode)) return true;
      return false;
    });
  }

  function completionItemsForBypassedFilter(prefix: string, items: Array<QueryCompletionItem | BatchColumnSelectionActionItem>): Array<QueryCompletionItem | BatchColumnSelectionActionItem> {
    const matchMode = typeof settingsStore !== "undefined" ? settingsStore?.editorSettings?.completionMatchMode : undefined;
    if (matchMode === "contains") {
      return items.filter((item) => {
        if (isBatchColumnSelectionAction(item)) return true;
        const renderedLabel = "displayLabel" in item && typeof item.displayLabel === "string" ? item.displayLabel : item.label;
        if (completionMatchRanges(renderedLabel, prefix, "contains").length > 0) return true;
        if (renderedLabel !== item.label && completionMatchRanges(item.label, prefix, "contains").length > 0) return true;
        const filterText = "filterText" in item && typeof item.filterText === "string" ? item.filterText : undefined;
        if (filterText && completionMatchRanges(filterText, prefix, "contains").length > 0) return true;
        if ("comment" in item && typeof item.comment === "string" && matchesIdentifierSearch(item.comment, prefix, "contains")) return true;
        if (typeof item.detail === "string" && matchesIdentifierSearch(item.detail, prefix, "contains")) return true;
        return false;
      });
    }
    if ([...prefix].length !== 1 || !/^[a-z0-9]$/i.test(prefix)) return items;
    const normalized = prefix.toLowerCase();
    return items.filter((item) => {
      // The confirmation row must remain available while typing a Han/pinyin
      // prefix, otherwise checked columns cannot be applied from that menu.
      if (isBatchColumnSelectionAction(item)) return true;
      const renderedLabel = "displayLabel" in item && typeof item.displayLabel === "string" ? item.displayLabel : item.label;
      if (renderedLabel.toLowerCase().startsWith(normalized)) return true;
      const filterText = "filterText" in item && typeof item.filterText === "string" ? item.filterText : undefined;
      if (filterText?.toLowerCase().startsWith(normalized)) return true;
      if (itemHasHanText(item)) return true;
      if ("comment" in item && typeof item.comment === "string" && matchesIdentifierSearch(item.comment, prefix, matchMode)) return true;
      if (typeof item.detail === "string" && matchesIdentifierSearch(item.detail, prefix, matchMode)) return true;
      return false;
    });
  }

  function localCompletionDatabaseNames(completionContext: ReturnType<typeof getSqlCompletionContext>): string[] {
    if (!supportsDatabaseNameCompletion(props.databaseType) || !completionContext.suggestTables || completionContext.insertTable || !props.connectionId) return [];
    return connectionStore.lookupLocalCompletionDatabases(props.connectionId, completionContext.qualifier || completionContext.prefix, MAX_COMPLETION_TABLES);
  }

  function mayCompleteDatabaseSchemaQualifier(completionContext: ReturnType<typeof getSqlCompletionContext>): boolean {
    if (!supportsDatabaseNameCompletion(props.databaseType) || !supportsDatabaseSchemaQualifierCompletion() || !completionContext.suggestTables || completionContext.insertTable) return false;
    return (completionContext.qualifierParts?.filter(Boolean).length ?? completionContext.qualifier?.split(".").filter(Boolean).length ?? 0) === 1;
  }

  function localCompletionSchemasForDatabaseDisambiguation(completionContext: ReturnType<typeof getSqlCompletionContext>, databaseNames: string[], scope?: CompletionMetadataScope): string[] {
    const currentDatabase = scope?.database ?? props.database;
    const currentSchema = scope?.schema ?? props.schema;
    if (!props.connectionId || currentDatabase == null || !mayCompleteDatabaseSchemaQualifier(completionContext)) return [];
    const database = resolveSqlCompletionSchemaLookupDatabase({
      supportsDatabaseSchemaQualifier: true,
      completionContext,
      knownDatabases: databaseNames,
    });
    if (!database) return [];
    return mergeSqlCompletionQualifierNames(currentSchema ? [currentSchema] : [], connectionStore.lookupLocalCompletionSchemas(props.connectionId, currentDatabase, completionContext.qualifier, MAX_COMPLETION_TABLES));
  }

  function shouldInsertSqlCompletionSpace(item: QueryCompletionItem, nextCharacter: string): boolean {
    if (props.databaseType === "neo4j" && nextCharacter === ">" && item.label.toUpperCase() === "RELATIONSHIP") return false;
    if (isGraphQueryDatabase(props.databaseType)) return item.type === "keyword";
    return (
      props.databaseType !== "mongodb" &&
      props.databaseType !== "redis" &&
      props.databaseType !== "elasticsearch" &&
      props.databaseType !== "easysearch" &&
      props.databaseType !== "meilisearch" &&
      props.databaseType !== "solr" &&
      props.databaseType !== "couchdb" &&
      props.databaseType !== "victoriametrics" &&
      props.databaseType !== "salesforce"
    );
  }

  // Snippet expansion normally follows from the item type; a provider can also
  // opt a differently-typed item in so its `${}` fields still expand on accept.
  function shouldApplyCompletionAsSnippet(item: QueryCompletionItem): boolean {
    if ("applyAsSnippet" in item && item.applyAsSnippet === true) return true;
    return item.type === "snippet" || item.type === "function";
  }

  function completionOptionForItem(item: QueryCompletionItem | BatchColumnSelectionActionItem, section?: string, compact = false, showDatabaseScope = false, routineScope?: CompletionMetadataScope) {
    const popup = compact && "popupSource" in item ? item.popupSource : undefined;
    const dbxSourcePrefix = popup && !section && item.type === "table" ? `${showDatabaseScope ? popup.name : popup.schema || popup.name}.` : undefined;
    const detail = popup && (section || dbxSourcePrefix) ? popup.detail || undefined : item.detail;
    const presentation = { detail, ...(section ? { section } : {}), ...(dbxSourcePrefix ? { dbxSourcePrefix } : {}) };
    const filterText = "filterText" in item && typeof item.filterText === "string" ? item.filterText : undefined;
    const labelPresentation = completionLabelPresentation(item.label, filterText);
    const sortText = "sortText" in item && typeof item.sortText === "string" ? item.sortText : labelPresentation.sortText;
    if (isBatchColumnSelectionAction(item)) {
      return {
        ...labelPresentation,
        ...(sortText ? { sortText } : {}),
        dbxBatchColumnSelectionAction: { sessionKey: item.sessionKey, ...(item.batchColumnSelectionToggleAll ? { toggleAll: true as const } : {}) },
        type: item.type,
        ...presentation,
        boost: item.boost,
        apply(view: EditorViewType, _completionItem: unknown, from: number, to: number) {
          if (item.batchColumnSelectionToggleAll) {
            // Toggling the selection never edits the document; the checkout rows
            // (and the insert action) are refreshed in place instead.
            toggleAllBatchColumnSelection(view, item.sessionKey);
            return;
          }
          applyBatchColumnSelection(view, item, from, to);
        },
      };
    }
    const record = () => {
      recordCompletionSelection(item.label, item.type);
    };
    const batchColumnSelection = batchColumnSelectionMarkerForItem(item);
    const apply = item.apply;
    if (shouldApplyCompletionAsSnippet(item) && apply) {
      const completion = runtime.codeMirrorSnippetCompletion(apply, {
        ...labelPresentation,
        ...(sortText ? { sortText } : {}),
        type: item.type,
        ...presentation,
        info: item.info,
        boost: item.boost,
      });
      const originalApply = completion.apply;
      return cacheBatchColumnSelectionOption(batchColumnSelection, {
        ...completion,
        ...(batchColumnSelection ? { dbxBatchColumnSelection: batchColumnSelection } : {}),
        apply(view: EditorViewType, completionItem: unknown, from: number, to: number) {
          record();
          markCompletionAccepted(item);
          const nextCharacter = view.state.sliceDoc(to, to + 1);
          const replaceTo = completionReplacementTo({
            from,
            to,
            nextCharacter,
            replaceClosingQuote: "replaceClosingQuote" in item ? item.replaceClosingQuote : undefined,
            replaceSelectWildcard: "replaceSelectWildcard" in item ? item.replaceSelectWildcard : undefined,
          });
          const procedure = "sqlServerExecProcedure" in item ? item.sqlServerExecProcedure : undefined;
          const connectionId = props.connectionId;
          const schema = procedure?.schema ?? routineScope?.schema;
          if (procedure && connectionId && routineScope && schema && settingsStore.editorSettings.functionCompletionIncludeParams && canInsertSqlServerExecParameters(view, from, replaceTo)) {
            void applySqlServerExecCompletion(view, completionItem, from, to, replaceTo, apply, {
              connectionId,
              database: routineScope.database,
              schema,
              routineName: procedure.name,
            });
            return;
          }
          if (typeof originalApply === "function") {
            applySnippetWithAdditionalCursors(view, originalApply as never, completionItem, from, to, replaceTo);
          } else {
            const insert = String(originalApply ?? item.label);
            view.dispatch({
              changes: { from, to: replaceTo, insert },
              selection: { anchor: from + insert.length },
            });
          }
          if (props.databaseType === "mongodb") {
            const position = view.state.selection.main.head;
            if (getMongoCompletionContext(sqlDocumentText(view.state.doc), position).mode === "collectionRef") {
              scheduleSqlCompletionStart(view, 50);
            }
          }
        },
      });
    }
    return cacheBatchColumnSelectionOption(batchColumnSelection, {
      ...labelPresentation,
      ...(sortText ? { sortText } : {}),
      ...(batchColumnSelection ? { dbxBatchColumnSelection: batchColumnSelection } : {}),
      type: item.type,
      ...presentation,
      info: item.info,
      boost: item.boost,
      apply(view: EditorViewType, _completionItem: unknown, from: number, to: number) {
        record();
        markCompletionAccepted(item);
        const nextCharacterAtCursor = view.state.sliceDoc(to, to + 1);
        const replaceTo = completionReplacementTo({
          from,
          to,
          nextCharacter: nextCharacterAtCursor,
          replaceClosingQuote: "replaceClosingQuote" in item ? item.replaceClosingQuote : undefined,
          replaceSelectWildcard: "replaceSelectWildcard" in item ? item.replaceSelectWildcard : undefined,
        });
        const nextCharacter = view.state.sliceDoc(replaceTo, replaceTo + 1);
        let insert = appendSqlCompletionSpace(item.apply ?? item.label, {
          enabled: ("appendSpace" in item && item.appendSpace === true) || (shouldInsertSqlCompletionSpace(item, nextCharacter) && settingsStore.editorSettings.insertSpaceAfterCompletion),
          itemType: item.type,
          nextCharacter,
        });
        if (props.databaseType === "mongodb") {
          // A key completion writes its own `: `; re-picking a key in front of an existing one must not double it.
          insert = foldMongoKeySeparator(insert, view.state.sliceDoc(replaceTo, view.state.doc.lineAt(replaceTo).to));
        }
        if (runtime.codeMirrorInsertCompletionText) {
          view.dispatch(runtime.codeMirrorInsertCompletionText(view.state, insert, from, replaceTo));
        } else {
          view.dispatch({
            changes: { from, to: replaceTo, insert },
            selection: { anchor: from + insert.length },
          });
        }
        // Picking a table can insert both an alias and a trailing space. The
        // normal acceptance guard suppresses that edit's typing notification.
        if (item.type === "table" && insert.endsWith(" ") && settingsStore.editorSettings.completionTriggerMode === "positional") {
          const slot = sqlWhitespaceCompletionContext(sqlDocumentText(view.state.doc), view.state.selection.main.head, sqlCompletionDialectOptions());
          if (slot === "join-condition" || slot === "update-target") scheduleDeferredCompletionTrigger(view, " ");
        }
      },
    });
  }

  function canInsertSqlServerExecParameters(editor: EditorViewType, from: number, to: number): boolean {
    const sql = sqlDocumentText(editor.state.doc);
    const statement = currentExecutableStatementRange(sql, from, "sqlserver");
    if (!statement || to >= statement.to) return true;
    // SQL Server execution ranges can include the rest of a block or procedure
    // body. Inspect the next token before deciding whether EXEC has arguments.
    const tokens = tokenizeSqlSemantic(sql.slice(to, statement.to), "sqlserver").filter((token) => token.kind !== "comment");
    const next = tokens[0];
    if (!next || next.text === ";") return true;
    if (next.kind !== "word") return false;
    if (next.normalized === "with") return tokens[1]?.normalized === "recompile" || tokens[1]?.normalized === "result";
    return /^(?:alter|begin|break|close|commit|continue|create|deallocate|declare|delete|drop|else|end|exec|execute|fetch|goto|if|insert|merge|open|print|raiserror|return|rollback|select|set|throw|truncate|update|use|waitfor|while)$/.test(next.normalized);
  }

  async function applySqlServerExecCompletion(editor: EditorViewType, completion: unknown, from: number, to: number, replaceTo: number, applyName: string, target: { connectionId: string; database: string; schema: string; routineName: string }): Promise<void> {
    const { doc, selection } = editor.state;
    const { database, schema } = props;
    let template = applyName;
    try {
      const parameters = await loadRoutineParameters({ ...target, databaseType: "sqlserver" });
      // Preserve the names and ordering from sys.parameters. A partial list or
      // a row without a valid parameter name cannot form a callable template.
      if (parameters.length > 0 && parameters.length < 200 && parameters.every((parameter) => /^@[\p{ID_Start}_#][\p{ID_Continue}#$@]*$/u.test(parameter.name))) {
        const args = parameters
          .sort((left, right) => left.ordinal - right.ordinal)
          .map((parameter, index) => {
            const output = parameter.mode === "OUT" || parameter.mode === "INOUT" ? " OUTPUT" : "";
            const type = parameter.dataType.replaceAll("/*", "/ *").replaceAll("*/", "* /").replace(/[{}]/g, "\\$&").replaceAll(/\s+/g, " ").trim();
            return `${parameter.name} = \${${index + 1}}${output}${type ? ` /* ${type} */` : ""}`;
          });
        template += ` ${args.join(", ")}`;
      }
    } catch (error) {
      console.warn("[DBX][query-editor:sqlserver-exec-parameters-failed]", error);
    }
    if (view.value !== editor || editor.state.doc !== doc || !editor.state.selection.eq(selection) || props.connectionId !== target.connectionId || props.database !== database || props.schema !== schema) return;
    const snippet = runtime.codeMirrorSnippetCompletion(template, { label: target.routineName });
    if (typeof snippet.apply === "function") applySnippetWithAdditionalCursors(editor, snippet.apply as never, completion, from, to, replaceTo);
  }

  async function provideElasticsearchCompletions(currentState: import("@codemirror/state").EditorState, position: number, explicit: boolean) {
    if (!props.connectionId) return null;
    const epoch = ++completionEpoch;
    const fullDoc = sqlDocumentText(currentState.doc);
    if (!explicit && !shouldAutoOpenElasticsearchCompletion(fullDoc, position)) return null;

    const completionContext = getElasticsearchCompletionContext(fullDoc, position);
    let indices: string[] = [];
    let fields: ElasticsearchCompletionField[] = [];
    if (props.database != null && completionContext.mode === "path") {
      try {
        indices = await connectionStore.listElasticsearchCompletionIndices(props.connectionId, props.database);
      } catch {
        indices = [];
      }
    }
    if (elasticsearchCompletionNeedsFields(completionContext) && completionContext.index) {
      try {
        fields = await connectionStore.listElasticsearchCompletionFields(props.connectionId, completionContext.index);
      } catch {
        fields = [];
      }
    }
    if (epoch !== completionEpoch) return null;

    const items = buildElasticsearchCompletionItemsFromContext(completionContext, { indices, fields });
    return buildCompletionResult(items, completionContext.from, getElasticsearchCompletionResultValidFor());
  }

  async function provideRedisCompletions(currentState: import("@codemirror/state").EditorState, position: number, explicit: boolean) {
    if (!props.connectionId) return null;
    const epoch = ++completionEpoch;
    const fullDoc = sqlDocumentText(currentState.doc);
    if (!explicit && !shouldAutoOpenRedisCompletion(fullDoc, position)) return null;

    let commands;
    try {
      commands = await connectionStore.listRedisCompletionCommandDocs(props.connectionId, props.database ?? "0");
    } catch {
      // Completion is deliberately instance-driven: do not substitute a bundled
      // command list when the server does not expose command metadata.
      return null;
    }
    if (epoch !== completionEpoch) return null;

    const completionInput = { commands };
    const completionContext = getRedisCompletionContext(fullDoc, position, completionInput);
    // Key-name completion needs a reliable db index; props.database may briefly be "" on
    // the New Query path before the active db resolves, and only key-argument commands warrant it.
    let keys: string[] = [];
    if (completionContext.mode === "argument" && props.database && takesKeyArgument(completionContext.commandName, completionInput, completionContext.argumentIndex, completionContext.argumentValues)) {
      try {
        keys = await connectionStore.listRedisCompletionKeys(props.connectionId, props.database);
      } catch {
        keys = [];
      }
    }
    if (epoch !== completionEpoch) return null;

    const items = buildRedisCompletionItemsFromContext(completionContext, {
      keys,
      commands,
    });
    if (items.length === 0) return null;
    // Use the built-in filter (the default) so typing narrows the list and moves
    // the selection synchronously. `filter: false` + `validFor` are mutually
    // exclusive (the latter is ignored), which would leave the menu frozen while
    // typing — hence we build the result here instead of via buildCompletionResult.
    return {
      from: completionContext.from,
      options: items.map((item) => completionOptionForItem(item)),
      validFor: getRedisCompletionResultValidFor(),
    };
  }

  async function provideMongoCompletions(currentState: import("@codemirror/state").EditorState, position: number, explicit: boolean) {
    if (!props.connectionId) return null;
    const epoch = ++completionEpoch;
    const fullDoc = sqlDocumentText(currentState.doc);
    if (!explicit && !shouldAutoOpenMongoCompletion(fullDoc, position)) return null;

    const completionContext = getMongoCompletionContext(fullDoc, position);
    let databases: string[] = [];
    let collections: string[] = [];
    let fields: Awaited<ReturnType<typeof connectionStore.listMongoCompletionFields>> = [];
    let indexes: Awaited<ReturnType<typeof connectionStore.listMongoCompletionIndexes>> = [];

    // `use` and `getSiblingDB` name a database, which does not depend on the tab having one selected.
    if (mongoCompletionNeedsDatabases(completionContext.mode)) {
      try {
        databases = await connectionStore.listCompletionDatabases(props.connectionId);
      } catch {
        databases = [];
      }
    }

    const activeDatabase = completionContext.database ?? props.database;
    if (activeDatabase && mongoCompletionNeedsCollections(completionContext)) {
      try {
        collections = await connectionStore.listMongoCompletionCollections(props.connectionId, activeDatabase);
      } catch {
        collections = [];
      }
    }

    if (activeDatabase && mongoCompletionNeedsFields(completionContext.mode) && completionContext.collection) {
      try {
        fields = await connectionStore.listMongoCompletionFields(props.connectionId, activeDatabase, completionContext.collection);
      } catch {
        fields = [];
      }
    }

    if (activeDatabase && mongoCompletionNeedsIndexes(completionContext.mode) && completionContext.collection) {
      try {
        indexes = await connectionStore.listMongoCompletionIndexes(props.connectionId, activeDatabase, completionContext.collection);
      } catch {
        indexes = [];
      }
    }

    if (epoch !== completionEpoch) return null;

    const items = buildMongoCompletionItemsFromContext(completionContext, {
      databases,
      collections,
      fields,
      indexes,
    });
    if (items.length === 0) return null;
    return {
      from: completionContext.from,
      options: items.map((item) => completionOptionForItem(item)),
      validFor: getMongoCompletionResultValidFor(completionContext),
    };
  }

  async function provideSoqlCompletions(currentState: import("@codemirror/state").EditorState, position: number, explicit: boolean) {
    if (!props.connectionId) return null;
    const epoch = ++completionEpoch;
    const fullDoc = sqlDocumentText(currentState.doc);
    if (!explicit && !shouldAutoOpenSoqlCompletion(fullDoc, position)) return null;

    const completionContext = getSoqlCompletionContext(fullDoc, position);
    if (completionContext.mode === "none") return null;
    // The Salesforce backend ignores the database parameter for metadata (the whole
    // org is one synthesized database), so completion must not gate on props.database
    // being populated — a restored/toolbar-opened tab can carry an empty database
    // while the connection works fine. Pass it through (possibly "") and let the
    // store/backend resolve it.
    const database = props.database ?? "";

    let objects: SoqlCompletionObject[] = [];
    let fields: SoqlCompletionField[] = [];
    let valueField: SoqlCompletionField | null = null;

    // Field loader backed by the store (which reads the backend describe cache), so
    // relationship traversal costs at most one describe per distinct sObject.
    const loadFields = (objectName: string) => connectionStore.listSoqlCompletionFields(props.connectionId!, database, objectName);

    try {
      if (soqlCompletionNeedsObjects(completionContext.mode)) {
        objects = await connectionStore.listSoqlCompletionObjects(props.connectionId, database);
      }
      if (completionContext.mode === "field") {
        fields = await resolveSoqlFieldCandidates(completionContext, loadFields);
      }
      if (completionContext.mode === "value") {
        valueField = await resolveSoqlValueField(completionContext, loadFields);
      }
    } catch (error) {
      // Metadata load failed (offline, describe error, no cache yet): fall back to
      // keyword/function-only completion. Logged so a persistent empty field list is
      // diagnosable instead of silently looking like "custom fields are excluded".
      console.debug("[soql-completion] metadata load failed", error);
      objects = [];
      fields = [];
      valueField = null;
    }
    if (epoch !== completionEpoch) return null;

    const items = buildSoqlCompletionItems(completionContext, { objects, fields, valueField });
    if (items.length === 0) return null;
    return {
      from: completionContext.from,
      options: items.map((item) => completionOptionForItem(item)),
      validFor: getSoqlCompletionResultValidFor(completionContext),
    };
  }

  async function provideGraphCompletions(context: CompletionContext, databaseType: GraphQueryDatabase) {
    const { connectionId, database } = props;
    if (!connectionId) return null;
    const fullDoc = sqlDocumentText(context.state.doc);
    const completionContext = getGraphCompletionContext(fullDoc, context.pos, databaseType);
    if (completionContext.mode === "none") return null;
    if (!context.explicit) {
      const mode = settingsStore.editorSettings.completionTriggerMode;
      if (mode === "manual" || (mode === "require-prefix" && !completionContext.prefix) || !shouldAutoOpenGraphCompletion(fullDoc, context.pos, databaseType)) return null;
    }
    const epoch = ++completionEpoch;
    const isCurrent = () => !context.aborted && epoch === completionEpoch && props.connectionId === connectionId && props.database === database && props.databaseType === databaseType;
    let tables: SqlCompletionTable[] = [];
    let columns: SqlCompletionColumn[] = [];
    let databases: string[] = [];
    try {
      if (completionContext.mode === "database") databases = await connectionStore.listCompletionDatabases(connectionId);
      else if (database != null && ["label", "relationship", "object"].includes(completionContext.mode) && !(databaseType === "neo4j" && completionContext.mode === "relationship")) {
        tables = await connectionStore.listCompletionTables(connectionId, database, completionContext.prefix, MAX_COMPLETION_TABLES, undefined, false, undefined, undefined, { activateConnection: false });
      } else if (database != null && completionContext.mode === "property") {
        for (const object of completionContext.objects) {
          if (!isCurrent()) return null;
          columns.push(...(await connectionStore.listCompletionColumns(connectionId, database, object)));
        }
      }
    } catch {
      // Native syntax remains available when a connection cannot supply metadata.
    }
    if (!isCurrent()) return null;
    const result = buildCompletionResult(
      buildGraphCompletionItems(
        completionContext,
        databaseType,
        { tables, columns, databases },
        {
          keywordCase: settingsStore.editorSettings.sqlFormatter.keywordCase,
          functionCase: settingsStore.editorSettings.sqlFormatter.functionCase,
          functionCompletionIncludeParams: settingsStore.editorSettings.functionCompletionIncludeParams,
          snippets: activeEditorSnippets(),
        },
      ),
      completionContext.from,
      graphCompletionValidFor(completionContext),
      completionContext.prefix,
    );
    // Candidates already match the typed prefix; the replacement can also cover an old suffix.
    if (result && completionContext.to > context.pos) return { ...result, to: completionContext.to, filter: false as const, validFor: undefined };
    return result ? { ...result, to: completionContext.to } : null;
  }

  function exactSqlSnippet(prefix: string, from: number) {
    const settings = settingsStore.editorSettings;
    if (!props.connectionId || settings.completionTriggerMode === "manual" || Date.now() < compositionCompletionNotBefore) return null;
    // Some non-SQL providers also use the SQL grammar for highlighting.
    if (isGraphQueryDatabase(props.databaseType) || ["mongodb", "meilisearch", "solr", "couchdb", "elasticsearch", "easysearch", "redis", "victoriametrics", "salesforce"].includes(props.databaseType ?? "")) return null;
    const trigger = prefix.toLowerCase();
    const matches = settings.snippets.filter((snippet) => snippet.enabled !== false && snippet.prefix.toLowerCase() === trigger);
    if (matches.length !== 1) return null;
    const items = buildSnippetItems(prefix, matches, settings.sqlFormatter.keywordCase, snippetDatabaseType.value, settings.completionMatchMode, settings.snippetCompletionSingleLine);
    return buildCompletionResult(items, from)?.options[0] ?? null;
  }

  async function provideSqlCompletions(context: CompletionContext) {
    const currentState = context.state;
    const position = context.pos;
    const explicit = context.explicit;
    if (!explicit && Date.now() < compositionCompletionNotBefore) return null;
    const typedActivation = isTypedCompletionActivation(explicit);
    if (runtime.imeCompositionActive || view.value?.compositionStarted || view.value?.composing) return null;
    if (!props.connectionId) return null;
    if (isGraphQueryDatabase(props.databaseType)) return provideGraphCompletions(context, props.databaseType);
    const fullDoc = sqlDocumentText(currentState.doc);
    if (props.databaseType === "mongodb") {
      if (props.mongoQueryLanguage === "sql") return null;
      return provideMongoCompletions(currentState, position, explicit);
    }
    if (props.databaseType === "meilisearch" || props.databaseType === "solr" || props.databaseType === "couchdb") return null;
    if (props.databaseType === "elasticsearch" || props.databaseType === "easysearch") {
      if (!isSqlLikeCompletionStatement(fullDoc, position, sqlCompletionDialectOptions())) {
        return provideElasticsearchCompletions(currentState, position, explicit);
      }
    }
    if (props.databaseType === "redis") {
      return provideRedisCompletions(currentState, position, explicit);
    }
    if (props.databaseType === "victoriametrics") return null;
    if (props.databaseType === "salesforce") {
      return provideSoqlCompletions(currentState, position, explicit);
    }
    // DBeaver-style snippet menu (Ctrl+Alt+Space): an explicit request swaps
    // the mixed suggestions for the snippet list, so the typing toggle does
    // not apply and the trigger modes below never gate it.
    if (runtime.snippetMenu?.isActive(currentState)) return buildSnippetMenuCompletionResult(currentState, position);
    const hasDatabase = props.database != null;
    clearMetadataSession();
    const epoch = ++completionEpoch;
    const editor = view.value;
    const session: MetadataSession | undefined = editor ? { epoch, view: editor, context, refreshPending: false, requests: new Set() } : undefined;
    metadataSession = session;
    const onRemote: CompletionRemoteObserver = (request) => trackRemoteMetadata(session, request);
    context.addEventListener(
      "abort",
      () => {
        if (epoch !== completionEpoch) return;
        completionEpoch++;
        clearMetadataSession();
        cancelEditorSqlCompletionAnalysis();
      },
      { onDocChange: true },
    );

    try {
      activeCompletionOrigin = originForSqlCompletionProvider(activeCompletionOrigin, context.explicit);
      const origin = activeCompletionOrigin;
      const whitespaceOnlyInput = whitespaceOnlyInputDoc === currentState.doc;
      if (origin !== "explicit" && (settingsStore.editorSettings.completionTriggerMode === "manual" || confirmedKeywordDoc === currentState.doc || isSqlIndentation(currentState.doc, position))) return null;
      if (origin !== "explicit" && whitespaceOnlyInput && settingsStore.editorSettings.completionTriggerMode === "require-prefix") return null;
      const analysis = await getEditorSqlCompletionAnalysis(fullDoc, position, currentState);
      if (!analysis || context.aborted || epoch !== completionEpoch) return null;
      const localSchema = analysis.localSchema;
      if (origin !== "explicit" && whitespaceOnlyInput && !analysis.whitespaceContext) return null;
      analyzedCtes = { sql: fullDoc, definitions: analysis.cteDefinitions };
      const sequenceLiteralContext = settingsStore.editorSettings.sequenceCompletionEnabled ? analysis.sequenceLiteralContext : null;
      const { databaseLinkContext, useDatabaseCompletion } = analysis;
      if (analysis.suppressed && !sequenceLiteralContext) return null;
      const useDatabasePrefix = useDatabaseCompletion?.prefix ?? null;

      if (origin !== "explicit") {
        const mode = settingsStore.editorSettings.completionTriggerMode;

        // manual: never auto-open. Return before computing any context.
        if (mode === "manual") return null;

        // require-prefix: only compute local facts (no positionalEligible).
        if (mode === "require-prefix") {
          const ctx = databaseLinkContext ?? sequenceLiteralContext ?? analysis.completionContext;
          if (!ctx || epoch !== completionEpoch) return null;
          const prevChar = fullDoc[position - 1] ?? "";
          const facts: SqlCompletionTriggerFacts = {
            origin,
            hasIdentifierPrefix: ctx.prefix.length > 0,
            qualifierTriggered: !!databaseLinkContext || (prevChar === "." && ("schema" in ctx ? ctx.schema != null : "qualifier" in ctx && ctx.qualifier != null)),
            useDatabasePrefix,
          };
          if (!shouldAllowSqlCompletionTrigger(mode, facts)) return null;
        }

        // positional: compute positionalEligible (lazy).
        if (mode === "positional") {
          const ctx = databaseLinkContext ?? sequenceLiteralContext ?? analysis?.completionContext;
          if (!ctx || epoch !== completionEpoch) return null;
          const prevChar = fullDoc[position - 1] ?? "";
          const positionalEligible = !!databaseLinkContext || !!sequenceLiteralContext || !!analysis?.positionalEligible;
          const facts: SqlCompletionTriggerFacts = {
            origin,
            hasIdentifierPrefix: ctx.prefix.length > 0,
            qualifierTriggered: !!databaseLinkContext || (prevChar === "." && ("schema" in ctx ? ctx.schema != null : "qualifier" in ctx && ctx.qualifier != null)),
            useDatabasePrefix,
            positionalEligible,
          };
          if (!shouldAllowSqlCompletionTrigger(mode, facts)) return null;
        }
      }

      if (useDatabaseCompletion) {
        const currentDatabase = props.database ?? "";
        if (!currentDatabase) return null;
        let sqlServerContext: SqlServerCompletionContext;
        try {
          sqlServerContext = await connectionStore.getSqlServerCompletionContext(props.connectionId, currentDatabase);
        } catch {
          // Without a server-reported capability, do not suggest a USE target
          // that the current SQL Server session may be unable to switch to.
          return null;
        }
        if (sqlServerContext.supports_session_database_switch) {
          try {
            await connectionStore.listCompletionDatabases(props.connectionId);
          } catch {
            // Keep locally indexed database names available when metadata refresh fails.
          }
        }
        if (epoch !== completionEpoch) return null;
        const databaseNames = sqlServerUseCompletionDatabaseNames({
          databaseNames: connectionStore.lookupLocalCompletionDatabases(props.connectionId, useDatabaseCompletion.prefix, MAX_COMPLETION_TABLES),
          currentDatabase,
          supportsSessionDatabaseSwitch: sqlServerContext.supports_session_database_switch,
        });
        const items = buildSqlServerUseDatabaseCompletionItems(databaseNames, useDatabaseCompletion);
        return buildCompletionResult(items, useDatabaseCompletion.from, undefined, useDatabaseCompletion.prefix);
      }

      if (databaseLinkContext) {
        if (!hasDatabase) return null;
        const links = await connectionStore.listOracleDatabaseLinks(props.connectionId, props.database!);
        if (epoch !== completionEpoch) return null;
        return {
          from: databaseLinkContext.from,
          to: databaseLinkContext.to,
          options: oracleDatabaseLinkCompletionItems(links, databaseLinkContext.prefix).map((item) => ({
            ...item,
            apply(editor: EditorViewType, _completion: unknown, from: number, to: number) {
              markCompletionAccepted({ label: item.label, type: "text", boost: 0 });
              // Keep the entire link suffix intact and use the normal completion
              // transaction so accepting a link does not immediately reopen the menu.
              if (runtime.codeMirrorInsertCompletionText) editor.dispatch(runtime.codeMirrorInsertCompletionText(editor.state, item.apply, from, to));
              else editor.dispatch({ changes: { from, to, insert: item.apply }, selection: { anchor: from + item.apply.length } });
            },
          })),
          validFor: /^[A-Za-z0-9_$#.]*$/,
        };
      }

      if (sequenceLiteralContext) {
        if (!hasDatabase) return null;
        const sequences = await connectionStore.listCompletionObjects(props.connectionId, props.database!, sequenceLiteralContext.prefix, MAX_COMPLETION_TABLES, sequenceLiteralContext.schema, undefined, false, undefined, ["sequence"], sequenceLiteralContext.nameQuoted);
        if (epoch !== completionEpoch) return null;
        return buildCompletionResult(buildPostgresSequenceLiteralCompletionItems(sequenceLiteralContext, sequences, settingsStore.editorSettings.completionMatchMode), sequenceLiteralContext.from, undefined, sequenceLiteralContext.prefix);
      }

      let completionContext = analysis.completionContext;

      if (!hasDatabase) {
        const localColumnsByTable = new Map<string, SqlCompletionColumn[]>();
        mergeLocalSchemaColumns(localColumnsByTable, localSchema, completionContext, { database: "", schema: props.schema });
        const items = buildSqlCompletionItemsFromContext(completionContext, {
          tables: mergeLocalSchemaTables([], localSchema),
          objects: [],
          columnsByTable: localColumnsByTable,
          schemas: [],
          translations: completionTranslations.value,
          snippets: activeEditorSnippets(),
          dialect: props.dialect,
          databaseType: snippetDatabaseType.value,
          driverProfile: sqlDriverProfile.value,
          currentSchema: props.schema,
          keywordCase: settingsStore.editorSettings.sqlFormatter.keywordCase,
          functionCase: settingsStore.editorSettings.sqlFormatter.functionCase,
          identifierCase: settingsStore.editorSettings.sqlFormatter.identifierCase,
          autoAliasTables: settingsStore.editorSettings.autoAliasTables,
          preferredTableAlias: settingsStore.editorSettings.preferredTableAlias,
          qualifyColumnCompletions: settingsStore.editorSettings.qualifyColumnCompletions,
          tableCompletionSchemaQualification: settingsStore.editorSettings.tableCompletionSchemaQualification,
          quoteIdentifiers: settingsStore.editorSettings.generateSqlQuoteIdentifiers,
          functionCompletionIncludeParams: settingsStore.editorSettings.functionCompletionIncludeParams,
          sequenceCompletionEnabled: settingsStore.editorSettings.sequenceCompletionEnabled,
          snippetSingleLine: settingsStore.editorSettings.snippetCompletionSingleLine,
          completionMatchMode: settingsStore.editorSettings.completionMatchMode,
        });
        return buildSqlCompletionResult(items, completionContext, fullDoc, position);
      }

      const useDatabase = props.databaseType === "sqlserver" ? sqlServerUseDatabaseBeforeCursor(fullDoc, position) : undefined;
      let knownUseDatabases: string[] | undefined;
      let supportsSessionDatabaseSwitch: boolean | undefined;
      let useDatabaseDefaultSchema: string | undefined;
      if (useDatabase) {
        try {
          const currentContext = await connectionStore.getSqlServerCompletionContext(props.connectionId, props.database!);
          supportsSessionDatabaseSwitch = currentContext.supports_session_database_switch;
          knownUseDatabases = [props.database!];
          if (supportsSessionDatabaseSwitch) {
            knownUseDatabases = mergeSqlCompletionQualifierNames(knownUseDatabases, connectionStore.lookupLocalCompletionDatabases(props.connectionId, "", MAX_COMPLETION_TABLES));
            if (!knownUseDatabases.some((database) => database.toLowerCase() === useDatabase.toLowerCase())) {
              knownUseDatabases = mergeSqlCompletionQualifierNames(knownUseDatabases, await connectionStore.listCompletionDatabases(props.connectionId));
            }
          }
          const targetDatabase = knownUseDatabases.find((database) => database.toLowerCase() === useDatabase.toLowerCase());
          if (targetDatabase) {
            const targetContext = targetDatabase.toLowerCase() === props.database!.toLowerCase() ? currentContext : await connectionStore.getSqlServerCompletionContext(props.connectionId, targetDatabase);
            useDatabaseDefaultSchema = targetContext.default_schema;
          }
        } catch {
          // An unverified USE target must not replace the selected database.
        }
        if (epoch !== completionEpoch) return null;
      }

      const currentSchema =
        isOracleCompletionDatabase(props.databaseType) && ((completionContext.suggestTables && !completionContext.qualifier) || completionContext.referencedTables.some((table) => !table.schema) || (!!completionContext.insertTable && !completionContext.insertSchema))
          ? await completionMetadata.resolveOracleCompletionSchema(onRemote)
          : props.schema;
      if (epoch !== completionEpoch) return null;
      const completionScope = resolveSqlCompletionScope({
        sql: fullDoc,
        cursor: position,
        databaseType: props.databaseType,
        currentDatabase: props.database!,
        currentSchema,
        knownDatabases: knownUseDatabases,
        supportsSessionDatabaseSwitch,
        useDatabaseDefaultSchema,
        completionContext,
      });
      completionContext = completionScope.completionContext;

      const needsAsyncData =
        completionContext.suggestTables || completionContext.suggestRoutines || completionContext.exclusiveRoutineSuggestions || !!completionContext.qualifier || !!completionContext.insertTable || completionContext.exclusiveColumnSuggestions || completionContext.referencedTables.length > 0;

      if (!needsAsyncData) {
        const localColumnsByTable = new Map<string, SqlCompletionColumn[]>();
        mergeLocalSchemaColumns(localColumnsByTable, localSchema, completionContext, completionScope);
        const items = buildSqlCompletionItemsFromContext(completionContext, {
          tables: mergeLocalSchemaTables([], localSchema),
          objects: [],
          columnsByTable: localColumnsByTable,
          schemas: [],
          translations: completionTranslations.value,
          snippets: activeEditorSnippets(),
          dialect: props.dialect,
          databaseType: snippetDatabaseType.value,
          driverProfile: sqlDriverProfile.value,
          currentSchema: props.schema,
          keywordCase: settingsStore.editorSettings.sqlFormatter.keywordCase,
          functionCase: settingsStore.editorSettings.sqlFormatter.functionCase,
          identifierCase: settingsStore.editorSettings.sqlFormatter.identifierCase,
          autoAliasTables: settingsStore.editorSettings.autoAliasTables,
          preferredTableAlias: settingsStore.editorSettings.preferredTableAlias,
          qualifyColumnCompletions: settingsStore.editorSettings.qualifyColumnCompletions,
          tableCompletionSchemaQualification: settingsStore.editorSettings.tableCompletionSchemaQualification,
          quoteIdentifiers: settingsStore.editorSettings.generateSqlQuoteIdentifiers,
          functionCompletionIncludeParams: settingsStore.editorSettings.functionCompletionIncludeParams,
          sequenceCompletionEnabled: settingsStore.editorSettings.sequenceCompletionEnabled,
          snippetSingleLine: settingsStore.editorSettings.snippetCompletionSingleLine,
          completionMatchMode: settingsStore.editorSettings.completionMatchMode,
        });
        return buildSqlCompletionResult(items, completionContext, fullDoc, position);
      }

      const tableNameCompletion = isTableNameCompletionContext(completionContext);
      const shouldResolveColumnCompletion = shouldResolveSqlColumnCompletion({
        suggestColumns: completionContext.suggestColumns,
        hasReferencedTables: completionContext.referencedTables.length > 0,
        prefix: completionContext.prefix,
        typedActivation,
        selectListColumnContext: completionContext.selectListColumnContext,
        // The cursor sits right after `alias.` with nothing typed yet: columns for the
        // referenced table are exactly what the user is asking for, so cold metadata
        // must still be fetched instead of silently yielding no candidates (#12227).
        // Table-name dots (`FROM myschema.`) share this shape but must keep their
        // instant local path, hence the tableNameCompletion exclusion.
        qualifierDot: !tableNameCompletion && !!completionContext.qualifier && !completionContext.prefix,
      });
      const onDemandJoin = !!completionContext.joinContinuation && usesOnDemandOnlyCompletionColumns();
      const shouldResolveAsyncCompletion = tableNameCompletion || shouldResolveColumnCompletion || onDemandJoin;
      const buildLocalResult = () => buildLocalSqlCompletionResult(completionContext, fullDoc, position, completionScope, localSchema);
      const localResult = buildLocalResult();
      if (session && isCurrentMetadataSession(session)) session.build = buildLocalResult;
      const searchTablePrefix = tableNameCompletion && !!completionContext.prefix && !usesLocalOnlyCompletionMetadata();
      if (localResult && !searchTablePrefix) {
        const hasLocalColumnResult = localResult.options.some((option) => option.type === "column");
        const hasLocalSnippetResult = !usesOnDemandOnlyCompletionColumns() && localResult.options.some((option) => option.type === "snippet");
        const hasLocalTableResult = localResult.options.some((option) => option.type === "table" || option.type === "schema" || option.type === "database");
        const needsRoutineMetadata = shouldLoadCompletionObjects(completionContext) && (completionContext.exclusiveRoutineSuggestions || completionContext.contextKind === "exec");
        const hasLocalRoutineResult = localResult.options.some((option) => option.type === "function" || option.type === "procedure");
        const needsColumns = (shouldResolveColumnCompletion || onDemandJoin) && !hasLocalColumnResult && !hasLocalSnippetResult;
        const needsRoutine = needsRoutineMetadata && !hasLocalRoutineResult && explicit;
        if (tableNameCompletion ? hasLocalTableResult : !needsRoutine && !needsColumns) {
          scheduleCompletionMetadataRefresh(completionContext, completionScope, localSchema, onRemote);
          return withMetadataRefresh(localResult);
        }
      }
      if ((!explicit || typedActivation) && !shouldResolveAsyncCompletion) {
        return withMetadataRefresh(localResult);
      }

      const loadCompletion = () => performAsyncCompletionWithResult(epoch, completionContext, fullDoc, position, completionScope, localSchema, onRemote);
      // A preloaded page may miss the exact match. Debounce only the background
      // query and publish its full result through the current menu's update hook.
      if (searchTablePrefix && localResult && session && runtime.codeMirrorCompletionStatus) {
        session.tableTimer = setTimeout(() => {
          if (!isCurrentMetadataSession(session)) return;
          queueTableCompletionRefresh(async () => {
            if (!isCurrentMetadataSession(session)) return;
            try {
              const result = await loadCompletion();
              if (!result || !isCurrentMetadataSession(session)) return;
              session.build = () => result;
              refreshActiveSqlCompletion(epoch);
            } catch {
              // The local menu remains usable if the remote lookup fails.
            }
          });
        }, options.debounceDelayMs);
        return withMetadataRefresh(localResult);
      }

      // CodeMirror already applies the configured typing delay before opening a menu.
      try {
        const result = await loadCompletion();
        return epoch === completionEpoch ? withMetadataRefresh(result ?? localResult) : null;
      } catch {
        return epoch === completionEpoch ? withMetadataRefresh(localResult) : null;
      }
    } catch {
      return null;
    }
  }

  // The shortcut starts a new explicit session even if an automatic trigger is pending.
  function triggerSqlCompletion(currentView: EditorViewType): boolean {
    if (!runtime.codeMirrorStartCompletion || isEditorComposing(currentView)) return false;
    clearDeferredCompletionTrigger();
    clearMetadataSession();
    typedCompletionActivationUntil = 0;
    activeCompletionOrigin = "explicit";
    return runtime.codeMirrorStartCompletion(currentView);
  }

  function startTypedSqlCompletion(currentView: EditorViewType) {
    if (!runtime.codeMirrorStartCompletion || isEditorComposing(currentView)) return;
    markTypedCompletionActivation();
    activeCompletionOrigin = originForTypedSqlCompletionStart(activeCompletionOrigin);
    runtime.codeMirrorStartCompletion(currentView);
  }

  function scheduleSqlCompletionStart(currentView: EditorViewType, delayMs = 0) {
    window.setTimeout(() => startTypedSqlCompletion(currentView), delayMs);
  }

  let deferredCompletionTriggerVersion = 0;
  let compositionCompletionNotBefore = 0;

  function clearDeferredCompletionTrigger() {
    deferredCompletionTriggerVersion++;
    if (deferredCompletionTriggerTimer === null) return;
    clearTimeout(deferredCompletionTriggerTimer);
    deferredCompletionTriggerTimer = null;
  }

  function scheduleDeferredCompletionTrigger(currentView: EditorViewType, insertedText?: string, removedText = "", confirmedKeyword = false) {
    clearDeferredCompletionTrigger();
    const version = deferredCompletionTriggerVersion;
    const expectedDoc = currentView.state.doc;
    // Recasing uses an input.type transaction, which also invokes CodeMirror's implicit provider.
    confirmedKeywordDoc = confirmedKeyword ? expectedDoc : null;
    if (confirmedKeyword) return;
    const expectedSelection = currentView.state.selection;
    const delay = settingsStore.editorSettings.completionAutoActivationDelayMs;
    const mode = settingsStore.editorSettings.completionTriggerMode;
    const compositionEnded = insertedText === undefined;
    // Both auto-open paths use the document from the whitespace-only edit.
    whitespaceOnlyInputDoc = insertedText && /^[ \t]+$/.test(insertedText) ? expectedDoc : null;
    // CodeMirror can start an implicit query immediately after composition ends.
    compositionCompletionNotBefore = compositionEnded ? Date.now() + delay : 0;
    const stillCurrent = () =>
      version === deferredCompletionTriggerVersion &&
      view.value === currentView &&
      currentView.state.doc === expectedDoc &&
      currentView.state.selection.eq(expectedSelection) &&
      settingsStore.editorSettings.completionAutoActivationDelayMs === delay &&
      settingsStore.editorSettings.completionTriggerMode === mode &&
      !isEditorComposing(currentView);
    const alreadyCompleting = () => !!runtime.codeMirrorCompletionStatus?.(currentView.state);
    // This fallback handles edits CodeMirror doesn't activate on, such as deletion
    // or paste. startCompletion bypasses CodeMirror's activateOnTypingDelay.
    deferredCompletionTriggerTimer = setTimeout(
      async () => {
        deferredCompletionTriggerTimer = null;
        if (!stillCurrent() || alreadyCompleting()) return;
        const canStart = compositionEnded ? await shouldTriggerSqlCompletionForPosition(sqlDocumentText(expectedDoc), expectedSelection.main.head) : await shouldStartSqlCompletionAfterInput(insertedText, removedText, currentView);
        if (canStart && stillCurrent() && !alreadyCompleting()) startTypedSqlCompletion(currentView);
      },
      Math.max(COMPLETION_TRIGGER_DEFER_DELAY_MS, delay),
    );
  }

  /** Returns whether the current SQL position should trigger automatic completion. */
  async function shouldTriggerSqlCompletionForPosition(fullDoc: string, position: number): Promise<boolean> {
    const mode = settingsStore.editorSettings.completionTriggerMode;
    if (mode === "manual") return false;
    if (mode === "require-prefix" && whitespaceOnlyInputDoc === view.value?.state.doc) return false;
    if (isSqlIndentation(view.value?.state.doc ?? EditorState.create({ doc: fullDoc }).doc, position)) return false;
    if (isGraphQueryDatabase(props.databaseType)) {
      const context = getGraphCompletionContext(fullDoc, position, props.databaseType);
      return (mode !== "require-prefix" || !!context.prefix) && shouldAutoOpenGraphCompletion(fullDoc, position, props.databaseType);
    }
    const currentView = view.value;
    const expectedDoc = currentView?.state.doc;
    const analysis = await getEditorSqlCompletionAnalysis(fullDoc, position, currentView?.state);
    if (!analysis || view.value !== currentView || currentView?.state.doc !== expectedDoc || settingsStore.editorSettings.completionTriggerMode !== mode) return false;
    const sequenceLiteralContext = settingsStore.editorSettings.sequenceCompletionEnabled ? analysis.sequenceLiteralContext : null;
    if (props.databaseType !== "salesforce" && whitespaceOnlyInputDoc === expectedDoc && !analysis.whitespaceContext) return false;
    const { databaseLinkContext, useDatabaseCompletion } = analysis;
    if (analysis.suppressed && !sequenceLiteralContext) return false;
    const context = databaseLinkContext ?? sequenceLiteralContext ?? analysis.completionContext;
    const prevChar = fullDoc[position - 1] ?? "";
    return shouldAllowSqlCompletionTrigger(mode, {
      origin: "typing",
      hasIdentifierPrefix: context.prefix.length > 0,
      qualifierTriggered: !!databaseLinkContext || (prevChar === "." && ("schema" in context ? context.schema != null : "qualifier" in context && context.qualifier != null)),
      useDatabasePrefix: useDatabaseCompletion?.prefix ?? null,
      positionalEligible: analysis.positionalEligible,
    });
  }

  function isSqlIndentation(doc: Text, position: number): boolean {
    return /^[ \t]+$/.test(doc.sliceString(doc.lineAt(position).from, position));
  }

  async function shouldStartSqlCompletionAfterInput(insertedText: string, removedText: string, currentView: EditorViewType): Promise<boolean> {
    const position = currentView.state.selection.main.head;
    const fullDoc = sqlDocumentText(currentView.state.doc);

    // Non-SQL providers: keep existing behavior (trigger mode policy does not apply).
    if (props.databaseType === "mongodb") {
      return !!(insertedText || removedText) && shouldAutoOpenMongoCompletion(fullDoc, position);
    }
    if (props.databaseType === "victoriametrics" || props.databaseType === "meilisearch" || props.databaseType === "solr" || props.databaseType === "couchdb") return false;
    if (props.databaseType === "redis" || props.databaseType === "elasticsearch" || props.databaseType === "easysearch") {
      // Preserve old character-based checks for non-SQL providers.
      if (!insertedText && removedText) {
        const completionContext = getEditorSqlCompletionContext(fullDoc, position);
        return isTableNameCompletionContext(completionContext) && shouldAutoOpenSqlCompletion(fullDoc, position, sqlCompletionDialectOptions());
      }
      if (insertedText.endsWith(".")) return true;
      if (/[,(]$/.test(insertedText)) {
        const completionContext = getEditorSqlCompletionContext(fullDoc, position);
        return !!completionContext.insertTable;
      }
      if (/\s$/.test(insertedText)) {
        return shouldAutoOpenSqlCompletion(fullDoc, position, sqlCompletionDialectOptions());
      }
      if (!/[\w$@]$/.test(insertedText)) return false;
      const completionContext = getEditorSqlCompletionContext(fullDoc, position);
      return isTableNameCompletionContext(completionContext) || shouldAutoOpenSqlCompletion(fullDoc, position, sqlCompletionDialectOptions());
    }

    return shouldTriggerSqlCompletionForPosition(fullDoc, position);
  }

  function oracleTableCompletionScope(context: ReturnType<typeof getSqlCompletionContext>, scope: CompletionMetadataScope): OracleCompletionTableScope | undefined {
    if (!isOracleCompletionDatabase(props.databaseType)) return undefined;
    const qualifier = context.qualifier;
    return { schema: qualifier ? (context.qualifierQuoted?.[context.qualifierQuoted.length - 1] ? qualifier.replaceAll('""', '"') : qualifier.toUpperCase()) : scope.schema, includePublicSynonyms: !qualifier };
  }

  function localSchemaNameMatches(left: string, leftQuoted: boolean | undefined, right: string, rightQuoted: boolean | undefined): boolean {
    return leftQuoted || rightQuoted ? left === right : normalizeIdentifierPart(left) === normalizeIdentifierPart(right);
  }

  function localSchemaTableForReference(overlay: SqlLocalSchemaOverlay, reference: SqlCompletionContext["referencedTables"][number], scope: CompletionMetadataScope): SqlLocalSchemaTable | undefined {
    const matches = overlay.tables.filter((table) => {
      if (props.databaseType === "postgres" ? postgresCompletionTableName(table) !== postgresCompletionTableName(reference) : !localSchemaNameMatches(table.name, table.nameQuoted, reference.name, reference.nameQuoted)) return false;
      if (props.databaseType === "postgres") {
        const owner = postgresCompletionSchema(reference, scope.schema);
        if (owner && postgresCompletionSchema(table, scope.schema) !== owner) return false;
      } else if (reference.schema) {
        if (table.schema) {
          if (!localSchemaNameMatches(table.schema, table.schemaQuoted, reference.schema, reference.schemaQuoted)) return false;
        } else if (normalizeIdentifierPart(scope.schema ?? "") !== normalizeIdentifierPart(reference.schema)) return false;
      }
      if (reference.database) {
        const localDatabase = table.database ?? table.schema;
        if (localDatabase) {
          if (normalizeIdentifierPart(localDatabase) !== normalizeIdentifierPart(reference.database)) return false;
        } else if (normalizeIdentifierPart(scope.database ?? "") !== normalizeIdentifierPart(reference.database)) return false;
      }
      return true;
    });
    return matches.length === 1 ? matches[0] : undefined;
  }

  function mergeLocalSchemaColumns(columnsByTable: Map<string, SqlCompletionColumn[]>, overlay: SqlLocalSchemaOverlay, completionContext: SqlCompletionContext, scope: CompletionMetadataScope): void {
    for (const reference of completionContext.referencedTables) {
      const table = localSchemaTableForReference(overlay, reference, scope);
      if (!table) continue;
      const schema = props.databaseType === "postgres" ? postgresCompletionSchema(table, scope.schema) : table.schema;
      const name = props.databaseType === "postgres" ? postgresCompletionTableName(table) : table.name;
      const columns = table.columns.map((column) => ({ ...column, table: name, schema }));
      columnsByTable.set(completionCacheKey(reference, scope), columns);
      if (props.databaseType !== "postgres" || !schema) columnsByTable.set(reference.name, columns);
    }
  }

  function localSchemaTableKey(table: SqlCompletionTable & { nameQuoted?: boolean; schemaQuoted?: boolean }): string {
    // Restored tabs can leave null scope fields in the shared table index.
    const part = (value: string | null | undefined, quoted: boolean | undefined) => (value == null ? "" : `${quoted ? "quoted" : "unquoted"}:${quoted ? value : value.toLowerCase()}`);
    const schemaKey = props.databaseType === "postgres" ? postgresCompletionSchema(table) : part(table.schema, table.schemaQuoted);
    return JSON.stringify([part(table.catalog, false), part(table.database, false), schemaKey, props.databaseType === "postgres" ? postgresCompletionTableName(table) : part(table.name, table.nameQuoted)]);
  }

  function mergeLocalSchemaTables(tables: SqlCompletionTable[], overlay: SqlLocalSchemaOverlay, context?: SqlCompletionContext, schema?: string): SqlCompletionTable[] {
    const merged = [...tables];
    const indexes = new Map(merged.map((table, index) => [localSchemaTableKey(table), index]));
    for (const table of overlay.tables) {
      const key = localSchemaTableKey(table);
      const index = indexes.get(key);
      if (index === undefined) {
        indexes.set(key, merged.length);
        merged.push(table);
      } else {
        merged[index] = { ...merged[index], ...table };
      }
    }
    // 本地 DDL 和缓存可能同时包含多个 schema，显式限定后只展示对应的表
    if (!schema || !context?.suggestTables || !context.qualifier) return merged;
    const quoted = context.qualifierQuoted;
    return merged.filter((table) => !table.schema || localSchemaNameMatches(table.schema, false, schema, quoted?.[quoted.length - 1]));
  }

  function localSchemaIncludesReference(overlay: SqlLocalSchemaOverlay, reference: SqlCompletionContext["referencedTables"][number], scope: CompletionMetadataScope): boolean {
    return localSchemaTableForReference(overlay, reference, scope) !== undefined;
  }

  function searchesAcrossPostgresSchemas(completionContext: SqlCompletionContext, scope: CompletionMetadataScope): boolean {
    return props.databaseType === "postgres" && !scope.schema && completionContext.suggestTables && !completionContext.qualifier;
  }

  function tableSchemaQualification(completionContext: SqlCompletionContext, scope: CompletionMetadataScope, crossSchemaFallback = false) {
    const mode = settingsStore.editorSettings.tableCompletionSchemaQualification;
    // 未选择 schema 时唯一表名也可能不在默认搜索路径中。Oracle 仍按当前用户和 PUBLIC 同义词的规则处理
    const unscoped = completionContext.suggestTables && !completionContext.qualifier && !scope.schema && isSchemaAware(props.databaseType) && !isOracleCompletionDatabase(props.databaseType);
    return (crossSchemaFallback || unscoped) && mode !== "never" ? "always" : mode;
  }

  function localForeignKeysForTable(table: SqlCompletionReferencedTable, scope: CompletionMetadataScope, cacheKey: string) {
    const cached = completionMetadata.cachedForeignKeysByTable.get(cacheKey);
    if (cached || !props.connectionId) return cached;
    const target = completionForeignKeyTarget(table, scope);
    if (!target) return undefined;
    const keys = connectionStore.lookupLocalCompletionForeignKeys(props.connectionId, target.database, target.name, target.schema, target.catalog);
    if (keys.length) completionMetadata.cachedForeignKeysByTable.set(cacheKey, keys);
    return keys;
  }

  function resolveCompletionTableScope(completionContext: SqlCompletionContext, scope: CompletionMetadataScope, databaseNames: readonly string[], currentDatabaseSchemaNames: readonly string[]) {
    const schemaLookupDatabase = resolveSqlCompletionSchemaLookupDatabase({
      supportsDatabaseSchemaQualifier: supportsDatabaseSchemaQualifierCompletion(),
      completionContext,
      knownDatabases: databaseNames,
      knownSchemas: currentDatabaseSchemaNames,
    });
    const shouldLoadTables = !schemaLookupDatabase && (completionContext.suggestTables || (!!completionContext.qualifier && !isReferencedTableQualifier(completionContext)));
    const tableLookupTarget = resolveSqlCompletionTableLookupTarget({
      databaseType: props.databaseType,
      currentDatabase: scope.database,
      currentSchema: scope.schema,
      supportsDatabaseQualifier: supportsDatabaseQualifierCompletion(),
      supportsDatabaseSchemaQualifier: supportsDatabaseSchemaQualifierCompletion(),
      completionContext,
      knownDatabases: databaseNames,
    });
    const oracleScope = oracleTableCompletionScope(completionContext, scope);
    const lookupSchema = oracleScope?.includePublicSynonyms ? undefined : (oracleScope?.schema ?? tableLookupTarget.schema);
    const globalTableSearch = searchesAcrossPostgresSchemas(completionContext, scope);
    return { schemaLookupDatabase, shouldLoadTables, tableLookupTarget, oracleScope, lookupSchema, globalTableSearch };
  }

  function buildLocalSqlCompletionResult(completionContext: ReturnType<typeof getSqlCompletionContext>, fullDoc: string, position: number, scope: CompletionMetadataScope, localSchema: SqlLocalSchemaOverlay) {
    if (!props.connectionId || props.database == null) return null;
    const databaseNames = localCompletionDatabaseNames(completionContext);
    const currentDatabaseSchemaNames = localCompletionSchemasForDatabaseDisambiguation(completionContext, databaseNames, scope);
    const { schemaLookupDatabase, shouldLoadTables, tableLookupTarget, oracleScope, lookupSchema } = resolveCompletionTableScope(completionContext, scope, databaseNames, currentDatabaseSchemaNames);
    let tables = schemaLookupDatabase ? [] : shouldLoadTables ? connectionStore.lookupLocalCompletionTables(props.connectionId, tableLookupTarget.database, tableLookupTarget.filter, MAX_COMPLETION_TABLES, lookupSchema, props.catalog, oracleScope) : completionMetadata.cachedTables;
    if (oracleScope) tables = oracleCompletionTablesForScope(tables, oracleScope);

    const shouldLoadObjects = shouldLoadCompletionObjects(completionContext);
    const completionObjectScope = routineCompletionScopeForContext(completionContext, scope);
    const scopedCachedCompletionObjects = completionObjectsForScope(completionObjectScope);
    const completionObjects = shouldLoadObjects ? lookupLocalCompletionObjectsForContext(completionContext, scope) : scopedCachedCompletionObjects;

    const schemaNames =
      completionContext.suggestTables && !completionContext.insertTable
        ? schemaLookupDatabase
          ? connectionStore.lookupLocalCompletionSchemas(props.connectionId, schemaLookupDatabase, completionContext.prefix, MAX_COMPLETION_TABLES)
          : !completionContext.qualifier
            ? mergeSqlCompletionQualifierNames(connectionStore.lookupLocalCompletionSchemas(props.connectionId, scope.database, completionContext.prefix, MAX_COMPLETION_TABLES), databaseNames)
            : []
        : [];

    const columnsByTable = new Map<string, SqlCompletionColumn[]>();
    if (completionContext.insertTable) {
      const insertTable = insertCompletionTable(completionContext);
      const target = insertCompletionMetadataTarget(insertTable, scope);
      const insertKey = completionCacheKey(insertTable, scope);
      const insertColumns = getCachedColumnsForTable(insertTable, scope, target);
      if (insertColumns?.length) {
        columnsByTable.set(insertKey, insertColumns);
      }
    }

    const qualifiedColumnTarget = completionQualifiedTableTarget(completionContext);
    if (qualifiedColumnTarget) {
      const qualifiedCacheTable = qualifiedColumnTarget;
      const cacheKey = completionCacheKey(qualifiedCacheTable, scope);
      const cachedPrefix = completionContext.prefix.length >= 2 && (props.databaseType === "postgres" || props.databaseType === "mysql") ? lookupCachedPrefixColumns(qualifiedCacheTable, scope, completionContext.prefix) : undefined;
      const cached = cachedPrefix ?? getCachedColumnsForTable(qualifiedCacheTable, scope);
      if (cached) {
        columnsByTable.set(cacheKey, cached);
      } else {
        const target = completionMetadataTarget(qualifiedCacheTable, scope);
        const prefixColumns =
          target && completionContext.prefix.length >= 2 && (props.databaseType === "postgres" || props.databaseType === "mysql")
            ? connectionStore.lookupLocalCompletionColumnsByPrefix(props.connectionId, target.database, qualifiedColumnTarget.name, target.schema, completionContext.prefix, target.catalog, completionColumnRequestContext(qualifiedCacheTable))
            : [];
        if (prefixColumns.length > 0) columnsByTable.set(cacheKey, prefixColumns);
      }
    }

    const cteDefs = analyzedCtes?.sql === fullDoc ? analyzedCtes.definitions : extractCteDefinitions(fullDoc, props.databaseType);
    for (const refTable of completionContext.referencedTables) {
      if (localSchemaIncludesReference(localSchema, refTable, scope)) continue;
      if (refTable.columns?.length) {
        columnsByTable.set(
          refTable.name,
          refTable.columns.map((name) => ({ name, table: refTable.name, schema: refTable.schema })),
        );
        continue;
      }
      if (isVirtualCompletionTableReference(refTable)) continue;
      const cteDef = cteDefs.find((c) => c.name.toLowerCase() === refTable.name.toLowerCase());
      if (cteDef) {
        columnsByTable.set(
          refTable.name,
          cteDef.columns.map((name) => ({
            name,
            table: refTable.name,
            dataType: undefined,
          })),
        );
        continue;
      }
      const cacheKey = completionCacheKey(refTable, scope);
      localForeignKeysForTable(refTable, scope, cacheKey);
      const prefixCompletion =
        (props.databaseType === "postgres" || props.databaseType === "mysql") && completionContext.qualifier && completionContext.prefix.length >= 2 && isReferencedTableQualifier(completionContext) && matchesTableQualifier(refTable, completionContext) ? completionContext.prefix : undefined;
      const cached = (prefixCompletion ? lookupCachedPrefixColumns(refTable, scope, prefixCompletion) : undefined) ?? getCachedColumnsForTable(refTable, scope);
      if (cached) {
        columnsByTable.set(cacheKey, cached);
        continue;
      }
      const target = completionMetadataTarget(refTable, scope);
      const refColumnContext = completionColumnRequestContext(refTable);
      const prefixColumns = target && prefixCompletion ? connectionStore.lookupLocalCompletionColumnsByPrefix(props.connectionId, target.database, refTable.name, target.schema, prefixCompletion, target.catalog, refColumnContext) : [];
      if (prefixColumns.length > 0) columnsByTable.set(cacheKey, prefixColumns);
    }

    mergeLocalSchemaColumns(columnsByTable, localSchema, completionContext, scope);
    const tablesWithLocalSchema = mergeLocalSchemaTables(tables, localSchema, completionContext, lookupSchema);
    if (
      tablesWithLocalSchema.length === 0 &&
      completionObjects.length === 0 &&
      schemaNames.length === 0 &&
      columnsByTable.size === 0 &&
      !driverProfileHasCompletionCandidates(sqlDriverProfile.value, completionContext) &&
      (completionContext.exclusiveTableSuggestions || completionContext.exclusiveColumnSuggestions || completionContext.exclusiveRoutineSuggestions)
    ) {
      return null;
    }

    const items = buildSqlCompletionItemsFromContext(completionContext, {
      tables: tablesWithLocalSchema,
      objects: completionObjects,
      columnsByTable,
      foreignKeysByTable: completionMetadata.cachedForeignKeysByTable,
      schemas: schemaNames,
      translations: completionTranslations.value,
      snippets: activeEditorSnippets(),
      dialect: props.dialect,
      databaseType: snippetDatabaseType.value,
      driverProfile: sqlDriverProfile.value,
      currentSchema: scope.schema,
      keywordCase: settingsStore.editorSettings.sqlFormatter.keywordCase,
      functionCase: settingsStore.editorSettings.sqlFormatter.functionCase,
      identifierCase: settingsStore.editorSettings.sqlFormatter.identifierCase,
      autoAliasTables: settingsStore.editorSettings.autoAliasTables,
      preferredTableAlias: settingsStore.editorSettings.preferredTableAlias,
      qualifyColumnCompletions: settingsStore.editorSettings.qualifyColumnCompletions,
      tableCompletionSchemaQualification: tableSchemaQualification(completionContext, scope),
      quoteIdentifiers: settingsStore.editorSettings.generateSqlQuoteIdentifiers,
      functionCompletionIncludeParams: settingsStore.editorSettings.functionCompletionIncludeParams,
      sequenceCompletionEnabled: settingsStore.editorSettings.sequenceCompletionEnabled,
      snippetSingleLine: settingsStore.editorSettings.snippetCompletionSingleLine,
      completionMatchMode: settingsStore.editorSettings.completionMatchMode,
    });

    return buildSqlCompletionResult(items, completionContext, fullDoc, position, scope);
  }

  function scheduleCompletionMetadataRefresh(completionContext: ReturnType<typeof getSqlCompletionContext>, scope: CompletionMetadataScope, localSchema: SqlLocalSchemaOverlay, onRemote: CompletionRemoteObserver) {
    if (!props.connectionId || props.database == null) return;
    const refreshEpoch = completionEpoch;
    const localOnlyMetadata = usesLocalOnlyCompletionMetadata();
    const onDemandOnlyColumns = usesOnDemandOnlyCompletionColumns();
    const tableNameCompletion = isTableNameCompletionContext(completionContext);
    const connectionId = props.connectionId;
    const database = scope.database;
    const databaseNames = localCompletionDatabaseNames(completionContext);
    const currentDatabaseSchemaNames = localCompletionSchemasForDatabaseDisambiguation(completionContext, databaseNames, scope);
    const { schemaLookupDatabase, shouldLoadTables, tableLookupTarget, oracleScope, lookupSchema, globalTableSearch } = resolveCompletionTableScope(completionContext, scope, databaseNames, currentDatabaseSchemaNames);
    if (!localOnlyMetadata && shouldLoadTables) {
      const covered = connectionStore.lookupCompleteCompletionTables?.(connectionId, tableLookupTarget.database, tableLookupTarget.filter, MAX_COMPLETION_TABLES, lookupSchema, globalTableSearch, props.catalog, oracleScope);
      const lookupLocalTables = () => connectionStore.lookupLocalCompletionTables(connectionId, tableLookupTarget.database, tableLookupTarget.filter, MAX_COMPLETION_TABLES, lookupSchema, props.catalog, oracleScope);
      const localTableKeys = tableNameCompletion ? new Set(lookupLocalTables().map(localSchemaTableKey)) : undefined;
      if (covered === undefined)
        queueTableCompletionRefresh(async () => {
          if (refreshEpoch !== completionEpoch) return;
          try {
            const tables = await connectionStore.refreshCompletionTables(connectionId, tableLookupTarget.database, tableLookupTarget.filter, MAX_COMPLETION_TABLES, lookupSchema, globalTableSearch, scope.schema, props.catalog, { oracleScope, onRemote });
            if (refreshEpoch !== completionEpoch) return;
            const scopedTables = (oracleScope ? oracleCompletionTablesForScope(tables, oracleScope) : tables).map((table) => ({ ...table, database: table.database ?? tableLookupTarget.database }));
            completionMetadata.cachedTables = mergeCompletionTables(completionMetadata.cachedTables, scopedTables);
            if (completionContext.suggestJoinConditions && completionContext.referencedTables.length > 0) {
              void ensureForeignKeysForTables(completionContext.referencedTables, scope, () => refreshEpoch === completionEpoch);
            }
            // Only refresh if the same local lookup can now supply a new candidate.
            // A remote row outside that lookup's limit must not restart it repeatedly.
            if (localTableKeys && lookupLocalTables().some((table) => !localTableKeys.has(localSchemaTableKey(table)))) {
              refreshActiveSqlCompletion(refreshEpoch);
            }
          } catch {
            // Local candidates remain available when the remote refresh fails.
          }
        });
    }
    if (!localOnlyMetadata && shouldLoadCompletionObjects(completionContext)) {
      const completionObjectScope = routineCompletionScopeForContext(completionContext, scope);
      void listCompletionObjectsForContext(completionContext, scope, onRemote)
        .then((objects) => {
          if (refreshEpoch !== completionEpoch) return;
          const cachedObjects = completionObjectsForScope(completionObjectScope);
          const merged = mergeCompletionObjects(cachedObjects, objects);
          const changed = completionObjectsDiffer(cachedObjects, merged);
          completionMetadata.cachedCompletionObjectsByScope.set(completionObjectScopeKey(completionObjectScope), merged);
          if (changed) refreshActiveSqlCompletion(refreshEpoch);
        })
        .catch(() => {});
    }
    if (!localOnlyMetadata && completionContext.suggestTables && !completionContext.insertTable) {
      if (schemaLookupDatabase) {
        void connectionStore
          .refreshCompletionSchemas(connectionId, schemaLookupDatabase, onRemote)
          .then(() => refreshActiveSqlCompletion(refreshEpoch))
          .catch(() => {});
      } else if (!completionContext.qualifier) {
        void connectionStore
          .refreshCompletionSchemas(connectionId, database, onRemote)
          .then(() => refreshActiveSqlCompletion(refreshEpoch))
          .catch(() => {});
        if (supportsDatabaseNameCompletion(props.databaseType)) {
          void connectionStore
            .refreshCompletionDatabases(connectionId, onRemote)
            .then(() => refreshActiveSqlCompletion(refreshEpoch))
            .catch(() => {});
        }
      }
    }
    if (!onDemandOnlyColumns && completionContext.insertTable) {
      const insertTable = insertCompletionTable(completionContext);
      const target = insertCompletionMetadataTarget(insertTable, scope);
      const insertCacheKey = completionCacheKey(insertTable, scope);
      const hadCachedColumns = localSchemaIncludesReference(localSchema, insertTable, scope) || !!getCachedColumnsForTable(insertTable, scope, target);
      if (!hadCachedColumns)
        void refreshCompletionColumnsForEditor(connectionId, target.database, insertTable.name, target.schema, target.catalog, insertTable, onRemote, scope)
          .then((columns) => {
            if (refreshEpoch !== completionEpoch) return;
            completionMetadata.cachedColumnsByTable.set(insertCacheKey, columns);
            if (columns.length > 0) {
              refreshActiveSqlCompletion(refreshEpoch);
            }
          })
          .catch(() => {});
    }
    const qualifiedColumnTarget = completionQualifiedTableTarget(completionContext);
    const qualifiedCacheTable = qualifiedColumnTarget;
    const qualifiedColumnCacheKey = qualifiedCacheTable ? completionCacheKey(qualifiedCacheTable, scope) : undefined;
    if (!onDemandOnlyColumns && qualifiedCacheTable && qualifiedColumnCacheKey && !getCachedColumnsForTable(qualifiedCacheTable, scope)) {
      const target = completionMetadataTarget(qualifiedCacheTable, scope);
      if (target && !localSchemaIncludesReference(localSchema, qualifiedCacheTable, scope)) {
        void refreshCompletionColumnsForEditor(connectionId, target.database, qualifiedCacheTable.name, target.schema, target.catalog, qualifiedCacheTable, onRemote, scope)
          .then((columns) => {
            if (refreshEpoch === completionEpoch && columns.length > 0) {
              completionMetadata.cachedColumnsByTable.set(qualifiedColumnCacheKey, columns);
              refreshActiveSqlCompletion(refreshEpoch);
            }
          })
          .catch(() => {});
      }
    }
    if (!onDemandOnlyColumns && !tableNameCompletion) {
      for (const refTable of completionContext.referencedTables) {
        if (localSchemaIncludesReference(localSchema, refTable, scope)) continue;
        if (isVirtualCompletionTableReference(refTable)) continue;
        if (refTable.columns && refTable.columns.length > 0) continue;
        let resolvedRef = refTable;
        if (!isOracleCompletionDatabase(props.databaseType) && !resolvedRef.schema && (props.databaseType !== "postgres" || scope.schema)) {
          const cachedTable =
            findCachedTableForUnqualifiedRef(completionMetadata.cachedTables, resolvedRef, scope.schema, resolvedRef.database ?? scope.database) ??
            findCachedTableForUnqualifiedRef(connectionStore.lookupLocalCompletionTables(connectionId, scope.database, resolvedRef.name, 20, scope.schema, props.catalog), resolvedRef, scope.schema);
          if (cachedTable?.schema) {
            resolvedRef = withResolvedSchema(resolvedRef, cachedTable.schema);
          }
        }
        const cacheKey = completionCacheKey(resolvedRef, scope);
        if (cacheKey === qualifiedColumnCacheKey) continue;
        if (getCachedColumnsForTable(resolvedRef, scope)) continue;
        const target = completionMetadataTarget(resolvedRef, scope);
        const rawCacheKey = completionCacheKey(refTable, scope);
        if (!target || (rawCacheKey !== cacheKey && getCachedColumnsForTable(refTable, scope))) continue;
        void refreshCompletionColumnsForEditor(connectionId, target.database, resolvedRef.name, target.schema, target.catalog, resolvedRef, onRemote, scope)
          .then((columns) => {
            if (refreshEpoch === completionEpoch && columns.length > 0) {
              completionMetadata.cachedColumnsByTable.set(cacheKey, columns);
              if (rawCacheKey !== cacheKey) completionMetadata.cachedColumnsByTable.set(rawCacheKey, columns);
              refreshActiveSqlCompletion(refreshEpoch);
            }
          })
          .catch(() => {});
      }
    }
    if (!tableNameCompletion && completionContext.suggestJoinConditions && completionContext.referencedTables.length > 0) {
      const refs = completionContext.referencedTables;
      const missing = refs.filter((ref) => !completionMetadata.cachedForeignKeysByTable.has(completionCacheKey(ref, scope)));
      void ensureForeignKeysForTables(refs, scope, () => refreshEpoch === completionEpoch).then(() => {
        if (missing.some((ref) => completionMetadata.cachedForeignKeysByTable.get(completionCacheKey(ref, scope))?.length)) refreshActiveSqlCompletion(refreshEpoch);
      });
    }
  }

  function withResolvedSchema(table: SqlCompletionReferencedTable, schema: string): SqlCompletionReferencedTable {
    return props.databaseType === "postgres" ? { ...table, schema, schemaQuoted: schema !== schema.toLowerCase() } : { ...table, schema };
  }

  function findCachedTableForUnqualifiedRef(candidates: SqlCompletionTable[], reference: SqlCompletionReferencedTable, activeSchema?: string, database?: string): SqlCompletionTable | undefined {
    const normalizedName = props.databaseType === "postgres" ? postgresCompletionTableName(reference) : reference.name.toLowerCase();
    const schemaKey = (schema?: string) => (props.databaseType === "postgres" ? schema?.trim() : schema?.trim().toLowerCase());
    const normalizedActiveSchema = schemaKey(activeSchema);
    const matches = (table: SqlCompletionTable) =>
      (database == null || table.database == null || table.database === database) && (props.databaseType === "postgres" ? table.name : table.name.toLowerCase()) === normalizedName && (!normalizedActiveSchema || schemaKey(table.schema) === normalizedActiveSchema);
    const first = candidates.find(matches);
    // An unscoped cache may include relations outside search_path.
    if (props.databaseType === "postgres" && !normalizedActiveSchema && first && candidates.some((table) => matches(table) && table.schema !== first.schema)) return undefined;
    return first;
  }

  function shouldLoadCompletionObjects(completionContext: ReturnType<typeof getSqlCompletionContext>): boolean {
    // Doris/StarRocks external catalogs currently expose table and column
    // metadata through catalog-aware APIs. The generic routine/object endpoint
    // is catalogless and would query the internal catalog, aborting completion.
    if (props.catalog) return false;
    const sqlServerTableValuedFunctionContext = props.databaseType === "sqlserver" && (completionContext.suggestTables || completionContext.exclusiveTableSuggestions);
    const qualifiedRoutineContext = !!completionContext.qualifier && !completionContext.exclusiveColumnSuggestions && !completionContext.exclusiveTableSuggestions;
    const routineContext = completionContext.suggestRoutines || completionContext.exclusiveRoutineSuggestions || completionContext.oracleTableFunctionContext || sqlServerTableValuedFunctionContext || qualifiedRoutineContext;
    return routineContext && !isReferencedTableQualifier(completionContext);
  }

  /**
   * Databases whose qualified routine completion treats the first qualifier as a
   * package (Oracle) or as a package-or-schema in A compatibility mode
   * (openGauss). The backend re-validates: non-package parents fall through to
   * the ordinary routine search, so routing is safe even when the compatibility
   * map is not yet warm. openGauss keeps the package-aware routing while the
   * mode is unknown (cold start, so A-mode completion works immediately after
   * connect) and once the mode is known to be A; a known B/PG mode skips the
   * extra package-style queries entirely.
   */
  function usesPackageAwareRoutineCompletion(): boolean {
    if (props.databaseType === "oracle" || props.databaseType === "oceanbase-oracle") return true;
    if (props.databaseType !== "opengauss") return false;
    const mode = connectionStore.databaseCompatibilityMode(props.connectionId, props.database)?.trim().toUpperCase();
    return mode === undefined || mode === "A";
  }

  function oracleRoutineCompletionTargets(completionContext: ReturnType<typeof getSqlCompletionContext>): RoutineCompletionTarget[] {
    const parts = (completionContext.qualifierParts?.length ? completionContext.qualifierParts : completionContext.qualifier?.split("."))?.filter(Boolean) ?? [];
    if (parts.length === 0) {
      // Oracle resolves unqualified routines across all schemas (owner semantics).
      // openGauss keeps the PG search_path scope for the unqualified case.
      if (isOracleCompletionDatabase(props.databaseType)) return [{ schema: props.schema, globalSearch: true }];
      return [{ schema: props.schema }];
    }
    if (parts.length === 1) {
      return [{ schema: props.schema, parentName: parts[0] }, { schema: parts[0] }];
    }
    return [{ schema: parts[parts.length - 2], parentName: parts[parts.length - 1] }];
  }

  function routineCompletionTargetForContext(completionContext: ReturnType<typeof getSqlCompletionContext>, scope: CompletionMetadataScope) {
    const target = resolveSqlCompletionRoutineLookupTarget({
      currentDatabase: scope.database,
      currentSchema: scope.schema,
      supportsDatabaseSchemaQualifier: supportsDatabaseSchemaQualifierCompletion(),
      completionContext,
    });
    if (props.databaseType === "oceanbase-oracle" && completionContext.qualifier) {
      const parts = completionContext.qualifierParts ?? completionContext.qualifier.split(".");
      const index = parts.length - 1;
      target.schema = completionContext.qualifierQuoted?.[index] ? parts[index]!.replaceAll('""', '"') : parts[index]!.toUpperCase();
    }
    return target;
  }

  function routineCompletionScopeForContext(completionContext: ReturnType<typeof getSqlCompletionContext>, scope: CompletionMetadataScope): CompletionMetadataScope {
    if (usesPackageAwareRoutineCompletion()) return scope;
    const target = routineCompletionTargetForContext(completionContext, scope);
    return { database: target.database, schema: target.schema };
  }

  function lookupLocalCompletionObjectsForContext(completionContext: ReturnType<typeof getSqlCompletionContext>, scope: CompletionMetadataScope): SqlCompletionObject[] {
    if (!props.connectionId || props.database == null) return [];
    if (usesPackageAwareRoutineCompletion() || (props.databaseType === "oceanbase-oracle" && !completionContext.qualifier)) {
      return connectionStore.lookupLocalCompletionObjects(props.connectionId, scope.database, completionContext.prefix, MAX_COMPLETION_TABLES);
    }
    const target = routineCompletionTargetForContext(completionContext, scope);
    return connectionStore.lookupLocalCompletionObjects(props.connectionId, target.database, target.mask, MAX_COMPLETION_TABLES, target.schema);
  }

  async function listCompletionObjectsForContext(completionContext: ReturnType<typeof getSqlCompletionContext>, scope: CompletionMetadataScope, onRemote?: CompletionRemoteObserver): Promise<SqlCompletionObject[]> {
    if (!props.connectionId || props.database == null) return [];
    const objectKinds = completionObjectKindsForContext(completionContext);
    if (props.databaseType === "oceanbase-oracle") {
      const parts = (completionContext.qualifierParts ?? completionContext.qualifier?.split(".") ?? []).map((part, index) => (completionContext.qualifierQuoted?.[index] ? part.replaceAll('""', '"') : part.toUpperCase()));
      const list = (schema: string | undefined, parentName?: string, globalSearch = false) =>
        connectionStore.listCompletionObjects(props.connectionId!, scope.database, completionContext.prefix, MAX_COMPLETION_TABLES, schema, parentName, globalSearch, scope.schema, objectKinds, !!completionContext.prefixQuoted, onRemote);
      if (parts.length === 0) return list(scope.schema, undefined, true);
      if (parts.length === 2) {
        let packageMembers: SqlCompletionObject[] = [];
        try {
          packageMembers = await list(parts[0], parts[1]);
        } catch (error) {
          if (/Package is not visible:/i.test(String(error)) && objectKinds.includes("sequence")) {
            const schemaObjects = await list(parts[0]);
            return schemaObjects.filter((obj) => obj.type === "sequence");
          }
          throw error;
        }
        if (packageMembers.length > 0) return packageMembers;
        if (objectKinds.includes("sequence")) {
          const schemaObjects = await list(parts[0]);
          return schemaObjects.filter((obj) => obj.type === "sequence");
        }
        return [];
      }
      if (parts.length > 2) return [];
      // One qualifier can name a schema or a package in the current schema.
      const groups = await Promise.allSettled([list(parts[0]), list(scope.schema, parts[0]), ...(objectKinds.includes("sequence") && scope.schema && normalizeIdentifierPart(scope.schema) !== normalizeIdentifierPart(parts[0]) ? [list(scope.schema)] : [])]);
      if (groups.every((g) => g.status === "rejected")) throw groups[0].status === "rejected" ? groups[0].reason : undefined;
      let objects: SqlCompletionObject[] = [];
      for (const group of groups) {
        if (group.status === "fulfilled") objects = mergeCompletionObjects(objects, group.value);
        else if (!/Package is not visible:/.test(String(group.reason)) && !/^(?:Error: )?(?:OceanBase agent does not support filtered routine completion(?:; update the agent)?|(?:unknown method|method not found)(?::?\s+completion_assistant_search)?)$/i.test(String(group.reason))) throw group.reason;
      }
      return objects;
    }
    if (!usesPackageAwareRoutineCompletion()) {
      const target = routineCompletionTargetForContext(completionContext, scope);
      return connectionStore.listCompletionObjects(props.connectionId, target.database, target.mask, MAX_COMPLETION_TABLES, target.schema, undefined, false, scope.schema, objectKinds, undefined, onRemote);
    }
    const groups = await Promise.all(
      oracleRoutineCompletionTargets(completionContext).map((target) => connectionStore.listCompletionObjects(props.connectionId!, scope.database, completionContext.prefix, MAX_COMPLETION_TABLES, target.schema, target.parentName, target.globalSearch, scope.schema, objectKinds, undefined, onRemote)),
    );
    return groups.reduce((objects, group) => mergeCompletionObjects(objects, group), [] as SqlCompletionObject[]);
  }

  function completionObjectKindsForContext(completionContext: ReturnType<typeof getSqlCompletionContext>): CompletionAssistantObjectKind[] {
    if (completionContext.contextKind === "exec") return ["procedure"];
    const allowSequences = settingsStore.editorSettings.sequenceCompletionEnabled;
    if (allowSequences && isSequenceCompletionDatabase(props.databaseType)) {
      if (completionContext.suggestColumns && completionContext.referencedTables.length > 0 && !completionContext.qualifier) {
        return ["function", "sequence"];
      }
      return ["routine", "sequence"];
    }
    if (completionContext.suggestColumns && completionContext.referencedTables.length > 0 && !completionContext.qualifier) return ["function"];
    return ["routine"];
  }

  async function loadProcedureSignatures(call: NonNullable<ReturnType<typeof getSqlProcedureCall>>, source: string): Promise<string[] | null> {
    if (!props.connectionId || props.database == null || !connectionStore.connectedIds.has(props.connectionId)) return null;
    const scope = { database: props.database, schema: props.schema, catalog: props.catalog };
    const context: SqlCompletionContext = {
      ...getSqlCompletionContext(source, call.nameEnd, sqlCompletionDialectOptions()),
      contextKind: "exec",
      prefix: call.prefix,
      prefixQuoted: call.prefixQuoted,
      qualifier: call.qualifierParts.join(".") || undefined,
      qualifierParts: call.qualifierParts,
      qualifierQuoted: call.qualifierQuoted,
    };
    const objects = usesLocalOnlyCompletionMetadata() ? lookupLocalCompletionObjectsForContext(context, scope) : await listCompletionObjectsForContext(context, scope);
    const matches = objects.filter((object) => object.type === "procedure" && (call.prefixQuoted ? object.name === call.prefix : object.name.toLowerCase() === call.prefix.toLowerCase()));
    const owners = new Set(matches.map(({ schema, parentName, parentSchema }) => JSON.stringify([schema, parentName, parentSchema])));
    if (owners.size > 1) return [];
    return [...new Set(matches.flatMap((object) => (object.signature?.trim() ? [object.signature.trim()] : [])))];
  }

  function insertCompletionTable(context: ReturnType<typeof getSqlCompletionContext>) {
    return { name: context.insertTable!, database: context.insertDatabase, schema: context.insertSchema, nameQuoted: context.insertTableQuoted, schemaQuoted: context.insertSchemaQuoted };
  }

  function insertCompletionMetadataTarget(table: ReturnType<typeof insertCompletionTable>, scope: CompletionMetadataScope) {
    if (props.databaseType === "oceanbase-oracle" || props.databaseType === "postgres") return completionMetadataTarget(table, scope)!;
    return { database: (supportsDatabaseSchemaQualifierCompletion() ? table.database : undefined) ?? scope.database, schema: table.schema ?? scope.schema, catalog: props.catalog };
  }

  async function performAsyncCompletionWithResult(epoch: number, completionContext: ReturnType<typeof getSqlCompletionContext>, fullDoc: string, position: number, scope: CompletionMetadataScope, localSchema: SqlLocalSchemaOverlay, onRemote: CompletionRemoteObserver) {
    const localOnlyMetadata = usesLocalOnlyCompletionMetadata();
    const onDemandOnlyColumns = usesOnDemandOnlyCompletionColumns();
    // Handle INSERT column list: fetch columns for the target table
    let insertColumnsByTable = new Map<string, SqlCompletionColumn[]>();
    if (completionContext.insertTable && !localSchemaIncludesReference(localSchema, insertCompletionTable(completionContext), scope)) {
      try {
        const insertTable = insertCompletionTable(completionContext);
        const target = insertCompletionMetadataTarget(insertTable, scope);
        const insertCols = await listCompletionColumnsForEditor(props.connectionId!, target.database, insertTable.name, target.schema, target.catalog, insertTable, undefined, onRemote, scope);
        if (epoch !== completionEpoch) return null;
        if (insertCols.length > 0) {
          const insertKey = completionCacheKey(insertTable, scope);
          insertColumnsByTable.set(insertKey, insertCols);
        }
      } catch {
        // ignore
      }
    }

    let databaseNames = localCompletionDatabaseNames(completionContext);
    let currentDatabaseSchemaNames = localCompletionSchemasForDatabaseDisambiguation(completionContext, databaseNames, scope);
    const mayCompleteDatabaseSchema = mayCompleteDatabaseSchemaQualifier(completionContext);
    if (!localOnlyMetadata && supportsDatabaseNameCompletion(props.databaseType) && completionContext.suggestTables && !completionContext.insertTable && (!completionContext.qualifier || mayCompleteDatabaseSchema)) {
      const [databasesResult, schemasResult] = await Promise.allSettled([
        connectionStore.listCompletionDatabases(props.connectionId!, onRemote),
        mayCompleteDatabaseSchema ? connectionStore.listCompletionSchemas(props.connectionId!, scope.database, onRemote) : Promise.resolve(currentDatabaseSchemaNames),
      ]);
      databaseNames = databasesResult.status === "fulfilled" ? databasesResult.value : [];
      if (schemasResult.status === "fulfilled") currentDatabaseSchemaNames = mergeSqlCompletionQualifierNames(scope.schema ? [scope.schema] : [], schemasResult.value);
      if (epoch !== completionEpoch) return null;
    }
    const { schemaLookupDatabase, shouldLoadTables, tableLookupTarget, oracleScope, lookupSchema, globalTableSearch } = resolveCompletionTableScope(completionContext, scope, databaseNames, currentDatabaseSchemaNames);
    const tableNameCompletion = isTableNameCompletionContext(completionContext);
    let tables = schemaLookupDatabase
      ? []
      : shouldLoadTables
        ? localOnlyMetadata
          ? connectionStore.lookupLocalCompletionTables(props.connectionId!, tableLookupTarget.database, tableLookupTarget.filter, MAX_COMPLETION_TABLES, lookupSchema, props.catalog, oracleScope)
          : await listCompletionTablesWithLatencyBudget(props.connectionId!, tableLookupTarget.database, tableLookupTarget.filter, MAX_COMPLETION_TABLES, lookupSchema, globalTableSearch, props.catalog, scope.schema, oracleScope, false, onRemote)
        : completionMetadata.cachedTables;
    if (epoch !== completionEpoch) return null;
    let crossSchemaFallback = false;
    if (tableNameCompletion && shouldLoadTables && !localOnlyMetadata && tableLookupTarget.filter) {
      const { database, filter, schema } = tableLookupTarget;
      const cached = connectionStore.lookupLocalCompletionTables(props.connectionId!, database, filter, MAX_COMPLETION_TABLES, globalTableSearch ? undefined : lookupSchema, props.catalog, oracleScope);
      tables = mergeCompletionTables(
        cached.map((table) => ({ ...table, database: table.database ?? database, catalog: table.catalog ?? props.catalog })),
        tables,
      );
      // 已明确指定 schema 时不能放宽范围；跨 schema 兜底必须等到当前前缀的远端结果
      if (!oracleScope && schema && !globalTableSearch && !completionContext.qualifier && !props.catalog && isSchemaAware(props.databaseType) && !tables.some((table) => matchesTableSearch(table, filter, settingsStore.editorSettings.completionMatchMode))) {
        tables = await listCompletionTablesWithLatencyBudget(props.connectionId!, database, filter, MAX_COMPLETION_TABLES, undefined, true, props.catalog, scope.schema, undefined, false, onRemote);
        crossSchemaFallback = true;
      }
    }
    // Resolve owner names and PUBLIC synonyms together across both sources.
    if (oracleScope) tables = oracleCompletionTablesForScope(tables, oracleScope);
    if (localOnlyMetadata && tables.length === 0 && supportsDatabaseSchemaQualifierCompletion() && (completionContext.qualifierParts?.length ?? 0) >= 2 && allowsOnDemandQualifiedTableCompletion(completionContext.prefix)) {
      tables = await listCompletionTablesWithLatencyBudget(props.connectionId!, tableLookupTarget.database, tableLookupTarget.filter, PRESTO_ON_DEMAND_TABLE_COMPLETION_LIMIT, tableLookupTarget.schema, false, props.catalog, scope.schema, undefined, false, onRemote);
    }
    if (epoch !== completionEpoch) return null;

    const shouldLoadObjects = shouldLoadCompletionObjects(completionContext);
    const completionObjectScope = routineCompletionScopeForContext(completionContext, scope);
    const scopedCachedCompletionObjects = completionObjectsForScope(completionObjectScope);
    let completionObjects = shouldLoadObjects ? (localOnlyMetadata ? lookupLocalCompletionObjectsForContext(completionContext, scope) : await listCompletionObjectsForContext(completionContext, scope, onRemote)) : scopedCachedCompletionObjects;
    if (epoch !== completionEpoch) return null;

    // With no selected schema, only the targeted server lookup can resolve a
    // one-part package qualifier. The shared local index spans other owners.
    let resolvedRoutineSchema = scope.schema;
    const qualifierParts = completionContext.qualifierParts ?? completionContext.qualifier?.split(".") ?? [];
    if (props.databaseType === "oceanbase-oracle" && !resolvedRoutineSchema && shouldLoadObjects && !localOnlyMetadata && qualifierParts.length === 1) {
      const packageName = completionContext.qualifierQuoted?.[0] ? qualifierParts[0]!.replaceAll('""', '"') : qualifierParts[0]!.toUpperCase();
      const owners = new Set(
        completionObjects
          .filter((object) => object.parentName === packageName)
          .map((object) => object.parentSchema ?? object.schema)
          .filter(Boolean),
      );
      if (owners.size === 1) resolvedRoutineSchema = owners.values().next().value;
    }

    if (shouldLoadObjects && !props.catalog && !isOracleCompletionDatabase(props.databaseType) && !localOnlyMetadata && completionContext.qualifier && completionObjects.length === 0) {
      const target = routineCompletionTargetForContext(completionContext, scope);
      const schemaObjects = await connectionStore.listCompletionObjects(props.connectionId!, target.database, target.mask, MAX_COMPLETION_TABLES, target.schema, undefined, false, scope.schema, undefined, undefined, onRemote);
      if (schemaObjects.length > 0) {
        completionObjects = schemaObjects;
      }
      if (epoch !== completionEpoch) return null;
    }
    if (shouldLoadObjects && completionObjects.length) completionMetadata.cachedCompletionObjectsByScope.set(completionObjectScopeKey(completionObjectScope), mergeCompletionObjects(completionObjectsForScope(completionObjectScope), completionObjects));

    // Fetch schemas for schema completion
    let schemaNames: string[] = [];
    if (completionContext.suggestTables && !completionContext.insertTable && (schemaLookupDatabase || !completionContext.qualifier)) {
      const database = schemaLookupDatabase ?? scope.database;
      if (localOnlyMetadata) {
        const schemas = connectionStore.lookupLocalCompletionSchemas(props.connectionId!, database, completionContext.prefix, MAX_COMPLETION_TABLES);
        schemaNames = schemaLookupDatabase ? schemas : mergeSqlCompletionQualifierNames(schemas, databaseNames);
      } else {
        try {
          const schemas = await connectionStore.listCompletionSchemas(props.connectionId!, database, onRemote);
          schemaNames = schemaLookupDatabase ? schemas : mergeSqlCompletionQualifierNames(schemas, databaseNames);
          if (epoch !== completionEpoch) return null;
        } catch {
          schemaNames = schemaLookupDatabase ? [] : databaseNames;
        }
      }
    }

    // If qualifier didn't match any table names, try it as a schema name
    let qualifierIsSchema = false;
    if (
      completionContext.qualifier &&
      (!tableNameCompletion || localOnlyMetadata) &&
      !schemaLookupDatabase &&
      !tableLookupTarget.qualifierDatabase &&
      !isReferencedTableQualifier(completionContext) &&
      tables.length === 0 &&
      (completionContext.suggestTables || completionContext.exclusiveColumnSuggestions)
    ) {
      const schema = oracleScope?.schema ?? (props.databaseType === "postgres" && !completionContext.qualifierQuoted?.[0] ? completionContext.qualifier.toLowerCase() : completionContext.qualifier);
      let schemaTables = connectionStore.lookupLocalCompletionTables(props.connectionId!, scope.database, completionContext.prefix, MAX_COMPLETION_TABLES, schema, props.catalog, oracleScope);
      if (!localOnlyMetadata) {
        schemaTables = await listCompletionTablesWithLatencyBudget(props.connectionId!, scope.database, completionContext.prefix, MAX_COMPLETION_TABLES, schema, false, props.catalog, scope.schema, oracleScope, false, onRemote);
      } else if (schemaTables.length === 0 && allowsOnDemandQualifiedTableCompletion(completionContext.prefix)) {
        schemaTables = await listCompletionTablesWithLatencyBudget(props.connectionId!, scope.database, completionContext.prefix, PRESTO_ON_DEMAND_TABLE_COMPLETION_LIMIT, schema, false, props.catalog, scope.schema, oracleScope, false, onRemote);
      }
      if (oracleScope) schemaTables = oracleCompletionTablesForScope(schemaTables, oracleScope);
      if (schemaTables.length > 0) {
        tables = schemaTables;
        qualifierIsSchema = true;
      }
      if (epoch !== completionEpoch) return null;
    }

    // Collect referenced tables — enrich with schema from filtered table lookup
    const oracle = isOracleCompletionDatabase(props.databaseType);
    let refs = completionContext.referencedTables.map((rt) => {
      if (oracle) return rt;
      if (!rt.schema && (props.databaseType !== "postgres" || scope.schema)) {
        const cached = findCachedTableForUnqualifiedRef(tables, rt, scope.schema, rt.database ?? scope.database);
        if (cached && cached.schema) {
          return withResolvedSchema(rt, cached.schema);
        }
      }
      return rt;
    });
    const unresolvedRefs = oracle ? [] : refs.filter((rt) => !rt.schema && !rt.columns && !isVirtualCompletionTableReference(rt));
    if (!localOnlyMetadata && !tableNameCompletion && unresolvedRefs.length > 0) {
      const lookupGroups = await Promise.all(
        unresolvedRefs.map((rt) => {
          const target = completionMetadataTarget(rt, scope);
          return connectionStore.listCompletionTables(props.connectionId!, target?.database ?? scope.database, rt.name, 20, target?.schema ?? scope.schema, false, scope.schema, target?.catalog ?? props.catalog, { onRemote });
        }),
      );
      if (epoch !== completionEpoch) return null;
      const lookupTables = lookupGroups.flat();
      refs = refs.map((rt) => {
        if (rt.schema || rt.columns) return rt;
        const matched = findCachedTableForUnqualifiedRef(lookupTables, rt, props.databaseType === "postgres" ? scope.schema : undefined);
        return matched?.schema ? withResolvedSchema(rt, matched.schema) : rt;
      });
    }

    // Keep the physical search_path result for matching columns to SQL aliases.
    const resolvedReferences = props.databaseType === "postgres" ? refs.slice() : completionContext.referencedTables;
    // If no referenced tables but qualifier exists, infer table from tables list
    if (refs.length === 0 && completionContext.qualifier) {
      const q = completionContext.qualifier.toLowerCase();
      const matched = props.databaseType === "postgres" ? tables.filter((t) => t.name === (completionContext.qualifierQuoted?.[0] ? completionContext.qualifier : q)) : tables.filter((t) => t.name.toLowerCase() === q || t.name.toLowerCase().endsWith("." + q));
      refs = matched.map((t) => ({ name: t.name, schema: t.schema }));
    }

    const qualifiedColumnTarget = completionQualifiedTableTarget(completionContext);
    if (qualifiedColumnTarget && !refs.some((ref) => completionTablesMatch(ref, qualifiedColumnTarget))) {
      refs.push(qualifiedColumnTarget);
    }

    // Populate CTE columns from parsed definitions
    const cteDefs = analyzedCtes?.sql === fullDoc ? analyzedCtes.definitions : extractCteDefinitions(fullDoc, props.databaseType);
    for (const refTable of refs) {
      if (refTable.columns) continue;
      const cteDef = cteDefs.find((c) => c.name.toLowerCase() === refTable.name.toLowerCase());
      if (cteDef) {
        refTable.columns = cteDef.columns;
      }
    }

    const shouldFetchColumnsForCompletion = !tableNameCompletion && (!onDemandOnlyColumns || completionContext.joinContinuation || completionContext.suggestColumns || completionContext.exclusiveColumnSuggestions || !!completionContext.insertTable);
    const hasQualifiedColumnPrefix = (props.databaseType === "postgres" || props.databaseType === "mysql") && completionContext.qualifier && completionContext.prefix.length >= 2 && isReferencedTableQualifier(completionContext);
    const columnRefs = hasQualifiedColumnPrefix ? refs.filter((refTable) => matchesTableQualifier(refTable, completionContext) || (!!qualifiedColumnTarget && completionTablesMatch(refTable, qualifiedColumnTarget))) : refs.slice(0, 4);
    if (shouldFetchColumnsForCompletion) {
      await Promise.all(
        columnRefs.map(async (refTable) => {
          if (localSchemaIncludesReference(localSchema, refTable, scope)) return;
          if (isVirtualCompletionTableReference(refTable)) return;
          if (refTable.columns && refTable.columns.length > 0) return;
          const cacheKey = completionCacheKey(refTable, scope);
          const prefixCompletion = hasQualifiedColumnPrefix ? completionContext.prefix : undefined;
          const prefixCacheKey = prefixCompletion ? completionPrefixCacheKey(refTable, scope, prefixCompletion) : undefined;
          if (prefixCompletion ? lookupCachedPrefixColumns(refTable, scope, prefixCompletion) : getCachedColumnsForTable(refTable, scope)) return;
          try {
            const target = completionMetadataTarget(refTable, scope);
            if (!target) return;
            const columns = await listCompletionColumnsForEditor(props.connectionId!, target.database, refTable.name, target.schema, target.catalog, refTable, prefixCompletion, onRemote, scope);
            if (epoch !== completionEpoch) return;
            if (columns.length === 0) return;
            if (prefixCacheKey) cachePrefixColumns(prefixCacheKey, columns);
            else completionMetadata.cachedColumnsByTable.set(cacheKey, columns);
          } catch (e) {
            console.error(`[DBX] Failed to load columns for ${cacheKey}:`, e);
          }
        }),
      );
    }
    if (epoch !== completionEpoch) return null;

    if (!tableNameCompletion && completionContext.suggestJoinConditions && refs.length > 0) {
      const physicalTables = refs.filter((table) => !("columns" in table) || !table.columns || table.columns.length === 0);
      await ensureForeignKeysForTables(physicalTables, scope, () => epoch === completionEpoch);
      if (epoch !== completionEpoch) return null;
    }

    // Build columnsByTable — from cache or CTE definitions
    const columnsByTable = new Map<string, SqlCompletionColumn[]>();
    const foreignKeysByTable = new Map<string, SqlCompletionForeignKey[]>();
    if (insertColumnsByTable.size > 0) {
      for (const [key, cols] of insertColumnsByTable.entries()) {
        columnsByTable.set(key, cols);
      }
    } else {
      for (const refTable of refs) {
        if (localSchemaIncludesReference(localSchema, refTable, scope)) continue;
        if (hasQualifiedColumnPrefix && !columnRefs.includes(refTable)) continue;
        if (refTable.columns && refTable.columns.length > 0) {
          const key = refTable.name;
          columnsByTable.set(
            key,
            refTable.columns.map((name) => ({
              name,
              table: refTable.name,
              dataType: undefined,
            })),
          );
          continue;
        }
        const cacheKey = completionCacheKey(refTable, scope);
        const prefixCompletion =
          (props.databaseType === "postgres" || props.databaseType === "mysql") && completionContext.qualifier && completionContext.prefix.length >= 2 && isReferencedTableQualifier(completionContext) && matchesTableQualifier(refTable, completionContext) ? completionContext.prefix : undefined;
        const cached = (prefixCompletion ? lookupCachedPrefixColumns(refTable, scope, prefixCompletion) : undefined) ?? getCachedColumnsForTable(refTable, scope);
        if (cached) {
          columnsByTable.set(cacheKey, cached);
        }
        const cachedForeignKeys = localForeignKeysForTable(refTable, scope, cacheKey);
        if (cachedForeignKeys) {
          foreignKeysByTable.set(cacheKey, cachedForeignKeys);
        }
      }
    }

    const effectiveContext = qualifierIsSchema
      ? {
          ...completionContext,
          qualifier: undefined,
          suggestTables: true,
          suggestColumns: false,
          exclusiveColumnSuggestions: false,
        }
      : { ...completionContext, referencedTables: resolvedReferences };

    tables = mergeLocalSchemaTables(tables, localSchema, completionContext, lookupSchema);
    mergeLocalSchemaColumns(columnsByTable, localSchema, effectiveContext, scope);
    const items = buildSqlCompletionItemsFromContext(effectiveContext, {
      tables,
      objects: completionObjects,
      columnsByTable,
      // Reverse JOIN suggestions need the candidate table's cached constraints,
      // even when that table has not been typed into the query yet.
      foreignKeysByTable: oracle && tableNameCompletion ? completionMetadata.cachedForeignKeysByTable : foreignKeysByTable,
      schemas: schemaNames,
      translations: completionTranslations.value,
      snippets: activeEditorSnippets(),
      dialect: props.dialect,
      databaseType: snippetDatabaseType.value,
      driverProfile: sqlDriverProfile.value,
      currentSchema: resolvedRoutineSchema,
      keywordCase: settingsStore.editorSettings.sqlFormatter.keywordCase,
      functionCase: settingsStore.editorSettings.sqlFormatter.functionCase,
      identifierCase: settingsStore.editorSettings.sqlFormatter.identifierCase,
      autoAliasTables: settingsStore.editorSettings.autoAliasTables,
      preferredTableAlias: settingsStore.editorSettings.preferredTableAlias,
      qualifyColumnCompletions: settingsStore.editorSettings.qualifyColumnCompletions,
      tableCompletionSchemaQualification: tableSchemaQualification(completionContext, scope, crossSchemaFallback),
      quoteIdentifiers: settingsStore.editorSettings.generateSqlQuoteIdentifiers,
      functionCompletionIncludeParams: settingsStore.editorSettings.functionCompletionIncludeParams,
      sequenceCompletionEnabled: settingsStore.editorSettings.sequenceCompletionEnabled,
      snippetSingleLine: settingsStore.editorSettings.snippetCompletionSingleLine,
      completionMatchMode: settingsStore.editorSettings.completionMatchMode,
    });

    return buildSqlCompletionResult(items, completionContext, fullDoc, position, scope);
  }

  function matchesTableQualifier(table: SqlCompletionReferencedTable, context: SqlCompletionContext): boolean {
    if (!context.qualifier) return false;
    if (props.databaseType === "postgres") return postgresCompletionQualifierMatches(table, context.qualifier, context.qualifierQuoted?.[0]);
    const qualifier = context.qualifier.toLowerCase();
    return table.alias?.toLowerCase() === qualifier || table.name.toLowerCase() === qualifier;
  }

  function isReferencedTableQualifier(completionContext: ReturnType<typeof getSqlCompletionContext>): boolean {
    if (!completionContext.qualifier) return false;
    const qualifiedColumnTarget = completionQualifiedTableTarget(completionContext);
    return completionContext.referencedTables.some((table) => matchesTableQualifier(table, completionContext) || (!!qualifiedColumnTarget && completionTablesMatch(table, qualifiedColumnTarget)));
  }

  function isTableNameCompletionContext(completionContext: ReturnType<typeof getSqlCompletionContext>): boolean {
    return completionContext.suggestTables || completionContext.exclusiveTableSuggestions;
  }

  function refreshActiveSqlCompletion(epoch: number) {
    const session = metadataSession;
    if (!session || epoch !== session.epoch || !isCurrentMetadataSession(session)) return;
    session.refreshPending = true;
    queueMicrotask(() => flushMetadataRefresh(session));
  }

  return {
    triggerSqlCompletion,
    markCompletionAccepted,
    shouldTriggerSqlCompletionForPosition,
    provideSqlCompletions,
    exactSqlSnippet,
    metadataLoading,
    syncMetadataCompletion,
    getProcedureCall: (source: string, truncatedPrefix: boolean) => getSqlProcedureCall(source, sqlCompletionDialectOptions(), truncatedPrefix),
    loadProcedureSignatures,
    consumeSqlCompletionAutoStartSuppression,
    scheduleDeferredCompletionTrigger,
    clearDeferredCompletionTrigger,
    invalidateRequests() {
      clearDeferredCompletionTrigger();
      clearMetadataSession();
      whitespaceOnlyInputDoc = null;
      confirmedKeywordDoc = null;
      completionEpoch++;
      cancelEditorSqlCompletionAnalysis();
    },
    get activeOrigin() {
      return activeCompletionOrigin;
    },
    set activeOrigin(origin: SqlCompletionTriggerOrigin | null) {
      activeCompletionOrigin = origin;
    },
    get suppressAutoStartUntil() {
      return suppressNextSqlCompletionAutoStartUntil;
    },
    set suppressAutoStartUntil(until: number) {
      suppressNextSqlCompletionAutoStartUntil = until;
    },
  };
}
