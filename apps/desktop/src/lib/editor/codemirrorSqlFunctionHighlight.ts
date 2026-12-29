import type { Text } from "@codemirror/state";
import type { Tree } from "@lezer/common";

/**
 * Function-call highlighting for the SQL grammar.
 *
 * `@codemirror/lang-sql` never emits `tags.function(...)`: a call such as
 * `count(*)` parses as `Keyword "count"` followed by a sibling `Parens`, and
 * `nvl(a, b)` parses as `Identifier "nvl"` followed by `Parens`. The grammar has
 * no distinct call node, so the theme's `tags.function` rule can never match and
 * the custom "function" colour is dead. This module recovers the distinction
 * syntactically: a name token immediately followed by `(` is a call, unless the
 * word is a clause keyword that legitimately takes parentheses (`IN (...)`,
 * `VALUES (...)`, `OVER (...)`) or sits in table/object position
 * (`INSERT INTO t (a, b)`).
 *
 * Dialect `Builtin` words are deliberately not handled here: the project
 * already colours them through the builtin token (#7950), so re-tagging them
 * would undo that distinction.
 */

/** Node names that can name a function call. */
const FUNCTION_TOKEN_NODES = new Set(["Identifier", "Keyword"]);

/**
 * Words that can be followed by `(` without being a function call: clause and
 * conditional keywords plus window/pivot/table modifiers.
 */
const NON_FUNCTION_PAREN_WORDS = new Set([
  "add",
  "all",
  "and",
  "any",
  "apply",
  "as",
  "asc",
  "begin",
  "bernoulli",
  "between",
  "body",
  "by",
  "case",
  "check",
  "cluster",
  "conflict",
  "constraint",
  "cross",
  "declare",
  "default",
  "define",
  "desc",
  "distinct",
  "distribute",
  "drop",
  "else",
  "elseif",
  "elsif",
  "enum",
  "except",
  "excluding",
  "exec",
  "execute",
  "exists",
  "filter",
  "for",
  "foreign",
  "from",
  "full",
  "function",
  "group",
  "groups",
  "having",
  "if",
  "ignore",
  "in",
  "including",
  "index",
  "inherits",
  "inner",
  "insert",
  "intersect",
  "into",
  "is",
  "join",
  "keep",
  "key",
  "lateral",
  "like",
  "limit",
  "loop",
  "matching",
  "merge",
  "minus",
  "modify",
  "natural",
  "next",
  "not",
  "null",
  "nulls",
  "offset",
  "on",
  "only",
  "option",
  "or",
  "order",
  "outer",
  "over",
  "package",
  "partition",
  "percent",
  "pivot",
  "primary",
  "prior",
  "procedure",
  "qualify",
  "range",
  "references",
  "respect",
  "return",
  "returning",
  "row",
  "rows",
  "sample",
  "select",
  "sequence",
  "set",
  "sets",
  "some",
  "sort",
  "straight_join",
  "subpartition",
  "synonym",
  "table",
  "tablesample",
  "than",
  "then",
  "ties",
  "top",
  "trigger",
  "true",
  "false",
  "type",
  "union",
  "unique",
  "unpivot",
  "update",
  "using",
  "values",
  "view",
  "when",
  "where",
  "while",
  "window",
  "with",
  "within",
]);

/**
 * A name in table/object position may be followed by a column list, e.g.
 * `INSERT INTO t (a, b)` or `CREATE TABLE t (a int)`. That name is not a call.
 * The word must directly introduce the name: `type, count(` is still a call.
 */
const TABLE_POSITION_PRECEDING_WORDS = new Set(["alter", "apply", "create", "exists", "from", "function", "index", "insert", "into", "join", "key", "merge", "package", "procedure", "recursive", "references", "sequence", "synonym", "table", "trigger", "truncate", "type", "update", "view", "with"]);

/** What may sit between a name and the word that introduces it. */
function isNameSeparator(text: string): boolean {
  // Scan once. Repeated whitespace groups backtrack exponentially when a
  // deeply indented line starts with punctuation before a function call.
  let pos = 0;
  while (pos < text.length) {
    if (/\s/.test(text[pos])) {
      pos++;
    } else if (text.startsWith("--", pos)) {
      const end = text.indexOf("\n", pos + 2);
      if (end < 0) return true;
      pos = end + 1;
    } else if (text.startsWith("/*", pos)) {
      const end = text.indexOf("*/", pos + 2);
      if (end < 0) return false;
      pos = end + 2;
    } else {
      return false;
    }
  }
  return true;
}

/** What may sit between two segments of a dotted name. */
const DOTTED_NAME_SEPARATION = /^\s*\.\s*$/;

type SqlNameToken = { text: string; from: number; to: number };

/**
 * The word that introduces a name: `INTO t (` → `into`, `INTO hr.t (` → `into`.
 * `undefined` when no adjacent word introduces it — `type, count(`,
 * `SET type = f(`.
 */
function introducingWord(doc: Text, tokens: SqlNameToken[], index: number): string | undefined {
  let head = index;
  // `schema.func(`: the candidate is the last segment; its position is that of the whole dotted name.
  while (head > 0 && DOTTED_NAME_SEPARATION.test(doc.sliceString(tokens[head - 1].to, tokens[head].from))) head -= 1;
  if (head === 0) return undefined;
  const before = tokens[head - 1];
  return isNameSeparator(doc.sliceString(before.to, tokens[head].from)) ? before.text : undefined;
}

/** How far past a name to look for the opening parenthesis. */
const MAX_PAREN_LOOKAHEAD = 64;

export interface SqlFunctionNameRange {
  from: number;
  to: number;
}

/** Whether the next non-whitespace character after `pos` is `(`. */
function followedByOpenParen(doc: Text, pos: number): boolean {
  const text = doc.sliceString(pos, Math.min(pos + MAX_PAREN_LOOKAHEAD, doc.length));
  for (const ch of text) {
    if (ch === "(") return true;
    if (ch !== " " && ch !== "\t" && ch !== "\n" && ch !== "\r") return false;
  }
  return false;
}

/**
 * Ranges of SQL function-call names within `[from, to)`, in document order.
 * Only `Identifier` and `Keyword` tokens are collected; punctuation, operators,
 * numbers and strings are skipped so `a.count(x)` and `x = count(y)` still
 * resolve.
 */
export function sqlFunctionNameRanges(tree: Tree, doc: Text, from = 0, to: number = doc.length): SqlFunctionNameRange[] {
  // Avoid walking every identifier in a viewport with no calls. A token
  // straddling the right edge can still be followed by a parenthesis.
  if (to - from <= 32_768 && !doc.sliceString(from, Math.min(doc.length, to + MAX_PAREN_LOOKAHEAD)).includes("(") && (to === doc.length || tree.resolveInner(to, -1).to <= to)) return [];
  const tokens: SqlNameToken[] = [];
  tree.iterate({
    from,
    to,
    enter(ref) {
      if (!FUNCTION_TOKEN_NODES.has(ref.name) || ref.node.firstChild) return;
      tokens.push({ text: doc.sliceString(ref.from, ref.to).toLowerCase(), from: ref.from, to: ref.to });
    },
  });

  const ranges: SqlFunctionNameRange[] = [];
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (NON_FUNCTION_PAREN_WORDS.has(token.text)) continue;
    if (!followedByOpenParen(doc, token.to)) continue;
    const introducer = introducingWord(doc, tokens, index);
    if (introducer !== undefined && TABLE_POSITION_PRECEDING_WORDS.has(introducer)) continue;
    ranges.push({ from: token.from, to: token.to });
  }
  return ranges;
}

export const SQL_FUNCTION_NAME_CLASS = "cm-sql-function-name";

interface SqlFunctionHighlightDeps {
  ViewPlugin: typeof import("@codemirror/view").ViewPlugin;
  Decoration: typeof import("@codemirror/view").Decoration;
  syntaxTree: typeof import("@codemirror/language").syntaxTree;
}

type EditorViewType = import("@codemirror/view").EditorView;
type DecorationSet = import("@codemirror/view").DecorationSet;

/**
 * Marks function-call names with {@link SQL_FUNCTION_NAME_CLASS}. Only the
 * built-in/custom editor themes style that class, so third-party themes are
 * untouched and keep their existing token colours.
 */
export function createSqlFunctionHighlight({ ViewPlugin, Decoration, syntaxTree }: SqlFunctionHighlightDeps): import("@codemirror/state").Extension {
  const decoration = Decoration.mark({ class: SQL_FUNCTION_NAME_CLASS });

  function buildDecorations(view: EditorViewType): DecorationSet {
    const tree = syntaxTree(view.state);
    const ranges: SqlFunctionNameRange[] = [];
    for (const visible of view.visibleRanges) {
      ranges.push(...sqlFunctionNameRanges(tree, view.state.doc, visible.from, visible.to));
    }
    ranges.sort((left, right) => left.from - right.from);
    return Decoration.set(ranges.map((range) => decoration.range(range.from, range.to)));
  }

  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorViewType) {
        this.decorations = buildDecorations(view);
      }
      update(update: import("@codemirror/view").ViewUpdate) {
        if (!update.docChanged && !update.viewportChanged && syntaxTree(update.startState) === syntaxTree(update.state)) return;
        this.decorations = buildDecorations(update.view);
      }
    },
    { decorations: (plugin) => plugin.decorations },
  );
}

/**
 * For editors that load CodeMirror lazily: the DDL viewers and the schema
 * deploy step. This module only has type imports, so importing it does not
 * pull CodeMirror into the startup graph.
 */
export async function loadSqlFunctionHighlight(): Promise<import("@codemirror/state").Extension> {
  const [{ ViewPlugin, Decoration }, { syntaxTree }] = await Promise.all([import("@codemirror/view"), import("@codemirror/language")]);
  return createSqlFunctionHighlight({ ViewPlugin, Decoration, syntaxTree });
}
