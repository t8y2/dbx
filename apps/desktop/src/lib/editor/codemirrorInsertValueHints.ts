import { StateEffect, type Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { matchDollarQuoteTag } from "@/lib/sql/semantic/tokens";
import { supportsInsertValueHints, buildInsertValueHints, expandToSqlStatementWindow, findEnclosingDollarQuoteStartInText, insertValueHintsNeedTableColumns, parseInsertValuesClauses, shiftInsertClause, type InsertValueHint, type InsertValuesClause, type TextRange } from "@/lib/sql/insertValueHints";

export const refreshInsertValueHintsEffect = StateEffect.define<null>();

/** Shared dispatch options so hint refreshes never scroll the viewport. */
export const insertValueHintsRefreshDispatchSpec = {
  scrollIntoView: false as const,
};

/** Debounce hint reparse while the user is typing / holding a key. */
const INSERT_HINT_REPARSE_DELAY_MS = 80;
/** Cap per-range span so a single multi-MB line (e.g. mysqldump INSERT) never tokenizes the whole line. */
export const MAX_INSERT_HINT_RANGE_LENGTH = 64 * 1024;
/** Cap inlay widget count so a huge multi-row INSERT never floods WebKit with tens of thousands of inline-block DOM nodes. */
export const MAX_INSERT_VALUE_HINTS = 1_000;

export interface InsertValueHintsExtensionOptions {
  isEnabled?: () => boolean;
  /** Sync cache lookup for table columns when INSERT has no explicit column list. */
  getTableColumns?: (table: string, schema?: string, database?: string) => string[] | undefined;
  /** Async loader invoked when sync cache misses; should call refresh after load. */
  requestTableColumns?: (table: string, schema?: string, database?: string) => void;
  /** SQL dialect id ("mysql", "postgres", ...) for statement-window and tokenization. Defaults to "mysql". */
  getDialectId?: () => string;
}

class InsertValueHintWidget extends WidgetType {
  constructor(readonly column: string) {
    super();
  }

  eq(other: InsertValueHintWidget) {
    return other.column === this.column;
  }

  toDOM() {
    const span = document.createElement("span");
    span.className = "cm-insert-value-hint";
    span.textContent = this.column;
    span.setAttribute("aria-hidden", "true");
    return span;
  }

  ignoreEvent() {
    return true;
  }
}

function decorationsForHints(hints: readonly InsertValueHint[]): DecorationSet {
  if (hints.length === 0) return Decoration.none;
  const deduped: InsertValueHint[] = [];
  const seenFrom = new Set<number>();
  for (const hint of [...hints].sort((a, b) => a.from - b.from || a.column.localeCompare(b.column))) {
    if (seenFrom.has(hint.from)) continue;
    seenFrom.add(hint.from);
    deduped.push(hint);
  }
  const ranges = deduped.map((hint) =>
    Decoration.widget({
      widget: new InsertValueHintWidget(hint.column),
      side: -1,
    }).range(hint.from),
  );
  return Decoration.set(ranges);
}

/** @internal Exported for unit tests. */
export function buildInsertValueHintDecorations(hints: readonly InsertValueHint[]): DecorationSet {
  return decorationsForHints(hints);
}

/** True when `pos` sits on an insert-value-hint widget anchor (value expression start). */
export function isInsertValueHintDecorationAt(decorations: DecorationSet, pos: number): boolean {
  let found = false;
  decorations.between(Math.max(0, pos - 1), pos + 1, (_from, _to, decoration) => {
    const widget = decoration.spec?.widget;
    if (widget instanceof InsertValueHintWidget) found = true;
  });
  return found;
}

type HintView = Pick<EditorView, "state" | "visibleRanges">;

const INSERT_HINT_PADDING = 32 * 1024;

// CodeMirror exposes a fragment per long line. Adjacent fragments can share
// their lexical context without parsing the same statements once per line.
function insertHintInterestRanges({ visibleRanges, state }: HintView): TextRange[] {
  const cursor = state.selection.main.head;
  const ranges: TextRange[] = [];
  let canMerge = false;
  for (const { from, to } of visibleRanges) {
    const previous = ranges[ranges.length - 1];
    const nearby = previous && from - previous.to <= INSERT_HINT_PADDING && to - previous.from <= MAX_INSERT_HINT_RANGE_LENGTH;
    // Do not merge across a possible dollar-quoted body. The probe below
    // resolves its delimiters at the endpoints of each window.
    const end = Math.min(to, from + MAX_INSERT_HINT_RANGE_LENGTH);
    const hasDollar = state.doc.sliceString(nearby ? previous.to : from, end).includes("$");
    if (nearby && canMerge && !hasDollar) {
      previous.to = to;
    } else {
      ranges.push({ from, to: end });
    }
    canMerge = !hasDollar;
  }
  // Retain the cursor probe when it lies outside the bounded ranges.
  if (!ranges.some((range) => range.from <= cursor && cursor <= range.to && !state.doc.sliceString(range.from, range.to).includes("$"))) ranges.push({ from: cursor, to: cursor });
  return ranges;
}

/** Parse INSERT hints using only local slices around interest ranges — no full-document tokenize. */
function parseClausesNearView(view: HintView, dialectId: string): InsertValuesClause[] {
  const doc = view.state.doc;
  const clauses: InsertValuesClause[] = [];
  const seenStmtStarts = new Set<number>();
  const cursor = view.state.selection.main.head;

  for (const range of insertHintInterestRanges(view)) {
    // Pull a bounded neighborhood from the doc instead of materializing the whole script
    // or an entire multi-megabyte single line.
    let sliceFrom = Math.max(0, range.from - INSERT_HINT_PADDING);
    // When the cursor sits inside a PostgreSQL dollar-quoted routine body, a slice that still
    // includes the opening $tag$ makes expandToSqlStatementWindow treat the whole body as one
    // opaque literal. Advance sliceFrom past the opening delimiter instead.
    const sliceTo = Math.min(doc.length, range.to + INSERT_HINT_PADDING);
    let dollarQuoteStart: number | null = null;
    let slice = doc.sliceString(sliceFrom, sliceTo);
    if (slice.includes("$")) {
      const probePos = Math.min(doc.length, Math.max(range.from, range.to));
      dollarQuoteStart = findEnclosingDollarQuoteStartInText(doc, probePos) ?? findEnclosingDollarQuoteStartInText(doc, range.from);
    }
    if (dollarQuoteStart !== null) {
      const openingTag = matchDollarQuoteTag(doc.sliceString(dollarQuoteStart, Math.min(doc.length, dollarQuoteStart + 64)), 0);
      if (openingTag && dollarQuoteStart + openingTag.length > sliceFrom) {
        const start = dollarQuoteStart + openingTag.length;
        slice = slice.slice(start - sliceFrom);
        sliceFrom = start;
      }
    }
    if (sliceTo <= sliceFrom) continue;
    // A following INSERT in the right padding cannot label values in this
    // range. This is common when only the ends of long rows are visible.
    if (!/insert/i.test(slice.slice(0, range.to - sliceFrom))) continue;
    const window = expandToSqlStatementWindow(slice, range.from - sliceFrom, range.to - sliceFrom, dialectId);
    if (window.to <= window.from) continue;
    const absStart = sliceFrom + window.from;
    if (seenStmtStarts.has(absStart)) continue;
    seenStmtStarts.add(absStart);
    const stmt = slice.slice(window.from, window.to);
    // Cheap reject: skip tokenize when the window clearly has no INSERT.
    if (!/\binsert\b/i.test(stmt)) continue;
    for (const clause of parseInsertValuesClauses(stmt, dialectId)) {
      // A merged range can bridge folded content. Never fetch metadata for
      // an INSERT that lies entirely inside such a gap.
      const start = absStart + clause.span.start;
      const end = absStart + clause.span.end;
      if ((cursor >= start && cursor <= end) || view.visibleRanges.some((visible) => visible.to >= start && visible.from <= end)) {
        clauses.push(shiftInsertClause(clause, absStart));
      }
    }
  }
  return clauses;
}

export function visibleInsertValueHints(view: HintView, options: InsertValueHintsExtensionOptions): InsertValueHint[] {
  return hintsForClauses(view, options, parseClausesNearView(view, options.getDialectId?.() ?? "mysql"));
}

function hintsForClauses(view: HintView, options: InsertValueHintsExtensionOptions, clauses: InsertValuesClause[]): InsertValueHint[] {
  for (const clause of clauses) {
    if (clause.columns !== null) continue;
    const cached = options.getTableColumns?.(clause.table, clause.schema, clause.database);
    if (!cached) options.requestTableColumns?.(clause.table, clause.schema, clause.database);
  }
  const hints = buildInsertValueHints(clauses, {
    resolveTableColumns: (table, schema, database) => options.getTableColumns?.(table, schema, database),
  });
  const visibleRanges = view.visibleRanges;
  const scoped = visibleRanges.length > 0 ? hints.filter((hint) => visibleRanges.some((range) => hint.from >= range.from && hint.from <= range.to)) : hints;
  return scoped.length > MAX_INSERT_VALUE_HINTS ? scoped.slice(0, MAX_INSERT_VALUE_HINTS) : scoped;
}

const pairMark = Decoration.mark({ class: "cm-insert-value-pair" });

function pairedExpressions(view: EditorView, clauses: InsertValuesClause[]): DecorationSet {
  const { head, empty } = view.state.selection.main;
  if (!empty || view.state.selection.ranges.length !== 1) return Decoration.none;
  const clause = clauses.find(({ span }) => head >= span.start && head <= span.end);
  const targets = clause?.targets;
  if (!clause || !targets?.length) return Decoration.none;
  const contains = ({ from, to }: { from: number; to?: number }) => to !== undefined && head >= from && head <= to;
  const column = targets.findIndex(contains);
  const ranges = [];
  for (const row of clause.rows) {
    if (row.length !== targets.length) continue;
    const index = column >= 0 ? column : row.findIndex(contains);
    const value = row[index];
    if (value?.to === undefined) continue;
    if (!ranges.length) ranges.push(pairMark.range(targets[index]!.from, targets[index]!.to));
    ranges.push(pairMark.range(value.from, value.to));
    if (column < 0 || ranges.length >= MAX_INSERT_VALUE_HINTS) break;
  }
  return Decoration.set(ranges);
}

const insertValueHintsTheme = EditorView.baseTheme({
  ".cm-insert-value-pair": { backgroundColor: "rgba(140, 140, 140, 0.3)", borderRadius: "2px" },
  ".cm-insert-value-hint": {
    display: "inline-block",
    marginRight: "0.35em",
    padding: "0 0.3em",
    borderRadius: "3px",
    fontSize: "0.85em",
    lineHeight: "1.2",
    verticalAlign: "baseline",
    color: "var(--cm-insert-value-hint-color, rgba(120, 120, 120, 0.95))",
    backgroundColor: "var(--cm-insert-value-hint-bg, rgba(120, 120, 120, 0.18))",
    pointerEvents: "none",
    userSelect: "none",
    fontStyle: "normal",
    fontWeight: "500",
  },
  "&dark .cm-insert-value-hint": {
    color: "var(--cm-insert-value-hint-color, rgba(180, 180, 180, 0.9))",
    backgroundColor: "var(--cm-insert-value-hint-bg, rgba(180, 180, 180, 0.16))",
  },
});

export function createInsertValueHintsExtension(options: InsertValueHintsExtensionOptions = {}): Extension {
  const plugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      pairs = Decoration.none;
      private clauses: InsertValuesClause[] = [];
      private lastEnabled = true;
      private reparseTimer: ReturnType<typeof setTimeout> | null = null;

      constructor(view: EditorView) {
        this.decorations = this.compute(view);
      }

      update(update: ViewUpdate) {
        const refreshed = update.transactions.some((tr) => tr.effects.some((effect) => effect.is(refreshInsertValueHintsEffect)));
        const enabled = options.isEnabled?.() ?? true;

        if (!enabled) {
          this.clearTimer();
          this.lastEnabled = false;
          this.decorations = this.pairs = Decoration.none;
          this.clauses = [];
          return;
        }

        // Keep widget positions valid while a debounced reparse is pending.
        if (update.docChanged) {
          this.decorations = this.decorations.map(update.changes);
          this.clauses = [];
          this.pairs = Decoration.none;
        } else if (update.selectionSet) {
          this.pairs = pairedExpressions(update.view, this.clauses);
        }

        if (refreshed || enabled !== this.lastEnabled) {
          this.clearTimer();
          this.lastEnabled = enabled;
          this.decorations = this.compute(update.view);
          return;
        }

        this.lastEnabled = enabled;
        if (update.docChanged || update.viewportChanged) {
          // Do not reparse on the hot path — key-repeat would block the UI.
          this.scheduleReparse(update.view);
        }
      }

      destroy() {
        this.clearTimer();
      }

      private scheduleReparse(view: EditorView) {
        this.clearTimer();
        this.reparseTimer = setTimeout(() => {
          this.reparseTimer = null;
          // Trigger a lightweight transaction so update() runs compute once typing pauses.
          view.dispatch({
            effects: refreshInsertValueHintsEffect.of(null),
            ...insertValueHintsRefreshDispatchSpec,
          });
        }, INSERT_HINT_REPARSE_DELAY_MS);
      }

      private clearTimer() {
        if (this.reparseTimer !== null) {
          clearTimeout(this.reparseTimer);
          this.reparseTimer = null;
        }
      }

      private compute(view: EditorView): DecorationSet {
        if (!(options.isEnabled?.() ?? true)) return Decoration.none;
        this.clauses = parseClausesNearView(view, options.getDialectId?.() ?? "mysql");
        this.pairs = pairedExpressions(view, this.clauses);
        return decorationsForHints(hintsForClauses(view, options, this.clauses));
      }
    },
    {
      decorations: (value) => value.decorations,
      provide: (plugin) => EditorView.decorations.of((view) => view.plugin(plugin)?.pairs ?? Decoration.none),
    },
  );

  // Let CodeMirror handle pointer selection near hints. Consuming mousedown
  // here prevents its drag-selection handler from starting.
  return [insertValueHintsTheme, plugin];
}

export function requestInsertValueHintsRefresh(view: EditorView) {
  view.dispatch({
    effects: refreshInsertValueHintsEffect.of(null),
    ...insertValueHintsRefreshDispatchSpec,
  });
}

export { insertValueHintsNeedTableColumns, supportsInsertValueHints };
