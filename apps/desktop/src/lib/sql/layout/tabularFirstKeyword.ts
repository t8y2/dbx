import type { Dialect } from "sql-formatter/dist/esm/dialect.js";
import type Layout from "sql-formatter/dist/esm/formatter/Layout.js";
import type { WS } from "sql-formatter/dist/esm/formatter/Layout.js";
import type Params from "sql-formatter/dist/esm/formatter/Params.js";
import type { AstNode, ClauseNode, KeywordNode, StatementNode } from "sql-formatter/dist/esm/parser/ast.js";
import { createCaseWhenExpressionFormatterClass, type SqlFormatterEngine, type SqlFormatterParamValues } from "./internals";
import { bodyKeywordNode } from "./primitives";
import type { SqlFormatterCaseWhenLayout } from "../sqlFormatterConfig";

const TABULAR_TOKEN_TYPES = new Set(["AND", "OR", "XOR", "RESERVED_CLAUSE", "RESERVED_SELECT", "RESERVED_SET_OPERATION", "RESERVED_JOIN", "LIMIT"]);

const PRELUDE_CLAUSE_RE = /^(?:WITH(?:\s+RECURSIVE)?|BEGIN|DECLARE|EXCEPTION)$/i;
const PRIMARY_DML_CLAUSE_RE = /^(?:SELECT|INSERT|UPDATE|DELETE|MERGE|REPLACE|VALUES)\b/i;

/** Length of the first space-delimited word of a clause/operator keyword. */
export function firstKeywordWordLength(keyword: string): number {
  const trimmed = keyword.trim();
  const spaceIndex = trimmed.indexOf(" ");
  return spaceIndex >= 0 ? spaceIndex : trimmed.length;
}

/**
 * Right-aligns a keyword against `anchorWidth` (the width of the block's first
 * keyword, e.g. 6 for `SELECT`).
 *
 * - Single-word (or short) keywords right-align their end to `anchorWidth`:
 *   `SELECT` -> `SELECT`, `FROM` -> `  FROM`, `WHERE` -> ` WHERE`, `AND` -> `   AND`.
 * - Multi-word keywords wider than `anchorWidth` right-align their first word
 *   instead of widening the whole alignment column:
 *   `GROUP BY` -> ` GROUP BY`, `ORDER BY` -> ` ORDER BY`, `LEFT JOIN` -> `  LEFT JOIN`,
 *   `INNER JOIN` -> ` INNER JOIN`, `UNION ALL` -> ` UNION ALL`, `SELECT DISTINCT` -> `SELECT DISTINCT`.
 */
export function padTabularRightFirstKeyword(keyword: string, anchorWidth: number): string {
  const spaceIndex = keyword.indexOf(" ");
  if (spaceIndex >= 0 && keyword.length > anchorWidth) {
    const firstWord = keyword.slice(0, spaceIndex);
    const rest = keyword.slice(spaceIndex);
    return `${" ".repeat(Math.max(0, anchorWidth - firstWord.length))}${firstWord}${rest}`;
  }
  return `${" ".repeat(Math.max(0, anchorWidth - keyword.length))}${keyword}`;
}

/**
 * Resolves the right-alignment anchor width for a block's clauses (a statement
 * body or a parenthesized subquery).
 *
 * When a block starts with a prelude clause (`WITH`, `BEGIN`, `DECLARE`,
 * `EXCEPTION`) followed by a primary query/DML clause (`SELECT`, `INSERT`,
 * `UPDATE`, `DELETE`, `MERGE`, ...), the primary clause anchors the block so
 * CTEs and PL/SQL blocks still align `SELECT`/`FROM`/`WHERE`/`AND`/`GROUP BY`
 * to `SELECT`'s width rather than shrinking to `WITH` (4 chars).
 */
export function firstKeywordAnchorWidth(nodes: AstNode[], renderKeyword: (kw: KeywordNode) => string): number {
  let firstWidth = 0;
  let startsWithPrelude = false;

  for (const node of nodes) {
    const kwNode = bodyKeywordNode(node);
    if (!kwNode) continue;
    const text = renderKeyword(kwNode);
    const width = firstKeywordWordLength(text);
    if (firstWidth === 0) {
      firstWidth = width;
      startsWithPrelude = PRELUDE_CLAUSE_RE.test(text.trim());
      if (!startsWithPrelude) return firstWidth;
    } else if (startsWithPrelude && PRIMARY_DML_CLAUSE_RE.test(text.trim())) {
      return width;
    }
  }

  return firstWidth;
}

function renderKeywordWithCase(kw: KeywordNode, keywordCase: unknown): string {
  switch (keywordCase) {
    case "upper":
      return kw.text.toUpperCase();
    case "lower":
      return kw.text.toLowerCase();
    case "preserve":
    default:
      return kw.raw ? kw.raw.replace(/\s+/g, " ") : kw.text;
  }
}

interface ExpressionFormatterBase {
  cfg: Record<string, unknown>;
  dialectCfg: Dialect["formatOptions"];
  params: InstanceType<typeof Params>;
  layout: Layout;
  inline: boolean;
  enclosingParenthesis?: string;
  format(nodes: AstNode[]): Layout;
  formatClauseInTabularStyle(node: ClauseNode): void;
  formatComma(node: AstNode): void;
  formatLogicalOperator(node: KeywordNode): void;
  formatSubExpression(nodes: AstNode[], enclosingParenthesis?: string): Layout;
  showKw(node: KeywordNode): string;
  showNonTabularKw(node: KeywordNode): string;
  showFunctionKw(node: KeywordNode): string;
  showNonTabularFunctionKw(node: KeywordNode): string;
}

type ExpressionFormatterBaseCtor = new (args: { cfg: Record<string, unknown>; dialectCfg: Dialect["formatOptions"]; params: InstanceType<typeof Params>; layout: Layout; inline?: boolean; enclosingParenthesis?: string }) => ExpressionFormatterBase;

function createFirstKeywordFormatterClass(engine: SqlFormatterEngine, caseWhenLayout: SqlFormatterCaseWhenLayout) {
  const Base = createCaseWhenExpressionFormatterClass(engine, caseWhenLayout) as unknown as ExpressionFormatterBaseCtor;
  const ws: typeof WS = engine.WS;

  return class FirstKeywordTabularExpressionFormatter extends Base {
    private readonly anchorWidth: number;
    private readonly indentAnchorWidth: number;
    private readonly clauseExtraIndent: number;

    constructor(args: { cfg: Record<string, unknown>; dialectCfg: Dialect["formatOptions"]; params: InstanceType<typeof Params>; layout: Layout; inline?: boolean; enclosingParenthesis?: string; anchorWidth: number; indentAnchorWidth: number; clauseExtraIndent?: number }) {
      super(args);
      this.anchorWidth = args.anchorWidth;
      this.indentAnchorWidth = args.indentAnchorWidth;
      this.clauseExtraIndent = args.clauseExtraIndent ?? 0;
    }

    private formatChildren(nodes: AstNode[], enclosingParenthesis: string | undefined, clauseExtraIndent: number): Layout {
      const subAnchorWidth = enclosingParenthesis !== undefined ? firstKeywordAnchorWidth(nodes, (kw) => renderKeywordWithCase(kw, this.cfg.keywordCase)) || this.anchorWidth : this.anchorWidth;
      return new FirstKeywordTabularExpressionFormatter({
        cfg: this.cfg,
        dialectCfg: this.dialectCfg,
        params: this.params,
        layout: this.layout,
        inline: this.inline,
        enclosingParenthesis,
        anchorWidth: subAnchorWidth,
        indentAnchorWidth: this.indentAnchorWidth,
        clauseExtraIndent,
      }).format(nodes);
    }

    override formatClauseInTabularStyle(node: ClauseNode): void {
      const rendered = this.showKw(node.nameKw);
      const extraIndent = Math.max(0, rendered.length - this.indentAnchorWidth);
      this.layout.add(ws.NEWLINE, ws.INDENT, rendered, ws.SPACE);
      this.layout.indentation.increaseTopLevel();
      this.layout = this.formatChildren(node.children, this.enclosingParenthesis, extraIndent);
      this.layout.indentation.decreaseTopLevel();
    }

    override formatComma(_node: AstNode): void {
      if (!this.inline) {
        this.layout.add(ws.NO_SPACE, ",", ws.NEWLINE, ws.INDENT);
        if (this.clauseExtraIndent > 0) {
          for (let i = 0; i < this.clauseExtraIndent; i += 1) {
            this.layout.add(ws.SPACE);
          }
        }
      } else {
        this.layout.add(ws.NO_SPACE, ",", ws.SPACE);
      }
    }

    override formatLogicalOperator(node: KeywordNode): void {
      if (this.cfg.logicalOperatorNewline === "before") {
        this.layout.indentation.decreaseTopLevel();
        this.layout.add(ws.NEWLINE, ws.INDENT, this.showKw(node), ws.SPACE);
        this.layout.indentation.increaseTopLevel();
      } else {
        this.layout.add(this.showNonTabularKw(node), ws.NEWLINE, ws.INDENT);
      }
    }

    override formatSubExpression(nodes: AstNode[], enclosingParenthesis = this.enclosingParenthesis): Layout {
      return this.formatChildren(nodes, enclosingParenthesis, 0);
    }

    override showKw(node: KeywordNode): string {
      const text = this.showNonTabularKw(node);
      if (TABULAR_TOKEN_TYPES.has(node.tokenType)) {
        return padTabularRightFirstKeyword(text, this.anchorWidth);
      }
      return text;
    }

    override showFunctionKw(node: KeywordNode): string {
      const text = this.showNonTabularFunctionKw(node);
      if (TABULAR_TOKEN_TYPES.has(node.tokenType)) {
        return padTabularRightFirstKeyword(text, this.anchorWidth);
      }
      return text;
    }
  };
}

/**
 * Formats already-parsed statements in tabular-right first-keyword style
 * (PL/SQL Developer Oracle beautifier alignment).
 */
export function formatTabularRightFirstKeywordStatements(engine: SqlFormatterEngine, dialect: Dialect, cfg: Record<string, unknown>, statements: StatementNode[], caseWhenLayout: SqlFormatterCaseWhenLayout = "auto"): string {
  const FormatterClass = createFirstKeywordFormatterClass(engine, caseWhenLayout);
  const tabularCfg: Record<string, unknown> = { ...cfg, indentStyle: "tabularRight", useTabs: false };
  const params = new engine.Params(tabularCfg.params as SqlFormatterParamValues);
  const linesBetweenQueries = typeof tabularCfg.linesBetweenQueries === "number" ? tabularCfg.linesBetweenQueries : 1;
  const newlineBeforeSemicolon = Boolean(tabularCfg.newlineBeforeSemicolon);

  const rendered = statements.map((statement) => {
    const anchorWidth = firstKeywordAnchorWidth(statement.children, (kw) => renderKeywordWithCase(kw, tabularCfg.keywordCase)) || 6;
    const layout = new FormatterClass({
      cfg: tabularCfg,
      dialectCfg: dialect.formatOptions,
      params,
      layout: new engine.Layout(new engine.Indentation(" ".repeat(anchorWidth + 1))),
      anchorWidth,
      indentAnchorWidth: anchorWidth,
    }).format(statement.children);

    if (statement.hasSemicolon) {
      if (newlineBeforeSemicolon) layout.add(engine.WS.NEWLINE, ";");
      else layout.add(engine.WS.NO_NEWLINE, ";");
    }
    return layout.toString();
  });

  return rendered.join("\n".repeat(linesBetweenQueries + 1)).trimEnd();
}
