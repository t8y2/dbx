import type { DialectOptions } from "sql-formatter/dist/esm/dialect.js";
import { createCaseWhenExpressionFormatterClass, createRenderers, loadEngine, type SqlFormatterEngine, type SqlFormatterParamValues } from "./internals";
import { printSqlLayout, type SqlLayoutOptions } from "./printer";
import { formatTabularRightFirstKeywordStatements } from "./tabularFirstKeyword";

export type { SqlLayoutOptions } from "./printer";

/**
 * Default layout knobs: a 120-column hard wrap, element lists of up to three
 * kept on one line, a two-space indent, and joins indented one step below their
 * FROM clause.
 */
export const DEFAULT_SQL_LAYOUT_OPTIONS: SqlLayoutOptions = {
  lineWidth: 120,
  keepElementsOnOneLine: 3,
  indentWidth: 2,
  joinIndentWidth: 4,
  keywordCase: "preserve",
  logicalOperatorNewline: "before",
  linesBetweenQueries: 1,
  useTabs: false,
  fromClauseSourceOnSameLine: true,
  clauseOnOwnLine: false,
  commaPosition: "after",
  caseWhenLayout: "auto",
  newlineBeforeSemicolon: false,
};

export interface SqlLayoutRequest {
  sql: string;
  /** sql-formatter dialect key, e.g. `mysql` / `postgresql` / `plsql`. */
  language: string;
  /**
   * The dialect options to parse with, when the caller has already resolved
   * them. Parsing with anything but the caller's own dialect would make this
   * layout disagree with the statements the public formatter produces for the
   * same input — DBX's ClickHouse tweak, which keeps date-part abbreviations
   * out of the reserved list, is exactly such a case.
   */
  dialectOptions?: DialectOptions;
  /** sql-formatter `FormatOptions` (casing flags, tab width, param types, ...). */
  cfg: Record<string, unknown>;
  options?: Partial<SqlLayoutOptions>;
}

function dialectFor(engine: SqlFormatterEngine, request: SqlLayoutRequest) {
  const dialectOptions = request.dialectOptions ?? engine.dialects[request.language] ?? engine.dialects.sql;
  return engine.createDialect(dialectOptions);
}

/**
 * Formats `sql` with the default style's layout rules.
 *
 * Returns `null` when sql-formatter's internals are unavailable or the input
 * cannot be parsed, so callers can fall back to the public `format()` API
 * instead of surfacing a failure to the user.
 */
export async function formatSqlLayout(request: SqlLayoutRequest): Promise<string | null> {
  const engine = await loadEngine();
  if (!engine) return null;

  const dialect = dialectFor(engine, request);
  const options: SqlLayoutOptions = {
    ...DEFAULT_SQL_LAYOUT_OPTIONS,
    keywordCase: (request.cfg.keywordCase as SqlLayoutOptions["keywordCase"]) ?? "preserve",
    newlineBeforeSemicolon: Boolean(request.options?.newlineBeforeSemicolon ?? request.cfg.newlineBeforeSemicolon),
    ...request.options,
  };
  // `indentStyle` selects sql-formatter's tabular layouts, which pad every clause
  // to a fixed column, and `useTabs` makes it indent with tabs. The rules here
  // replace that layout and write their own indentation, so both are pinned: the
  // renderers must emit space-indented text relative to column 0, which the
  // printer then re-bases onto the column it measured.
  // The annotation keeps the index signature spread objects would otherwise lose,
  // so `paramTypes`/`params` stay readable below.
  const cfg: Record<string, unknown> = { ...request.cfg, indentStyle: "standard", useTabs: false };

  try {
    const statements = engine.parse(request.sql, dialect, (cfg.paramTypes as Record<string, unknown>) ?? {});
    return printSqlLayout(statements, {
      language: request.language,
      renderers: createRenderers(engine, dialect, cfg, new engine.Params(cfg.params as SqlFormatterParamValues), options.indentWidth, options.caseWhenLayout),
      options,
      onelineClauses: dialect.formatOptions.onelineClauses,
    });
  } catch {
    // Parse failures are the formatter's normal "not supported yet" signal; the
    // caller degrades to sql-formatter's own output or to the original text.
    return null;
  }
}

function classicIndentString(cfg: Record<string, unknown>): string {
  if (cfg.indentStyle === "tabularLeft" || cfg.indentStyle === "tabularRight") return " ".repeat(10);
  if (cfg.useTabs) return "\t";
  return " ".repeat(Math.max(1, typeof cfg.tabWidth === "number" ? cfg.tabWidth : 2));
}

/**
 * Formats `sql` with sql-formatter's classic/tabular layout while honouring an
 * explicit DBX `caseWhenLayout` override (`inline` or `newLine`).
 *
 * Returns `null` when `caseWhenLayout` is `"auto"`, when sql-formatter's
 * internals are unavailable, or when parsing fails, so callers fall back to the
 * public `format()` API.
 */
export async function formatSqlClassicCaseLayout(request: SqlLayoutRequest): Promise<string | null> {
  const caseWhenLayout = request.options?.caseWhenLayout ?? "auto";
  if (caseWhenLayout === "auto") return null;

  const engine = await loadEngine();
  if (!engine) return null;

  const dialect = dialectFor(engine, request);
  const cfg = request.cfg;
  const params = new engine.Params(cfg.params as SqlFormatterParamValues);
  const linesBetweenQueries = typeof cfg.linesBetweenQueries === "number" ? cfg.linesBetweenQueries : 1;
  const newlineBeforeSemicolon = Boolean(cfg.newlineBeforeSemicolon);
  const indent = classicIndentString(cfg);

  try {
    const statements = engine.parse(request.sql, dialect, (cfg.paramTypes as Record<string, unknown>) ?? {});
    const FormatterClass = createCaseWhenExpressionFormatterClass(engine, caseWhenLayout);
    const rendered = statements.map((statement) => {
      const layout = new FormatterClass({
        cfg,
        dialectCfg: dialect.formatOptions,
        params,
        layout: new engine.Layout(new engine.Indentation(indent)),
      }).format(statement.children);
      if (statement.hasSemicolon) {
        if (newlineBeforeSemicolon) layout.add(engine.WS.NEWLINE, ";");
        else layout.add(engine.WS.NO_NEWLINE, ";");
      }
      return layout.toString();
    });
    return rendered.join("\n".repeat(linesBetweenQueries + 1)).trimEnd();
  } catch {
    return null;
  }
}

/**
 * Formats `sql` using tabular-right alignment anchored to each statement or
 * subquery's first keyword width (matching PL/SQL Developer's Oracle beautifier).
 *
 * Returns `null` when sql-formatter's internals are unavailable or the input
 * cannot be parsed, so callers can fall back cleanly.
 */
export async function formatSqlTabularRightFirstKeyword(request: SqlLayoutRequest): Promise<string | null> {
  const engine = await loadEngine();
  if (!engine) return null;

  const dialect = dialectFor(engine, request);
  try {
    const statements = engine.parse(request.sql, dialect, (request.cfg.paramTypes as Record<string, unknown>) ?? {});
    return formatTabularRightFirstKeywordStatements(engine, dialect, request.cfg, statements, request.options?.caseWhenLayout ?? "auto");
  } catch {
    return null;
  }
}
