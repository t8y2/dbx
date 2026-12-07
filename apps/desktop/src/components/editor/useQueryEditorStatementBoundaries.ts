import type { ShallowRef } from "vue";
import { EditorState, RangeSet, RangeValue } from "@codemirror/state";
import { foldedRanges, syntaxTree } from "@codemirror/language";
import type { EditorView as EditorViewType, ViewPlugin as ViewPluginType } from "@codemirror/view";
import { queryEditorStatementDatabaseType } from "@/lib/mongo/mongoSql";
import { executableStatementRangeCacheForDoc, statementGutterStartIndexForCache, mapStatementGutterStartIndex, type ExecutableStatementRangeCache, type StatementGutterStartIndex } from "@/lib/sql/executableStatementRangeCache";
import type { SqlParameterOptions } from "@/lib/sql/sqlParameters";
import type { QueryEditorProps } from "./queryEditorTypes";
import type { QueryEditorCodeMirrorRuntime } from "./queryEditorCodeMirrorRuntime";
import { createSqlStatementAnalysisWorker } from "@/lib/sql/sqlStatementAnalysisWorker";
import { shouldParseQueryEditorSyntax, shouldUseQueryEditorLargeDocumentModeForSize } from "@/lib/editor/queryEditorLargeDocument";
import { codeBlockFoldRanges, computeBlockFoldRanges, usesDialectRegionFolds, type FoldRange } from "@/lib/editor/codemirrorSqlBlockFolding";
import { sqlRegionDialect, sqlRegionFoldRanges } from "@/lib/editor/sqlRegionFoldRanges";
import type { SqlTextRange } from "@/lib/sql/sqlStatementRanges";

type SyntaxTree = ReturnType<typeof syntaxTree>;

/** Statements (sorted, non-overlapping) that intersect [from, to]. */
export function statementsOverlapping(ranges: readonly SqlTextRange[], from: number, to: number): SqlTextRange[] {
  let low = 0;
  let high = ranges.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (ranges[middle].to < from) low = middle + 1;
    else high = middle;
  }
  const found: SqlTextRange[] = [];
  for (let index = low; index < ranges.length && ranges[index].from <= to; index++) found.push(ranges[index]);
  return found;
}

class FoldRangeMarker extends RangeValue {
  startSide = 1;
  endSide = 1;
}

class FoldEndingMarker extends RangeValue {
  point = true;

  eq(other: RangeValue): boolean {
    return other instanceof FoldEndingMarker;
  }
}

const foldRangeMarker = new FoldRangeMarker();

function foldRangeSet(folds: Iterable<FoldRange>): RangeSet<FoldRangeMarker> {
  return RangeSet.of(
    [...folds].map((range) => foldRangeMarker.range(range.from, range.to)),
    true,
  );
}

const foldEndingMarker = new FoldEndingMarker();

function foldEndingRangeSet(folds: Iterable<FoldRange>): RangeSet<FoldEndingMarker> {
  return RangeSet.of(
    [...folds].map((range) => foldEndingMarker.range(range.to, range.to)),
    true,
  );
}

interface QueryEditorStatementBoundariesOptions {
  props: Readonly<QueryEditorProps>;
  view: ShallowRef<EditorViewType | null>;
  sqlStatementParameterOptions: () => SqlParameterOptions;
  cache: { value: ExecutableStatementRangeCache | null };
  runtime: QueryEditorCodeMirrorRuntime;
  driverProfile?: () => string | undefined;
  syntaxDialect?: () => QueryEditorProps["syntaxDialect"];
}

export function useQueryEditorStatementBoundaries(options: QueryEditorStatementBoundariesOptions) {
  const { props, view, sqlStatementParameterOptions, cache, runtime: codeMirrorRuntime } = options;
  // Lenient statement-boundary view shared by the run-statement gutter and the
  // current-statement frame. Re-parsing the whole document on every keystroke is
  // the dominant typing cost on large scripts, so while typing we only shift the
  // known positions through RangeSet mapping and rebuild after typing pauses,
  // off-thread for large documents. Paths that must stay exact (gutter
  // click-to-execute, execution picker) keep using the full on-demand parse.
  const STATEMENT_BOUNDARIES_REFRESH_MS = 150;
  // A single statement larger than this keeps no fold ranges: parsing it would cost more than the folding is worth.
  const WINDOW_FOLD_MAX_STATEMENT_LENGTH = 512 * 1024;
  const analysisWorker = createSqlStatementAnalysisWorker();
  let trackedView: EditorViewType | null = null;
  let pendingAnalysis: { doc: EditorState["doc"]; generation: number; result: Promise<ExecutableStatementRangeCache | null> } | null = null;

  let statementBoundariesView: {
    doc: import("@codemirror/state").Text;
    startsIndex: StatementGutterStartIndex;
    folds: RangeSet<FoldRangeMarker>;
    endingFolds: RangeSet<FoldEndingMarker>;
    frameRange: { from: number; to: number } | null;
    fresh: boolean;
    generation: number;
    /** Statement starts whose fold ranges were already computed on demand (documents past the grammar budget). */
    windowFolded: Set<number>;
    /** Syntax tree the folds of a full-feature document were computed from; see `ensureSyntaxFolds`. */
    foldsTree: SyntaxTree | null;
  } | null = null;

  let statementBoundariesGeneration = 0;

  let statementBoundariesRefreshTimer: ReturnType<typeof setTimeout> | null = null;

  function cancelStatementBoundariesRefresh() {
    if (statementBoundariesRefreshTimer !== null) clearTimeout(statementBoundariesRefreshTimer);
    statementBoundariesRefreshTimer = null;
  }

  function clearStatementBoundaries() {
    cancelStatementBoundariesRefresh();
    analysisWorker.dispose();
    pendingAnalysis = null;
    statementBoundariesGeneration += 1;
    cache.value = null;
    statementBoundariesView = null;
  }

  function installStatementBoundaries(state: EditorState, result: ExecutableStatementRangeCache, folds?: Map<number, FoldRange>) {
    cache.value = result;
    const databaseType = queryEditorStatementDatabaseType(props.databaseType, props.mongoQueryLanguage);
    const initialFolds = folds ? [...folds.values()] : usesDialectRegionFolds(databaseType) ? [] : codeBlockFoldRanges(result.codeBlocks);
    statementBoundariesView = {
      doc: state.doc,
      startsIndex: statementGutterStartIndexForCache(result),
      folds: initialFolds.length > 0 ? foldRangeSet(initialFolds) : RangeSet.empty,
      endingFolds: initialFolds.length > 0 ? foldEndingRangeSet(initialFolds) : RangeSet.empty,
      frameRange: null,
      fresh: true,
      generation: statementBoundariesGeneration,
      windowFolded: new Set(),
      foldsTree: null,
    };
  }

  function ensureStatementCache(state: EditorState): Promise<ExecutableStatementRangeCache | null> {
    if (pendingAnalysis?.doc === state.doc && pendingAnalysis.generation === statementBoundariesGeneration) return pendingAnalysis.result;
    const generation = statementBoundariesGeneration;
    const result = analysisWorker
      .analyze({
        sql: state.doc.toString(),
        databaseType: queryEditorStatementDatabaseType(props.databaseType, props.mongoQueryLanguage),
        parameterOptions: sqlStatementParameterOptions(),
        // Fold ranges need a full Lezer parse in the worker; past the grammar budget that costs ~100 bytes per character.
        includeFolds: shouldParseQueryEditorSyntax(state.doc.length),
        syntaxDialect: options.syntaxDialect?.() ?? props.syntaxDialect ?? props.dialect,
        driverProfile: options.driverProfile?.(),
      })
      .then((analysis) => {
        const currentView = view.value ?? trackedView;
        if (!analysis || generation !== statementBoundariesGeneration || currentView?.state.doc !== state.doc) return null;
        const resolved = { ...analysis, doc: state.doc };
        installStatementBoundaries(state, resolved, analysis.folds);
        const refreshEffect = codeMirrorRuntime.statementBoundariesRefreshEffect;
        if (refreshEffect) currentView.dispatch({ effects: refreshEffect.of(null) });
        return resolved;
      });
    pendingAnalysis = { doc: state.doc, generation, result };
    return result;
  }

  function refreshStatementBoundaries(state: EditorState) {
    if (shouldUseQueryEditorLargeDocumentModeForSize(state.doc.length, state.doc.lines)) {
      void ensureStatementCache(state);
    } else {
      installStatementBoundaries(state, executableStatementRangeCacheForDoc(cache.value, state.doc, queryEditorStatementDatabaseType(props.databaseType, props.mongoQueryLanguage), sqlStatementParameterOptions()));
    }
  }

  interface StatementBoundariesView {
    doc: import("@codemirror/state").Text;
    startsIndex: StatementGutterStartIndex;
    folds: RangeSet<FoldRangeMarker>;
    endingFolds: RangeSet<FoldEndingMarker>;
    frameRange: { from: number; to: number } | null;
    fresh: boolean;
    generation: number;
    windowFolded: Set<number>;
    foldsTree: SyntaxTree | null;
  }

  // Returns the view matching `state`, rebuilding it synchronously when the
  // tracked doc fell out of sync (first use, tab switch via setState) or the
  // dialect generation moved. While typing, the tracking plugin keeps the doc
  // reference current through ChangeSet mapping, so this stays cheap.
  function statementBoundariesForState(state: import("@codemirror/state").EditorState): StatementBoundariesView {
    if (statementBoundariesView && statementBoundariesView.doc === state.doc && statementBoundariesView.generation === statementBoundariesGeneration) return statementBoundariesView;
    statementBoundariesView = {
      doc: state.doc,
      startsIndex: { starts: RangeSet.empty, executableLineStarts: RangeSet.empty, codeBlockStarts: RangeSet.empty },
      folds: RangeSet.empty,
      endingFolds: RangeSet.empty,
      frameRange: null,
      fresh: false,
      generation: statementBoundariesGeneration,
      windowFolded: new Set(),
      foldsTree: null,
    };
    refreshStatementBoundaries(state);
    return statementBoundariesView!;
  }

  // Past the grammar budget the worker no longer parses the whole document for folds. Fold ranges are
  // computed here instead, one statement at a time and only for statements the fold gutter asks about
  // (the visible ones), so the cost follows the viewport rather than the document.
  function ensureWindowFolds(state: EditorState, boundaries: StatementBoundariesView, lineStart: number, lineEnd: number) {
    const parseWindowTree = codeMirrorRuntime.parseSqlWindowTree;
    const analysis = cache.value;
    if (!parseWindowTree || !boundaries.fresh || !analysis || analysis.doc !== state.doc) return;
    const databaseType = queryEditorStatementDatabaseType(props.databaseType, props.mongoQueryLanguage);
    const additions: Array<ReturnType<typeof foldRangeMarker.range>> = [];
    const endingAdditions: Array<ReturnType<typeof foldEndingMarker.range>> = [];
    for (const statement of statementsOverlapping(analysis.ranges, lineStart, lineEnd)) {
      if (boundaries.windowFolded.has(statement.from)) continue;
      boundaries.windowFolded.add(statement.from);
      if (statement.to - statement.from > WINDOW_FOLD_MAX_STATEMENT_LENGTH) continue;
      const text = state.sliceDoc(statement.from, statement.to);
      const folds = computeBlockFoldRanges(EditorState.create({ doc: text, extensions: [sqlRegionDialect.of(state.facet(sqlRegionDialect))] }), databaseType, parseWindowTree(text), undefined, false);
      for (const range of folds.values()) {
        const absolute = { from: statement.from + range.from, to: statement.from + range.to };
        additions.push(foldRangeMarker.range(absolute.from, absolute.to));
        endingAdditions.push(foldEndingMarker.range(absolute.to, absolute.to));
      }
    }
    if (additions.length > 0) boundaries.folds = boundaries.folds.update({ add: additions, sort: true });
    if (endingAdditions.length > 0) boundaries.endingFolds = boundaries.endingFolds.update({ add: endingAdditions, sort: true });
  }

  // Below the large-document threshold the main thread already holds a full syntax tree, so folds are
  // computed from it here. Every keystroke produces a new tree, and walking all of it per keystroke was
  // the dominant typing cost on scripts of a few hundred lines; so, as for large documents, the folds are
  // only recomputed once the boundaries are fresh again (after the typing pause) and otherwise mapped
  // through the edits by the tracking plugin. A tree that changes without an edit (the parser covering
  // more of the document in the background, a dialect swap) is picked up on the next fold query.
  function ensureSyntaxFolds(state: EditorState, boundaries: StatementBoundariesView) {
    if (!boundaries.fresh) return;
    const tree = syntaxTree(state);
    if (boundaries.foldsTree === tree) return;
    boundaries.foldsTree = tree;
    const databaseType = queryEditorStatementDatabaseType(props.databaseType, props.mongoQueryLanguage);
    const precomputedCodeBlocks = cache.value?.doc === state.doc ? cache.value.codeBlocks : undefined;
    const folds = computeBlockFoldRanges(state, databaseType, tree, precomputedCodeBlocks);
    boundaries.folds = foldRangeSet(folds.values());
    boundaries.endingFolds = foldEndingRangeSet(folds.values());
  }

  function scheduleStatementBoundariesRefresh(currentView: EditorViewType) {
    // True debounce: continuous typing must never pay a full-document parse —
    // mapped positions serve the gutter/frame, and one rebuild lands only after
    // the pause.
    if (statementBoundariesRefreshTimer !== null) clearTimeout(statementBoundariesRefreshTimer);
    statementBoundariesRefreshTimer = setTimeout(() => {
      statementBoundariesRefreshTimer = null;
      if (view.value !== currentView || !currentView.dom.isConnected) return;
      refreshStatementBoundaries(currentView.state);
      if (codeMirrorRuntime.statementBoundariesRefreshEffect) {
        currentView.dispatch({ effects: codeMirrorRuntime.statementBoundariesRefreshEffect.of(null) });
      }
    }, STATEMENT_BOUNDARIES_REFRESH_MS);
  }

  function createTrackingPlugin(ViewPlugin: typeof ViewPluginType) {
    const statementBoundariesTrackingPlugin = ViewPlugin.fromClass(
      class {
        constructor(currentView: EditorViewType) {
          trackedView = currentView;
        }

        update(update: import("@codemirror/view").ViewUpdate) {
          if (!update.docChanged) return;
          analysisWorker.cancel();
          pendingAnalysis = null;
          const boundaries = statementBoundariesView;
          // No consumer (run gutter off + statement frame off) ever initialized
          // the view — nothing to maintain and no refresh to schedule.
          if (!boundaries) return;
          if (boundaries.doc === update.startState.doc) {
            statementBoundariesView = {
              doc: update.state.doc,
              startsIndex: mapStatementGutterStartIndex(boundaries.startsIndex, update.changes),
              // Map both indexes through the edit. The debounce rebuild can
              // correct structural changes, while the mapped points keep the
              // gutter responsive without reparsing or rebuilding all ranges.
              folds: boundaries.folds.map(update.changes),
              endingFolds: boundaries.endingFolds.map(update.changes),
              frameRange: boundaries.frameRange
                ? {
                    from: update.changes.mapPos(boundaries.frameRange.from, 1),
                    to: update.changes.mapPos(boundaries.frameRange.to, 1),
                  }
                : null,
              fresh: false,
              generation: boundaries.generation,
              windowFolded: new Set(),
              foldsTree: null,
            };
          }
          scheduleStatementBoundariesRefresh(update.view);
        }

        destroy() {
          clearStatementBoundaries();
          trackedView = null;
        }
      },
    );
    return statementBoundariesTrackingPlugin;
  }
  return {
    foldRangeForState(state: EditorState, lineStart: number): FoldRange | null {
      const lineEnd = state.doc.lineAt(lineStart).to;
      const boundaries = statementBoundariesForState(state);
      if (!shouldUseQueryEditorLargeDocumentModeForSize(state.doc.length, state.doc.lines)) ensureSyntaxFolds(state, boundaries);
      else if (!shouldParseQueryEditorSyntax(state.doc.length)) {
        ensureWindowFolds(state, boundaries, lineStart, lineEnd);
        const databaseType = queryEditorStatementDatabaseType(props.databaseType, props.mongoQueryLanguage);
        if (usesDialectRegionFolds(databaseType)) {
          const region = sqlRegionFoldRanges(state, true).get(state.doc.lineAt(lineStart).number);
          if (region) return region;
        }
      }
      let range: FoldRange | null = null;
      boundaries.folds.between(lineEnd, lineEnd, (from, to) => {
        if (from !== lineEnd) return;
        range = { from, to };
        return false;
      });
      return range;
    },
    foldRangeEndingAtLine(state: EditorState, lineStart: number, lineEnd: number): FoldRange | null {
      const boundaries = statementBoundariesForState(state);
      if (!shouldUseQueryEditorLargeDocumentModeForSize(state.doc.length, state.doc.lines)) ensureSyntaxFolds(state, boundaries);

      // A displayed line may join several source lines through folded ranges.
      // Search only its visible pieces, including the text after each fold.
      const folded = foldedRanges(state);
      const hidden: FoldRange[] = [];
      folded.between(lineStart, lineEnd, (from, to) => {
        hidden.push({ from, to });
      });
      hidden.sort((a, b) => a.from - b.from || b.to - a.to);
      const visible: FoldRange[] = [];
      let visibleFrom = lineStart;
      for (const fold of hidden) {
        if (fold.to <= visibleFrom) continue;
        if (fold.from >= visibleFrom) visible.push({ from: visibleFrom, to: Math.min(fold.from, lineEnd) });
        visibleFrom = Math.max(visibleFrom, fold.to);
      }
      if (visibleFrom <= lineEnd) visible.push({ from: visibleFrom, to: lineEnd });

      let range: FoldRange | null = null;
      const databaseType = queryEditorStatementDatabaseType(props.databaseType, props.mongoQueryLanguage);
      const regionFolds = shouldUseQueryEditorLargeDocumentModeForSize(state.doc.length, state.doc.lines) && !shouldParseQueryEditorSyntax(state.doc.length) && usesDialectRegionFolds(databaseType) ? sqlRegionFoldRanges(state, true) : null;
      const considerEnding = (from: number, to: number, segmentFrom: number, segmentTo: number) => {
        if (to < segmentFrom || to > segmentTo) return;
        // A fold ending at a visible boundary may already be collapsed, or
        // contained in a collapsed parent. Neither is an available action.
        let alreadyHidden = false;
        folded.between(to, to, (foldFrom, foldTo) => {
          if (foldFrom <= from && foldTo >= to) {
            alreadyHidden = true;
            return false;
          }
        });
        if (alreadyHidden) return;
        // Shared endings target the outermost remaining fold.
        if (!range || from < range.from || (from === range.from && to > range.to)) range = { from, to };
      };
      for (const segment of visible) {
        if (!shouldParseQueryEditorSyntax(state.doc.length)) ensureWindowFolds(state, boundaries, segment.from, segment.to);
        if (regionFolds) {
          for (const region of regionFolds.values()) considerEnding(region.from, region.to, segment.from, segment.to);
        }
        let hasEnding = false;
        boundaries.endingFolds.between(segment.from, segment.to, () => {
          hasEnding = true;
          return false;
        });
        if (!hasEnding) continue;

        boundaries.folds.between(segment.from, segment.to, (from, to) => {
          considerEnding(from, to, segment.from, segment.to);
        });
      }
      return range;
    },
    statementBoundariesForState,
    createTrackingPlugin,
    ensureStatementCache,
    refreshNow(currentView: EditorViewType) {
      cancelStatementBoundariesRefresh();
      if (!currentView.dom.isConnected) return;
      refreshStatementBoundaries(currentView.state);
      if (codeMirrorRuntime.statementBoundariesRefreshEffect && !shouldUseQueryEditorLargeDocumentModeForSize(currentView.state.doc.length, currentView.state.doc.lines)) {
        currentView.dispatch({ effects: codeMirrorRuntime.statementBoundariesRefreshEffect.of(null) });
      }
    },
    clear: clearStatementBoundaries,
    invalidate() {
      analysisWorker.cancel();
      pendingAnalysis = null;
      statementBoundariesGeneration += 1;
    },
  };
}
