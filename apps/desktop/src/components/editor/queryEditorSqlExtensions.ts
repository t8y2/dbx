import { sqlDocumentText } from "@/lib/editor/sqlDocumentText";
import type { CompletionContext } from "@codemirror/autocomplete";
import { syntaxParserRunning, syntaxTreeAvailable } from "@codemirror/language";
import { type QueryCompletionOption } from "./useQueryEditorBatchSelection";
import { firstStatementStartingAfter, type SqlTextRange } from "@/lib/sql/sqlStatementRanges";
import { executableStatementRangeCacheForDoc, statementGutterCodeBlockAt, statementGutterStartIndexHasStartAt } from "@/lib/sql/executableStatementRangeCache";
import { createCodeBlockDecorationsExtension } from "@/lib/editor/codemirrorCodeBlockDecorations";
import { createDeferredEditorTask } from "@/lib/editor/deferredEditorTask";
import { currentStatementFrameRangeTo } from "@/lib/sql/currentStatementFrame";
import { expandToBoundedSqlStatementWindow } from "@/lib/sql/insertValueHints";
import { createSqlSignatureTooltipDom } from "@/lib/editor/sqlSignatureTooltip";
import { buildSqlProcedureSignatureHelp, getSqlFunctionSignatureHelp } from "@/lib/sql/sqlCompletion";
import { shellLineCommentTheme, sqlSemanticHighlightTheme } from "@/lib/editor/editorThemes";
import { createStatementGutterMarkerDom, type StatementGutterMarkerKind } from "@/lib/editor/codemirrorStatementGutter";
import { compareSqlCompletions } from "@/lib/editor/sqlCompletionPresentation";
import { createSnippetMenuState } from "@/lib/editor/queryEditorSnippetMenu";
import { currentStatementFrameLayer } from "@/lib/editor/codemirrorCurrentStatementFrameLayer";
import { createSqlAliasHighlights } from "@/lib/editor/codemirrorSqlAliasHighlights";
import { createSqlAliasRenameHighlightExtension } from "@/lib/editor/codemirrorSqlAliasRename";
import { createSqlFunctionHighlight } from "@/lib/editor/codemirrorSqlFunctionHighlight";
import { elasticsearchLanguage } from "@/lib/elasticsearch/elasticsearchLanguage";
import { createDbxCodeMirrorSqlDialect, sqlRegionDialectSpec, supportsQueryEditorSqlLanguage } from "@/lib/editor/codemirrorSqlDialect";
import { createLargeDocumentSqlLanguage } from "@/lib/editor/codemirrorLargeDocumentSqlLanguage";
import { createSqlWindowTreeParser } from "@/lib/editor/codemirrorSqlWindowTree";
import { sqlRegionDialect } from "@/lib/editor/sqlRegionFoldRanges";
import { graphQueryLanguage, isGraphQueryDatabase } from "@/lib/graph/graphQueryLanguage";
import { getGraphFunctionSignatureHelp } from "@/lib/graph/graphSignatureHelp";
import { sqlSemanticHighlightSpansForSyntaxTree } from "@/lib/editor/codemirrorSqlSemanticHighlight";
import type { SqlSemanticHighlightSpan, SqlSemanticHighlightTokenKind } from "@/lib/sql/semantic/types";
import { queryEditorCommentTokens, queryEditorLineCommentToken, queryEditorWordLanguageData } from "@/lib/editor/queryEditorLineComment";
import { queryEditorStatementDatabaseType } from "@/lib/mongo/mongoSql";
import { createShellLineCommentHighlight } from "@/lib/editor/codemirrorShellLineCommentHighlight";
import type { StatementExecutionMarker } from "@/lib/tabs/tabPresentation";
import { resolveSqlDialectId } from "@/lib/sql/semantic/dialect";
import type { DatabaseType } from "@/types/database";
import type { ComputedRef } from "vue";
import type { EditorView as EditorViewType, Tooltip, ViewUpdate } from "@codemirror/view";
import type { Composer } from "vue-i18n";
import { DEFAULT_EDITOR_SETTINGS, type useSettingsStore } from "@/stores/settingsStore";
import type { QueryEditorProps } from "./queryEditorTypes";
import type { QueryEditorCodeMirrorRuntime, QueryEditorCodeMirrorModules } from "./queryEditorCodeMirrorRuntime";
import type { useQueryEditorDiagnostics } from "./useQueryEditorDiagnostics";
import type { SqlCompletionAsyncLoadingKind, useQueryEditorCompletion } from "./useQueryEditorCompletion";
import type { useQueryEditorBatchSelection } from "./useQueryEditorBatchSelection";
import type { useQueryEditorStatementBoundaries } from "./useQueryEditorStatementBoundaries";
import type { ExecutableStatementRangeCache } from "@/lib/sql/executableStatementRangeCache";
import type { SqlParameterOptions } from "@/lib/sql/sqlParameters";

interface QueryEditorSqlExtensionsOptions {
  props: Readonly<QueryEditorProps>;
  runtime: QueryEditorCodeMirrorRuntime;
  modules: QueryEditorCodeMirrorModules;
  settingsStore: ReturnType<typeof useSettingsStore>;
  t: Composer["t"];
  sqlBehaviorDialect: () => QueryEditorProps["dialect"];
  sqlDriverProfile: ComputedRef<string | undefined>;
  sqlFunctionDatabaseType?: () => DatabaseType | undefined;
  sqlSyntaxDialect?: () => QueryEditorProps["syntaxDialect"];
  sqlStatementParameterOptions: () => SqlParameterOptions;
  queryEditorSelectionLanguage: () => "sql" | "text";
  cache: { value: ExecutableStatementRangeCache | null };
  completion: ReturnType<typeof useQueryEditorCompletion>;
  batchSelection: ReturnType<typeof useQueryEditorBatchSelection>;
  diagnostics: Pick<ReturnType<typeof useQueryEditorDiagnostics>, "sqlErrorDecorationRange" | "sqlSemanticDecorationRanges">;
  statementBoundaries: ReturnType<typeof useQueryEditorStatementBoundaries>;
  currentExecutableStatementRange: (view: EditorViewType) => SqlTextRange | null;
  executeSqlStatementFromGutter: (view: EditorViewType, line: { from: number; to: number }, event: Event) => boolean;
  signatureHelpWindowChars: number;
  boundedAnalysisEnabled: () => boolean;
  /** False once the document is too large for the full Lezer grammar; a lighter stream tokenizer takes over. */
  syntaxParsingEnabled: () => boolean;
}

let completionTooltipInstanceSeq = 0;

export function configureQueryEditorSqlExtensions(options: QueryEditorSqlExtensionsOptions) {
  const {
    props,
    runtime: codeMirrorRuntime,
    settingsStore,
    t,
    sqlBehaviorDialect,
    sqlDriverProfile,
    sqlStatementParameterOptions,
    queryEditorSelectionLanguage,
    cache,
    batchSelection,
    currentExecutableStatementRange,
    executeSqlStatementFromGutter,
    boundedAnalysisEnabled,
    syntaxParsingEnabled,
  } = options;
  const { EditorView, Decoration, StateField, StateEffect, GutterMarker, RangeSet, lineNumberMarkers, gutter, showTooltip, autocompletion, ViewPlugin, highlightingFor, syntaxTree, langSql, Prec, EditorState, ensureSyntaxTree, layer, RectangleMarker } = options.modules;
  const { provideSqlCompletions } = options.completion;
  const { renderBatchColumnSelectionActionMarker, renderBatchColumnSelectionCheckbox } = batchSelection;
  const { sqlErrorDecorationRange, sqlSemanticDecorationRanges } = options.diagnostics;
  const { statementBoundariesForState } = options.statementBoundaries;
  const SQL_SIGNATURE_HELP_WINDOW_CHARS = options.signatureHelpWindowChars;

  const diagnosticTheme = EditorView.baseTheme({
    ".cm-sql-error.cm-sql-error.cm-sql-error, .cm-sql-error.cm-sql-error.cm-sql-error *": {
      color: "var(--dbx-editor-diagnostic-error, var(--dbx-sql-unknown-object-color, #e5484d)) !important",
    },
    ".cm-sql-error": {
      textDecoration: "underline wavy var(--dbx-editor-diagnostic-error, var(--destructive))",
      textUnderlineOffset: "3px",
    },
    ".cm-sql-semantic-warning": {
      textDecoration: "underline wavy var(--dbx-editor-diagnostic-warning, var(--warning))",
      textUnderlineOffset: "3px",
    },
  });

  codeMirrorRuntime.buildSqlDiagnosticExtension = () => {
    const diagnosticEffect = codeMirrorRuntime.setSqlDiagnosticsEffect;
    const buildDecorations = (state: import("@codemirror/state").EditorState) => {
      const errorDecorations = sqlErrorDecorationRange(state).map((range) =>
        Decoration.mark({
          class: "cm-sql-error",
          attributes: { title: range.message },
        }).range(range.from, range.to),
      );
      const semanticDecorations = sqlSemanticDecorationRanges(state).map((range) =>
        Decoration.mark({
          class: range.severity === "error" ? "cm-sql-error" : "cm-sql-semantic-warning",
          attributes: { title: range.message },
        }).range(range.from, range.to),
      );
      return Decoration.set([...errorDecorations, ...semanticDecorations], true);
    };

    const field = StateField.define({
      create: buildDecorations,
      update(value, transaction) {
        const diagnosticsChanged = !!diagnosticEffect && transaction.effects.some((effect) => effect.is(diagnosticEffect));
        if (diagnosticsChanged) return buildDecorations(transaction.state);
        if (transaction.docChanged) return Decoration.set([]);
        return value;
      },
      provide: (field) => EditorView.decorations.from(field),
    });

    return [field, diagnosticTheme];
  };

  codeMirrorRuntime.setPreviewRangeEffect = StateEffect.define<{
    from: number;
    to: number;
  } | null>();

  codeMirrorRuntime.buildPreviewRangeExtension = () => {
    const effectType = codeMirrorRuntime.setPreviewRangeEffect!;
    const field = StateField.define({
      create() {
        return Decoration.none;
      },
      update(decorations, transaction) {
        for (const effect of transaction.effects) {
          if (effect.is(effectType)) {
            const range = effect.value;
            if (!range) return Decoration.none;
            return Decoration.set([Decoration.mark({ class: "cm-db-execution-preview" }).range(range.from, range.to)]);
          }
        }
        if (transaction.docChanged || transaction.selection) return Decoration.none;
        return decorations;
      },
      provide: (f) => EditorView.decorations.from(f),
    });
    return field;
  };

  class ResultSourceLineNumberMarker extends GutterMarker {
    elementClass = "cm-db-result-source-line-number";
  }

  const resultSourceLineNumberMarker = new ResultSourceLineNumberMarker();

  codeMirrorRuntime.setResultSourceRangeEffect = StateEffect.define<{
    from: number;
    to: number;
  } | null>();

  codeMirrorRuntime.buildResultSourceRangeExtension = () => {
    const effectType = codeMirrorRuntime.setResultSourceRangeEffect!;
    const markersForRange = (state: import("@codemirror/state").EditorState, range: { from: number; to: number }) => {
      const from = Math.max(0, Math.min(range.from, state.doc.length));
      const to = Math.max(from, Math.min(range.to, state.doc.length));
      const startLine = state.doc.lineAt(from);
      const endLine = state.doc.lineAt(Math.max(from, to - 1));
      const markers = Array.from({ length: endLine.number - startLine.number + 1 }, (_, index) => resultSourceLineNumberMarker.range(state.doc.line(startLine.number + index).from));
      return RangeSet.of(markers);
    };

    const field = StateField.define({
      create() {
        return RangeSet.empty;
      },
      update(markers, transaction) {
        for (const effect of transaction.effects) {
          if (effect.is(effectType)) {
            return effect.value ? markersForRange(transaction.state, effect.value) : RangeSet.empty;
          }
        }
        if (transaction.docChanged || transaction.selection) return RangeSet.empty;
        return markers;
      },
      provide: (field) => lineNumberMarkers.from(field),
    });

    const highlightField = StateField.define({
      create() {
        return Decoration.none;
      },
      update(decorations, transaction) {
        for (const effect of transaction.effects) {
          if (effect.is(effectType)) {
            const range = effect.value;
            if (!range) return Decoration.none;
            const from = Math.max(0, Math.min(range.from, transaction.state.doc.length));
            const to = Math.max(from, Math.min(range.to, transaction.state.doc.length));
            return from === to ? Decoration.none : Decoration.set([Decoration.mark({ class: "cm-db-result-source-highlight" }).range(from, to)]);
          }
        }
        if (transaction.docChanged || transaction.selection) return Decoration.none;
        return decorations;
      },
      provide: (field) => EditorView.decorations.from(field),
    });
    return [field, highlightField];
  };

  class StatementExecutionStateMarker extends GutterMarker {
    constructor(readonly marker: StatementExecutionMarker) {
      super();
    }

    eq(other: import("@codemirror/view").GutterMarker): boolean {
      return other instanceof StatementExecutionStateMarker && other.marker.status === this.marker.status && other.marker.successCount === this.marker.successCount && other.marker.errorCount === this.marker.errorCount && other.marker.runningCount === this.marker.runningCount;
    }
  }

  class StatementGutterMarker extends GutterMarker {
    constructor(
      readonly canExecute: boolean,
      readonly marker?: StatementExecutionMarker,
      readonly kind: StatementGutterMarkerKind = "statement",
      readonly codeBlockName = "",
    ) {
      super();
    }

    eq(other: import("@codemirror/view").GutterMarker): boolean {
      return (
        other instanceof StatementGutterMarker &&
        other.canExecute === this.canExecute &&
        other.kind === this.kind &&
        other.codeBlockName === this.codeBlockName &&
        other.marker?.status === this.marker?.status &&
        other.marker?.successCount === this.marker?.successCount &&
        other.marker?.errorCount === this.marker?.errorCount &&
        other.marker?.runningCount === this.marker?.runningCount
      );
    }

    toDOM() {
      const executeLabel = this.kind === "code-block" ? (this.codeBlockName ? t("editor.codeBlock.executeNamed", { name: this.codeBlockName }) : t("editor.codeBlock.execute")) : t("editor.contextMenu.executeCurrent");
      return createStatementGutterMarkerDom({
        canExecute: this.canExecute,
        executeLabel,
        kind: this.kind,
        status: this.marker?.status,
        statusLabel: this.marker ? statementExecutionMarkerTitle(this.marker) : undefined,
      });
    }
  }

  function statementExecutionMarkerTitle(marker: StatementExecutionMarker) {
    const parts = [];
    if ((marker.runningCount ?? 0) > 0) parts.push(t("editor.statementExecutionRunning", { count: marker.runningCount }));
    if (marker.successCount > 0) parts.push(t("editor.statementExecutionSucceeded", { count: marker.successCount }));
    if (marker.errorCount > 0) parts.push(t("editor.statementExecutionFailed", { count: marker.errorCount }));
    return parts.join(", ");
  }

  codeMirrorRuntime.setStatementExecutionMarkersEffect = StateEffect.define<StatementExecutionMarker[]>();

  codeMirrorRuntime.buildRunStatementGutterExtension = () => {
    const effectType = codeMirrorRuntime.setStatementExecutionMarkersEffect!;
    const showRunButtons = !props.hideExecutionControls && settingsStore.editorSettings.showStatementRunButtons;
    const markersForState = (state: import("@codemirror/state").EditorState, markers: readonly StatementExecutionMarker[]) => {
      const ranges = markers.map((marker) => {
        const from = Math.max(0, Math.min(marker.from, state.doc.length));
        return new StatementExecutionStateMarker(marker).range(state.doc.lineAt(from).from);
      });
      return RangeSet.of(ranges, true);
    };

    const field = StateField.define({
      create(state) {
        return markersForState(state, props.statementExecutionMarkers ?? []);
      },
      update(markers, transaction) {
        for (const effect of transaction.effects) {
          if (effect.is(effectType)) return markersForState(transaction.state, effect.value);
        }
        if (transaction.docChanged) return RangeSet.empty;
        return markers;
      },
      provide: (field) =>
        gutter({
          class: "cm-run-statement-gutter",
          markers: (currentView) => currentView.state.field(field),
          lineMarker(currentView, line, markers) {
            const executionMarker = markers.find((marker) => marker instanceof StatementExecutionStateMarker)?.marker;
            // Membership check against the lenient index (mapped through the
            // ChangeSet while typing) instead of a full-document re-parse per
            // keystroke. The click handler still resolves the exact range on
            // demand, so display-level approximation never affects execution.
            if (showRunButtons) {
              const startsIndex = statementBoundariesForState(currentView.state).startsIndex;
              const codeBlock = statementGutterCodeBlockAt(startsIndex, line.from);
              if (codeBlock) {
                return new StatementGutterMarker(true, executionMarker, "code-block", codeBlock.name);
              }
              if (statementGutterStartIndexHasStartAt(startsIndex, line.from)) {
                return new StatementGutterMarker(true, executionMarker, "statement");
              }
            }
            return executionMarker ? new StatementGutterMarker(false, executionMarker) : null;
          },
          lineMarkerChange(update) {
            // Redraw once the debounced full rebuild has landed.
            const refreshEffect = codeMirrorRuntime.statementBoundariesRefreshEffect;
            return !!refreshEffect && update.transactions.some((transaction) => transaction.effects.some((effect) => effect.is(refreshEffect)));
          },
          domEventHandlers: showRunButtons
            ? {
                mousedown: executeSqlStatementFromGutter,
              }
            : {},
        }),
    });
    return field;
  };

  codeMirrorRuntime.buildSqlSignatureExtension = () => {
    if (!supportsQueryEditorSqlLanguage(props.databaseType)) return [];
    const { getProcedureCall, loadProcedureSignatures } = options.completion;
    const readCall = (currentState: import("@codemirror/state").EditorState) => {
      const cursor = currentState.selection.main.head;
      // Signature detection only scans backward from the cursor, so window the
      // text instead of materializing the whole document prefix on every
      // keystroke. Flattening the text was O(document) per key on large scripts.
      const windowFrom = Math.max(0, cursor - SQL_SIGNATURE_HELP_WINDOW_CHARS);
      const source = currentState.doc.sliceString(windowFrom, cursor);
      return { cursor, source, truncatedPrefix: windowFrom > 0 };
    };
    const readProcedure = (state: import("@codemirror/state").EditorState) => {
      const { source, truncatedPrefix } = readCall(state);
      const call = isGraphQueryDatabase(props.databaseType) ? null : getProcedureCall(source, truncatedPrefix);
      return call && { call, source };
    };
    const procedureCall = StateField.define({
      create: readProcedure,
      update: (previous, transaction) => (transaction.docChanged || transaction.selection ? readProcedure(transaction.state) : previous),
    });
    type ProcedureSignatures = { name: string; signatures: string[] };
    const setProcedureSignatures = StateEffect.define<ProcedureSignatures>();
    const procedureSignatures = StateField.define<ProcedureSignatures | null>({
      create: () => null,
      update(previous, transaction) {
        for (const effect of transaction.effects) {
          if (effect.is(setProcedureSignatures)) return effect.value;
        }
        return previous;
      },
    });
    const procedureLookup = ViewPlugin.fromClass(
      class {
        private pending: { name: string } | null = null;

        constructor(view: EditorViewType) {
          this.lookup(view);
        }

        update(update: import("@codemirror/view").ViewUpdate) {
          if (update.docChanged || update.selectionSet || update.focusChanged) this.lookup(update.view);
        }

        destroy() {
          this.pending = null;
        }

        private lookup(view: EditorViewType) {
          const procedure = view.state.field(procedureCall);
          if (!procedure || !view.hasFocus) {
            this.pending = null;
            return;
          }
          const { call, source } = procedure;
          if (this.pending?.name === call.name) return;
          this.pending = null;
          if (view.state.field(procedureSignatures)?.name === call.name) return;
          const request = { name: call.name };
          this.pending = request;
          void loadProcedureSignatures(call, source)
            .then((signatures) => {
              if (this.pending !== request) return;
              this.pending = null;
              if (!signatures) return;
              view.dispatch({ effects: setProcedureSignatures.of({ name: request.name, signatures }) });
            })
            .catch(() => {
              if (this.pending === request) this.pending = null;
            });
        }
      },
    );
    const tooltip = showTooltip.compute(["doc", "selection", procedureCall, procedureSignatures], (currentState) => {
      const { cursor, source, truncatedPrefix } = readCall(currentState);
      const procedure = currentState.field(procedureCall);
      const loaded = currentState.field(procedureSignatures);
      const signature = isGraphQueryDatabase(props.databaseType)
        ? getGraphFunctionSignatureHelp(source, source.length, props.databaseType, { truncatedPrefix })
        : ((procedure && loaded?.name === procedure.call.name ? buildSqlProcedureSignatureHelp(procedure.call, loaded.signatures) : null) ?? getSqlFunctionSignatureHelp(source, source.length, options.sqlFunctionDatabaseType?.() ?? props.databaseType, sqlDriverProfile.value, { truncatedPrefix }));
      if (!signature) return null;
      return {
        pos: cursor,
        above: false,
        clip: false,
        create: () => ({ dom: createSqlSignatureTooltipDom(signature) }),
      };
    });
    return [procedureCall, procedureSignatures, procedureLookup, tooltip];
  };

  // The explicit snippet menu (Ctrl+Alt+Space) steers the shared completion
  // source from editor state; completionStatus is resolved lazily because the
  // runtime fills its module bindings asynchronously.
  codeMirrorRuntime.snippetMenu = createSnippetMenuState({ StateEffect, StateField }, (state) => codeMirrorRuntime.codeMirrorCompletionStatus?.(state) ?? null);

  const completionTooltipInstanceClass = `cm-dbx-completion-${++completionTooltipInstanceSeq}`;
  const COMPLETION_LOADING_DELAY_MS = 150;

  function completionLoadingLabel(kind: SqlCompletionAsyncLoadingKind | null, hasExistingCandidates: boolean): string {
    if (kind === "tables") return t("editor.completion.loadingMoreTables");
    if (kind === "columns") return t("editor.completion.loadingMoreColumns");
    return hasExistingCandidates ? t("editor.completion.loadingMore") : t("common.loading");
  }

  function createCompletionLoadingElement(doc: Document, className: string, label: string): HTMLDivElement {
    const container = doc.createElement("div");
    container.className = className;
    container.setAttribute("role", "status");
    container.setAttribute("aria-live", "polite");
    const spinner = doc.createElement("span");
    spinner.className = "cm-completion-loading-spinner";
    spinner.setAttribute("aria-hidden", "true");
    const text = doc.createElement("span");
    text.className = "cm-completion-loading-label";
    text.textContent = label;
    container.append(spinner, text);
    return container;
  }

  const setCompletionLoading = StateEffect.define<Tooltip | null>();
  const completionLoading = StateField.define<Tooltip | null>({
    create: () => null,
    update(previous, transaction) {
      for (const effect of transaction.effects) {
        if (effect.is(setCompletionLoading)) return effect.value;
      }
      return transaction.docChanged || transaction.selection ? null : previous;
    },
    provide: (field) => showTooltip.from(field),
  });
  const completionLoadingPlugin = ViewPlugin.fromClass(
    class {
      private view: EditorViewType;
      private emptyTimer: ReturnType<typeof setTimeout> | undefined;
      private popupTimer: ReturnType<typeof setTimeout> | undefined;
      private popupFooter: HTMLDivElement | null = null;
      private popupHost: HTMLElement | null = null;
      private unsubscribeLoading: (() => void) | null;

      constructor(view: EditorViewType) {
        this.view = view;
        this.unsubscribeLoading = options.completion.onAsyncLoadingChange(() => {
          this.sync(this.view, false);
        });
        this.sync(view, false);
      }

      private asyncKind(): SqlCompletionAsyncLoadingKind | null {
        return options.completion.getAsyncLoadingKind();
      }

      private status(view: EditorViewType) {
        return options.modules.completionStatus(view.state);
      }

      private hasCandidates(view: EditorViewType) {
        return options.modules.currentCompletions(view.state).length > 0;
      }

      private needsEmptyTooltip(view: EditorViewType): boolean {
        return view.hasFocus && this.status(view) === "pending" && !this.hasCandidates(view);
      }

      private needsInPopupIndicator(view: EditorViewType): boolean {
        const status = this.status(view);
        if (!status || !this.hasCandidates(view)) return false;
        return status === "pending" || this.asyncKind() !== null;
      }

      private findAutocompleteTooltip(view: EditorViewType): HTMLElement | null {
        return view.dom.ownerDocument.querySelector<HTMLElement>(`.cm-tooltip-autocomplete.${completionTooltipInstanceClass}`);
      }

      private clearEmptyTimer() {
        clearTimeout(this.emptyTimer);
        this.emptyTimer = undefined;
      }

      private clearPopupTimer() {
        clearTimeout(this.popupTimer);
        this.popupTimer = undefined;
      }

      private showPopupFooter(view: EditorViewType) {
        const popup = this.findAutocompleteTooltip(view);
        if (!popup || !this.needsInPopupIndicator(view)) {
          this.hidePopupFooter();
          return;
        }
        const kind = this.asyncKind() ?? "metadata";
        const label = completionLoadingLabel(kind, true);
        if (!this.popupFooter) {
          this.popupFooter = createCompletionLoadingElement(view.dom.ownerDocument, "cm-completion-popup-loading", label);
          this.popupFooter.addEventListener("mousedown", (event) => {
            event.preventDefault();
            event.stopPropagation();
          });
        } else {
          const labelElement = this.popupFooter.querySelector<HTMLElement>(".cm-completion-loading-label");
          if (labelElement && labelElement.textContent !== label) labelElement.textContent = label;
        }
        if (this.popupHost && this.popupHost !== popup) {
          delete this.popupHost.dataset.dbxCompletionLoading;
        }
        this.popupHost = popup;
        popup.dataset.dbxCompletionLoading = kind;
        if (this.popupFooter.parentElement !== popup) {
          popup.appendChild(this.popupFooter);
        }
      }

      private hidePopupFooter() {
        this.clearPopupTimer();
        if (this.popupFooter?.parentElement) {
          this.popupFooter.remove();
        }
        if (this.popupHost) {
          delete this.popupHost.dataset.dbxCompletionLoading;
          this.popupHost = null;
        }
      }

      private sync(view: EditorViewType, resetDelays: boolean) {
        const wantsEmpty = this.needsEmptyTooltip(view);
        if (resetDelays || !wantsEmpty) this.clearEmptyTimer();
        if (this.emptyTimer === undefined && wantsEmpty !== !!view.state.field(completionLoading)) {
          this.emptyTimer = setTimeout(
            () => {
              this.emptyTimer = undefined;
              const tooltip: Tooltip | null = this.needsEmptyTooltip(view)
                ? {
                    pos: view.state.selection.main.head,
                    above: true,
                    create: () => ({
                      dom: createCompletionLoadingElement(view.dom.ownerDocument, "cm-completion-loading", completionLoadingLabel(this.asyncKind(), false)),
                    }),
                  }
                : null;
              if (view.dom.isConnected || !tooltip) {
                view.dispatch({ effects: setCompletionLoading.of(tooltip) });
              }
            },
            wantsEmpty ? COMPLETION_LOADING_DELAY_MS : 0,
          );
        }

        const wantsInPopup = this.needsInPopupIndicator(view);
        if (!wantsInPopup) {
          this.hidePopupFooter();
          return;
        }
        if (this.popupFooter?.parentElement && this.popupHost === this.findAutocompleteTooltip(view)) {
          this.showPopupFooter(view);
          return;
        }
        if (resetDelays) this.clearPopupTimer();
        if (this.popupTimer === undefined) {
          this.popupTimer = setTimeout(() => {
            this.popupTimer = undefined;
            this.showPopupFooter(view);
          }, COMPLETION_LOADING_DELAY_MS);
        }
      }

      update(update: ViewUpdate) {
        this.view = update.view;
        this.sync(update.view, update.docChanged || update.selectionSet);
      }

      destroy() {
        this.unsubscribeLoading?.();
        this.unsubscribeLoading = null;
        this.clearEmptyTimer();
        this.hidePopupFooter();
      }
    },
  );
  const completionLoadingTheme = EditorView.baseTheme({
    ".cm-completion-loading": { padding: "3px 8px", pointerEvents: "none", whiteSpace: "nowrap" },
  });

  codeMirrorRuntime.buildSqlCompletionExtension = () => {
    if (!supportsQueryEditorSqlLanguage(props.databaseType)) return [];
    const completionExtension = autocompletion({
      activateOnTyping: true,
      // DBeaver-style auto-activation delay: typing bursts do not pop the list
      // until the pause elapses (#15340). CodeMirror treats this as the gap
      // between the last keystroke and activation.
      activateOnTypingDelay: Math.max(0, Number.isFinite(settingsStore.editorSettings.completionAutoActivationDelayMs) ? settingsStore.editorSettings.completionAutoActivationDelayMs : DEFAULT_EDITOR_SETTINGS.completionAutoActivationDelayMs),
      defaultKeymap: false,
      selectOnOpen: settingsStore.editorSettings.selectFirstCompletionOnOpen,
      compareCompletions: (a, b) => compareSqlCompletions(a, b, settingsStore.editorSettings.sortCompletionColumnsAlphabetically),
      // Keep normal completion lists virtualized; batch-field selection needs every row in the DOM.
      maxRenderedOptions: batchSelection.expandedRendering ? Number.MAX_SAFE_INTEGER : 100,
      tooltipClass: () => completionTooltipInstanceClass,
      optionClass: (completion) => ((completion as QueryCompletionOption).dbxBatchColumnSelectionAction ? "cm-batch-column-selection-action" : ""),
      addToOptions: [
        { position: 5, render: renderBatchColumnSelectionActionMarker },
        { position: 10, render: renderBatchColumnSelectionCheckbox },
      ],
      override: [async (context: CompletionContext) => provideSqlCompletions(context)],
    });
    return [codeMirrorRuntime.snippetMenu?.extensions ?? [], completionExtension, completionLoading, completionLoadingPlugin, completionLoadingTheme];
  };

  const shellLineCommentHighlightPlugin = createShellLineCommentHighlight({ ViewPlugin, Decoration, highlightingFor, syntaxTree });
  const sqlFunctionHighlightPlugin = createSqlFunctionHighlight({ ViewPlugin, Decoration, syntaxTree });

  codeMirrorRuntime.parseSqlWindowTree = createSqlWindowTreeParser(langSql, {
    key: () => `${options.sqlSyntaxDialect?.() ?? props.syntaxDialect ?? props.dialect}|${props.databaseType}|${sqlDriverProfile.value}`,
    dialect: () => createDbxCodeMirrorSqlDialect(langSql, options.sqlSyntaxDialect?.() ?? props.syntaxDialect ?? props.dialect, props.databaseType, sqlDriverProfile.value),
  });

  codeMirrorRuntime.buildSqlLanguageExtension = () => {
    const syntaxDialect = options.sqlSyntaxDialect?.() ?? props.syntaxDialect ?? props.dialect;
    const dialect = createDbxCodeMirrorSqlDialect(langSql, syntaxDialect, props.databaseType, sqlDriverProfile.value);
    const commentDatabaseType = queryEditorStatementDatabaseType(props.databaseType, props.mongoQueryLanguage);
    return [
      sqlRegionDialect.of(sqlRegionDialectSpec(dialect, syntaxDialect, props.databaseType)),
      props.databaseType === "elasticsearch" || props.databaseType === "easysearch"
        ? elasticsearchLanguage(dialect.language.parser, () => !boundedAnalysisEnabled())
        : isGraphQueryDatabase(props.databaseType)
          ? graphQueryLanguage(props.databaseType)
          : supportsQueryEditorSqlLanguage(props.databaseType)
            ? syntaxParsingEnabled()
              ? langSql.sql({ dialect: createDbxCodeMirrorSqlDialect(langSql, syntaxDialect, props.databaseType, sqlDriverProfile.value, sqlStatementParameterOptions()) })
              : createLargeDocumentSqlLanguage(langSql, syntaxDialect, props.databaseType, sqlStatementParameterOptions())
            : [],
      // Non-SQL editors (MongoDB shell) keep the SQL grammar for highlighting, so override the
      // comment marker that toggleLineComment reads from language data.
      Prec.highest(EditorState.languageData.of(() => [{ commentTokens: queryEditorCommentTokens(commentDatabaseType) }])),
      Prec.highest(EditorState.languageData.of(() => queryEditorWordLanguageData(options.sqlFunctionDatabaseType?.() ?? props.databaseType))),
      // The SQL grammar does not tokenize `//`, so those comments are highlighted by hand.
      queryEditorLineCommentToken(commentDatabaseType) === "//" ? shellLineCommentHighlightPlugin : [],
    ];
  };

  const MAX_SQL_SEMANTIC_HIGHLIGHT_WINDOWS = 32;

  const MAX_FULL_DOCUMENT_SQL_SEMANTIC_HIGHLIGHT_LENGTH = 128_000;

  const MAX_SQL_SEMANTIC_HIGHLIGHT_VISIBLE_RANGE_LENGTH = 32 * 1024;

  const MAX_SQL_SEMANTIC_HIGHLIGHT_WINDOW_LENGTH = 96 * 1024;

  const MAX_SQL_SEMANTIC_HIGHLIGHT_SPANS = 1_000;

  const SQL_SEMANTIC_HIGHLIGHT_DEBOUNCE_MS = 100;

  const SQL_SEMANTIC_HIGHLIGHT_FRAME_BUDGET_MS = 6;

  const refreshSqlSemanticHighlightEffect = StateEffect.define<null>();

  const semanticHighlightMarks: Record<SqlSemanticHighlightTokenKind, ReturnType<typeof Decoration.mark>> = {
    table: Decoration.mark({
      class: "cm-sql-table-name",
      attributes: {
        "data-sql-token": "table",
      },
    }),
    schema: Decoration.mark({
      class: "cm-sql-schema-name",
      attributes: {
        "data-sql-token": "schema",
      },
    }),
    unusedOutput: Decoration.mark({ class: "cm-sql-unused-output" }),
    alias: Decoration.mark({
      class: "cm-sql-table-alias",
      attributes: {
        "data-sql-token": "alias",
      },
    }),
  };

  codeMirrorRuntime.buildSqlSemanticHighlightExtension = () => {
    if (!supportsQueryEditorSqlLanguage(props.databaseType) || isGraphQueryDatabase(props.databaseType)) return [];
    return [
      createSqlAliasHighlights({ databaseType: props.databaseType, dialect: sqlBehaviorDialect(), enabled: queryEditorSelectionLanguage() === "sql" }),
      ViewPlugin.fromClass(
        class {
          decorations: import("@codemirror/view").DecorationSet;
          private frame: number | null = null;
          private resume: (() => import("@codemirror/view").DecorationSet) | null = null;
          private refresh = () => {
            if (!this.currentView.dom.isConnected) {
              this.cancelRefresh();
              return;
            }
            this.currentView.dispatch({ effects: refreshSqlSemanticHighlightEffect.of(null) });
          };
          private refreshTask = createDeferredEditorTask(this.refresh, SQL_SEMANTIC_HIGHLIGHT_DEBOUNCE_MS);
          private cachedDoc: import("@codemirror/state").Text | null = null;
          private prewarmedDoc: import("@codemirror/state").Text | null = null;
          private cachedSql = "";
          private cachedDialectId = "";
          private cachedDatabaseType: DatabaseType | undefined;
          private cachedWindows: Array<{
            from: number;
            to: number;
            spans: SqlSemanticHighlightSpan[];
          }> = [];

          constructor(private currentView: import("@codemirror/view").EditorView) {
            this.decorations = Decoration.none;
            if (boundedAnalysisEnabled()) {
              this.scheduleRefresh(currentView);
            } else {
              this.decorations = this.buildDecorations(currentView);
            }
          }

          update(update: import("@codemirror/view").ViewUpdate) {
            const refreshRequested = update.transactions.some((transaction) => transaction.effects.some((effect) => effect.is(refreshSqlSemanticHighlightEffect)));
            if (update.docChanged) {
              this.decorations = this.decorations.map(update.changes);
              this.scheduleRefresh(update.view);
              return;
            }
            if (refreshRequested) {
              const resume = this.resume;
              this.cancelRefresh();
              this.decorations = resume && !update.viewportChanged ? resume() : this.buildDecorations(update.view);
            } else if (update.viewportChanged) {
              // Keep existing decorations while scrolling. Parse only after the
              // viewport settles instead of blocking CodeMirror's layout update.
              this.scheduleRefresh(update.view);
            }
          }

          scheduleRefresh(currentView: import("@codemirror/view").EditorView) {
            this.cancelRefresh();
            this.currentView = currentView;
            this.refreshTask.schedule();
          }

          cancelRefresh() {
            this.refreshTask.cancel();
            if (this.frame !== null) this.currentView.dom.ownerDocument.defaultView?.cancelAnimationFrame(this.frame);
            this.frame = null;
            this.resume = null;
          }

          destroy() {
            this.cancelRefresh();
          }

          buildDecorations(currentView: import("@codemirror/view").EditorView) {
            const dialectId = resolveSqlDialectId({ databaseType: props.databaseType, dialect: sqlBehaviorDialect() });
            const doc = currentView.state.doc;
            if (this.cachedDoc !== doc || this.cachedDialectId !== dialectId || this.cachedDatabaseType !== props.databaseType) {
              this.cachedDoc = doc;
              this.cachedSql = sqlDocumentText(doc);
              this.cachedDialectId = dialectId;
              this.cachedDatabaseType = props.databaseType;
              this.cachedWindows = [];
            }

            const sql = this.cachedSql;
            const bounded = boundedAnalysisEnabled();
            const shouldPrewarmFullDocument = !bounded && this.cachedWindows.length === 0 && this.prewarmedDoc !== doc && sql.length <= MAX_FULL_DOCUMENT_SQL_SEMANTIC_HIGHLIGHT_LENGTH;
            const windows: Array<{
              from: number;
              to: number;
              spans: SqlSemanticHighlightSpan[];
            }> = [];
            const pendingWindows: Array<{ from: number; to: number }> = [];
            const rangesToHighlight = shouldPrewarmFullDocument ? [{ from: 0, to: sql.length }] : currentView.visibleRanges;
            for (const visibleRange of rangesToHighlight) {
              const clampedTo = shouldPrewarmFullDocument ? visibleRange.to : Math.min(visibleRange.to, visibleRange.from + MAX_SQL_SEMANTIC_HIGHLIGHT_VISIBLE_RANGE_LENGTH);
              const cached = this.cachedWindows.find((candidate) => candidate.from <= visibleRange.from && candidate.to >= clampedTo);
              if (cached) {
                if (!windows.includes(cached)) windows.push(cached);
                continue;
              }

              // Colouring only needs the neighbourhood of what is on screen; the exact window would
              // re-lex and re-tokenize a whole 100k-value IN list or INSERT on every typing pause.
              const next = shouldPrewarmFullDocument ? visibleRange : expandToBoundedSqlStatementWindow(sql, visibleRange.from, clampedTo, dialectId);
              if (!shouldPrewarmFullDocument && next.to - next.from > MAX_SQL_SEMANTIC_HIGHLIGHT_WINDOW_LENGTH) continue;
              const cachedWindow = this.cachedWindows.find((candidate) => candidate.from <= next.from && candidate.to >= next.to);
              if (cachedWindow) {
                if (!windows.includes(cachedWindow)) windows.push(cachedWindow);
                continue;
              }

              const previous = pendingWindows[pendingWindows.length - 1];
              if (previous && next.from <= previous.to && (shouldPrewarmFullDocument || Math.max(previous.to, next.to) - previous.from <= MAX_SQL_SEMANTIC_HIGHLIGHT_WINDOW_LENGTH)) {
                previous.to = Math.max(previous.to, next.to);
              } else {
                pendingWindows.push({ ...next });
              }
            }

            const highlightOptions = { databaseType: props.databaseType, dialect: sqlBehaviorDialect() };
            let tree: ReturnType<typeof syntaxTree> | null = null;
            if (pendingWindows.length && syntaxParsingEnabled()) {
              const requestedTo = Math.max(...pendingWindows.map((window) => window.to));
              tree = bounded ? (syntaxTreeAvailable(currentView.state, requestedTo) ? syntaxTree(currentView.state) : null) : ensureSyntaxTree(currentView.state, requestedTo, requestedTo === sql.length ? 250 : 25);
              if (!tree && (!bounded || syntaxParserRunning(currentView))) {
                // Keep valid colours until Lezer catches up. If it stopped before reaching the
                // viewport, use the same window parser as documents past the grammar budget.
                this.scheduleRefresh(currentView);
                return this.decorations;
              }
              if (tree && shouldPrewarmFullDocument) this.prewarmedDoc = doc;
            }

            // Reserve room before starting, since a scroll can interrupt any batch. Keep every
            // visible window even when the viewport exceeds the normal off-screen cache budget.
            const visibleCount = windows.length + pendingWindows.length;
            if (this.cachedWindows.length + pendingWindows.length > MAX_SQL_SEMANTIC_HIGHLIGHT_WINDOWS) {
              const pinned = new Set(windows);
              const history = this.cachedWindows.filter((entry) => !pinned.has(entry));
              const keep = Math.max(0, MAX_SQL_SEMANTIC_HIGHLIGHT_WINDOWS - visibleCount);
              this.cachedWindows = history.slice(Math.max(0, history.length - keep)).concat(windows);
            }

            const win = currentView.dom.ownerDocument.defaultView;
            const parseWindowTree = codeMirrorRuntime.parseSqlWindowTree;
            let cursor = 0;
            const renderBatch = (): import("@codemirror/view").DecorationSet => {
              const deadline = performance.now() + SQL_SEMANTIC_HIGHLIGHT_FRAME_BUDGET_MS;
              let chars = 0;
              while (cursor < pendingWindows.length) {
                const window = pendingWindows[cursor];
                const length = window.to - window.from;
                // A long-line viewport can contain dozens of disjoint fragments. Always finish at
                // least one window, then yield before parsing another large fragment. Retain the
                // cursor so later frames neither expand nor parse the same windows again.
                if (bounded && win && chars > 0 && (chars + length > MAX_SQL_SEMANTIC_HIGHLIGHT_WINDOW_LENGTH || performance.now() >= deadline)) {
                  this.resume = renderBatch;
                  this.frame = win.requestAnimationFrame(this.refresh);
                  return this.decorations;
                }
                let spans: SqlSemanticHighlightSpan[];
                if (tree) {
                  spans = sqlSemanticHighlightSpansForSyntaxTree(sql, window, tree, highlightOptions);
                } else {
                  if (!parseWindowTree) break;
                  const windowSql = sql.slice(window.from, window.to);
                  const windowTree = parseWindowTree(windowSql);
                  spans = sqlSemanticHighlightSpansForSyntaxTree(windowSql, { from: 0, to: windowSql.length }, windowTree, highlightOptions).map((span) => ({
                    start: span.start + window.from,
                    end: span.end + window.from,
                    kind: span.kind,
                  }));
                }
                const entry = { ...window, spans };
                this.cachedWindows.push(entry);
                windows.push(entry);
                cursor++;
                chars += length;
              }

              // A bounded window may omit a later reference in the same statement.
              const allRanges = windows.flatMap((window) => (window.from === 0 && window.to === sql.length ? window.spans : window.spans.filter((span) => span.kind !== "unusedOutput")));
              const ranges = !shouldPrewarmFullDocument && allRanges.length > MAX_SQL_SEMANTIC_HIGHLIGHT_SPANS ? allRanges.filter((span) => currentView.visibleRanges.some((visible) => span.end > visible.from && span.start < visible.to)).slice(0, MAX_SQL_SEMANTIC_HIGHLIGHT_SPANS) : allRanges;
              return Decoration.set(
                ranges.map((range) => semanticHighlightMarks[range.kind].range(range.start, range.end)),
                true,
              );
            };
            return renderBatch();
          }
        },
        { decorations: (value) => value.decorations },
      ),
      createSqlAliasRenameHighlightExtension(),
      sqlSemanticHighlightTheme(EditorView),
      sqlFunctionHighlightPlugin,
      shellLineCommentTheme(EditorView),
    ];
  };

  function createViewDecorations() {
    const currentStatementFrameExtension = currentStatementFrameLayer(
      { layer, RectangleMarker, ViewPlugin },
      (view) => {
        if (!settingsStore.editorSettings.showCurrentStatementFrame) return null;
        if (view.state.selection.ranges.some((range) => !range.empty)) return null;
        const cursorPos = view.state.selection.main.head;
        const boundaries = statementBoundariesForState(view.state);
        if (!boundaries.fresh && boundaries.frameRange && cursorPos >= boundaries.frameRange.from && cursorPos <= boundaries.frameRange.to) {
          // Typing in progress: reuse the ChangeSet-shifted range instead of
          // re-parsing the whole document. The debounced refresh rebuilds and
          // repaints the exact frame once typing pauses.
          return { from: boundaries.frameRange.from, to: currentStatementFrameTo(view, { from: boundaries.frameRange.from, to: boundaries.frameRange.to, sql: "" }) };
        }
        if (!boundaries.fresh) return null;
        let range = currentExecutableStatementRange(view);
        if (!range) {
          const cursorLine = view.state.doc.lineAt(cursorPos);
          cache.value = executableStatementRangeCacheForDoc(cache.value, view.state.doc, queryEditorStatementDatabaseType(props.databaseType, props.mongoQueryLanguage), sqlStatementParameterOptions(), undefined, view.state.facet(sqlRegionDialect));
          // Find ranges that overlap the cursor line, then expand to include
          // adjacent ranges (handles parser fragments from edge cases like
          // ultra-long comments splitting a statement).
          let mergedFrom = cursorLine.from;
          let mergedTo = cursorLine.from;
          const ranges = cache.value.ranges;
          const next = firstStatementStartingAfter(ranges, cursorLine.from);
          for (let i = next - 1; i >= 0 && ranges[i].to >= mergedFrom; i--) {
            mergedFrom = ranges[i].from;
            mergedTo = Math.max(mergedTo, ranges[i].to);
          }
          for (let i = next; i < ranges.length && ranges[i].from <= mergedTo; i++) {
            mergedTo = Math.max(mergedTo, ranges[i].to);
          }
          if (mergedTo > mergedFrom) {
            range = { from: mergedFrom, to: mergedTo, sql: view.state.doc.sliceString(mergedFrom, mergedTo) };
          }
        }
        if (boundaries) boundaries.frameRange = range ? { from: range.from, to: range.to } : null;
        if (!range) return null;
        return { from: range.from, to: currentStatementFrameTo(view, range) };
      },
      {
        shouldRefresh(update) {
          const refreshEffect = codeMirrorRuntime.statementBoundariesRefreshEffect;
          return !!refreshEffect && update.transactions.some((transaction) => transaction.effects.some((effect) => effect.is(refreshEffect)));
        },
      },
    );

    function currentStatementFrameTo(view: import("@codemirror/view").EditorView, range: SqlTextRange): number {
      return currentStatementFrameRangeTo(view.state.doc, range);
    }

    const activeLineHighlighter = ViewPlugin.fromClass(
      class {
        decorations: import("@codemirror/view").DecorationSet;
        constructor(view: import("@codemirror/view").EditorView) {
          this.decorations = this.getDeco(view);
        }
        update(update: import("@codemirror/view").ViewUpdate) {
          if (update.docChanged || update.selectionSet) this.decorations = this.getDeco(update.view);
        }
        getDeco(view: import("@codemirror/view").EditorView) {
          if (!view.state.selection.main.empty) return Decoration.none;
          let lastLineStart = -1;
          const deco: any[] = [];
          for (const r of view.state.selection.ranges) {
            if (!r.empty) continue;
            const line = view.lineBlockAt(r.head);
            if (line.from > lastLineStart) {
              deco.push(Decoration.line({ class: "cm-activeLine" }).range(line.from));
              lastLineStart = line.from;
            }
          }
          return Decoration.set(deco);
        }
      },
      { decorations: (v) => v.decorations },
    );
    const codeBlockDecorationsExtension = createCodeBlockDecorationsExtension({
      EditorView,
      ViewPlugin,
      Decoration,
      getCodeBlocks: (state) => {
        statementBoundariesForState(state);
        return cache.value?.doc === state.doc ? cache.value.codeBlocks : [];
      },
      shouldRefresh(update) {
        const refreshEffect = codeMirrorRuntime.statementBoundariesRefreshEffect;
        return !!refreshEffect && update.transactions.some((transaction) => transaction.effects.some((effect) => effect.is(refreshEffect)));
      },
    });
    return { currentStatementFrameExtension, activeLineHighlighter, codeBlockDecorationsExtension };
  }
  return {
    createViewDecorations,
    buildPreviewRangeExtension: codeMirrorRuntime.buildPreviewRangeExtension,
    buildResultSourceRangeExtension: codeMirrorRuntime.buildResultSourceRangeExtension,
    buildSqlSignatureExtension: codeMirrorRuntime.buildSqlSignatureExtension,
    buildSqlLanguageExtension: codeMirrorRuntime.buildSqlLanguageExtension,
    buildSqlSemanticHighlightExtension: codeMirrorRuntime.buildSqlSemanticHighlightExtension,
    buildSqlCompletionExtension: codeMirrorRuntime.buildSqlCompletionExtension,
    buildSqlDiagnosticExtension: codeMirrorRuntime.buildSqlDiagnosticExtension,
  };
}
