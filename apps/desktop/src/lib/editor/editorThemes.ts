import type { Extension } from "@codemirror/state";
import { isMacOS } from "@/lib/backend/platform";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { withMacSqlTokenColors } from "./macSqlTokenColors";
import type { EditorTheme, CustomThemeColors } from "@/stores/settingsStore";
import { EDITOR_FONT_FAMILY_CSS_VAR } from "@/lib/app/appFonts";
import { DEFAULT_SQL_EDITOR_LINE_HEIGHT, SQL_EDITOR_LINE_HEIGHT_CSS_VAR } from "./sqlEditorLineHeight";
import type { AppThemeAppearance, AppThemePalette } from "@/lib/app/appTheme";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags } from "@lezer/highlight";

export { editorThemeAppearanceFor } from "@/lib/editor/editorThemeSettings";

// @codemirror/lang-sql tags dialect builtin-list words (COUNT, DATE_FORMAT, ...) as
// standard(name) — not standard(variableName), which is a *child* tag of name and so never
// matches a token tagged with the parent. Shared so both editor theme builders below stay in
// sync with what the SQL tokenizer actually emits.
export const SQL_BUILTIN_HIGHLIGHT_TAG = tags.standard(tags.name);

// @codemirror/lang-sql tags quoted identifiers (e.g. `col`, "col", [col]) as
// special(string) by default. In SQL, quoted identifiers represent columns, tables,
// and database objects — not string literals (#12122). Both the SQL dialect parser
// configuration and DBX theme highlight styles map this token to identifier/variable
// color instead of string literal color.
export const SQL_QUOTED_IDENTIFIER_HIGHLIGHT_TAG = tags.special(tags.string);

type CodeMirrorStyleSpec = Parameters<typeof import("@codemirror/view").EditorView.theme>[0];
type CodeMirrorViewConstructor = typeof import("@codemirror/view").EditorView;

const MAX_CACHED_EDITOR_THEMES = 256;
const editorThemeCache = new WeakMap<CodeMirrorViewConstructor, Map<string, Extension>>();

// style-mod retains mounted modules on the document after editor destruction.
// Reuse their identities across tab restores and short-lived editor instances
// so identical settings do not append another copy of the CSS on every visit.
function cachedEditorTheme(EditorView: CodeMirrorViewConstructor, key: string, build: () => Extension): Extension {
  let cache = editorThemeCache.get(EditorView);
  if (!cache) editorThemeCache.set(EditorView, (cache = new Map()));
  const existing = cache.get(key);
  if (existing !== undefined) {
    cache.delete(key);
    cache.set(key, existing);
    return existing;
  }
  const extension = build();
  if (cache.size >= MAX_CACHED_EDITOR_THEMES) cache.delete(cache.keys().next().value!);
  cache.set(key, extension);
  return extension;
}
type LucideIconNode = Array<[string, Record<string, string>]>;

export const EDITOR_FONT_SIZE_CSS_VAR = "--dbx-editor-font-size";
export { EDITOR_FONT_FAMILY_CSS_VAR };
export const SQL_TABLE_COLOR_CSS_VAR = "--dbx-sql-table-color";
export const SQL_SCHEMA_COLOR_CSS_VAR = "--dbx-sql-schema-color";
export const SQL_ALIAS_COLOR_CSS_VAR = "--dbx-sql-alias-color";
const EDITOR_SELECTION_BACKGROUND_CSS_VAR = "--dbx-editor-selection-background";

function normalizeOptionalSqlSemanticColor(color?: string): string | undefined {
  const trimmed = color?.trim();
  return trimmed ? trimmed : undefined;
}

function optionalSqlSemanticColorVars(schemaColor?: string, aliasColor?: string): Record<string, string> {
  return {
    ...(schemaColor ? { [SQL_SCHEMA_COLOR_CSS_VAR]: schemaColor } : {}),
    ...(aliasColor ? { [SQL_ALIAS_COLOR_CSS_VAR]: aliasColor } : {}),
  };
}

// Emit schema/alias color overrides only when explicitly configured by the active
// theme so unset themes inherit the underlying field/identifier highlight color
// without CSS var() falling back to invalid-at-computed-value-time `inherit`.
function optionalSqlSemanticColorRules(schemaColor?: string, aliasColor?: string): CodeMirrorStyleSpec {
  return {
    ...(schemaColor
      ? {
          ".cm-sql-schema-name, .cm-sql-schema-name *": {
            color: `var(${SQL_SCHEMA_COLOR_CSS_VAR}) !important`,
          },
        }
      : {}),
    ...(aliasColor
      ? {
          ".cm-sql-table-alias, .cm-sql-table-alias *": {
            color: `var(${SQL_ALIAS_COLOR_CSS_VAR}) !important`,
          },
        }
      : {}),
  };
}

export function createRunStatementButtonDom(ariaLabel = "Execute statement"): HTMLButtonElement {
  const marker = document.createElement("button");
  marker.className = "cm-run-statement-marker cm-run-statement-marker--active";
  marker.setAttribute("type", "button");
  marker.setAttribute("aria-label", ariaLabel);
  marker.innerHTML =
    '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 5a2 2 0 0 1 3.008-1.728l11.997 6.998a2 2 0 0 1 .003 3.458l-12 7A2 2 0 0 1 5 19z"></path></svg>';
  return marker;
}

export function createRunCodeBlockButtonDom(ariaLabel = "Execute code block"): HTMLButtonElement {
  const marker = document.createElement("button");
  marker.className = "cm-run-statement-marker cm-run-statement-marker--code-block";
  marker.setAttribute("type", "button");
  marker.setAttribute("aria-label", ariaLabel);
  marker.title = ariaLabel;
  marker.dataset.codeBlockMarker = "true";
  marker.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="18" x="3" y="3" rx="3"></rect><path d="m9 8 6 4-6 4Z"></path></svg>';
  return marker;
}

export function sqlSemanticHighlightTheme(EditorView: typeof import("@codemirror/view").EditorView): Extension {
  return cachedEditorTheme(EditorView, "sql-semantic", () =>
    EditorView.theme({
      ".cm-sql-unused-output, .cm-sql-unused-output *": {
        color: "var(--muted-foreground, #808080) !important",
      },
      ".cm-sql-table-name, .cm-sql-table-name *": {
        // Built-in CodeMirror themes do not define the editor-specific table color
        // variable. Keep semantic table names visible there as well, while custom
        // and IDE themes continue to use their configured table color.
        color: `var(${SQL_TABLE_COLOR_CSS_VAR}, #b4530b) !important`,
      },
    }),
  );
}

// MongoDB and other shell-style editors keep the SQL grammar, so their `//` comments are decorated
// manually. The decoration carries the active theme's comment highlight class, so it only has to
// keep the SQL grammar's colours from leaking through on the tokens it wraps.
export function shellLineCommentTheme(EditorView: typeof import("@codemirror/view").EditorView): Extension {
  return cachedEditorTheme(EditorView, "shell-comment", () =>
    EditorView.theme({
      ".cm-shell-line-comment": {
        fontStyle: "italic",
      },
      ".cm-shell-line-comment *": {
        color: "inherit !important",
        fontStyle: "italic",
      },
    }),
  );
}

const SUPPORTS_COLOR_MIX = typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("color", "color-mix(in oklch, black 50%, white)");
const SUPPORTS_OKLCH = typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("color", "oklch(0.62 0.19 255)");

// ==================== 自定义主题配置 ====================
// 在这里修改你喜欢的颜色！

const customThemeColors = {
  lineNumber: "#6c7086", // 行号颜色
  lineNumberActive: "#cdd6f4", // 当前行号颜色
  selection: "#313244", // 选中文本背景
  cursor: "#f5e0dc", // 光标颜色

  // 语法高亮颜色
  keyword: "#cba6f7", // 关键字 (SELECT, FROM, WHERE 等)
  string: "#a6e3a1", // 字符串
  number: "#fab387", // 数字
  comment: "#6c7086", // 注释
  type: "#89b4fa", // 类型 (INTEGER, TEXT 等)
  variable: "#f38ba8", // 变量
  function: "#89dceb", // 函数
  operator: "#89b4fa", // 运算符
  punctuation: "#9399b2", // 标点符号
  property: "#f9e2af", // 属性/字段名
  tag: "#cba6f7", // XML/HTML 标签
  attribute: "#fab387", // 属性名
  className: "#f9e2af", // 类名

  // UI 元素
  gutterBackground: "#181825", // 侧边栏背景
  activeLine: "#313244", // 当前行高亮
  matchingBracket: "#45475a", // 匹配括号背景

  // 特殊
  builtin: "#89dceb", // 内置函数
  meta: "#cdd6f4", // 元信息
  invalid: "#f38ba8", // 无效字符
};

export function resolveCustomThemeBackgrounds(colors?: Pick<CustomThemeColors, "background" | "gutterBackground">, isDark: boolean = true): { background: string; gutterBackground: string } {
  return {
    background: colors?.background ?? (isDark ? "#1e1e2e" : "#fafafa"),
    gutterBackground: colors?.gutterBackground ?? colors?.background ?? customThemeColors.gutterBackground,
  };
}

/** 创建自定义 CodeMirror 主题 */
function createCustomTheme(EditorView: typeof import("@codemirror/view").EditorView, colors?: CustomThemeColors, isDark: boolean = true): Extension {
  const colorEntries = Object.entries(colors ?? {})
    .filter(([, value]) => value !== undefined)
    .sort(([left], [right]) => left.localeCompare(right));
  return cachedEditorTheme(EditorView, `custom:${JSON.stringify([isDark, colorEntries])}`, () => buildCustomTheme(EditorView, colors, isDark));
}

function buildCustomTheme(EditorView: CodeMirrorViewConstructor, colors: CustomThemeColors | undefined, isDark: boolean): Extension {
  // 根据系统主题设置默认背景色和前景色
  const backgrounds = resolveCustomThemeBackgrounds(colors, isDark);
  const defaultColors = { background: backgrounds.background, foreground: isDark ? "#cdd6f4" : "#242424" };

  const c = { ...defaultColors, ...customThemeColors, ...colors, gutterBackground: backgrounds.gutterBackground };

  // 映射用户自定义属性名到 CodeMirror 内部属性名
  if (colors) {
    if (colors.field) {
      c.variable = colors.field;
      c.property = colors.field;
    }
  }
  const tableColor = colors?.table || c.property;
  const schemaColor = normalizeOptionalSqlSemanticColor(colors?.schema);
  const aliasColor = normalizeOptionalSqlSemanticColor(colors?.alias);

  const theme = EditorView.theme(
    {
      "&": {
        backgroundColor: c.background,
        color: c.foreground,
        [EDITOR_SELECTION_BACKGROUND_CSS_VAR]: c.selection,
        [SQL_TABLE_COLOR_CSS_VAR]: tableColor,
        ...optionalSqlSemanticColorVars(schemaColor, aliasColor),
      },
      ...optionalSqlSemanticColorRules(schemaColor, aliasColor),
      ".cm-content": {
        caretColor: c.cursor,
      },
      ".cm-cursor": {
        borderLeftColor: c.cursor,
      },
      "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": {
        backgroundColor: c.selection,
      },
      ".cm-activeLine": {
        backgroundColor: c.activeLine,
      },
      ".cm-gutters": {
        backgroundColor: c.gutterBackground,
        color: c.lineNumber,
        borderRight: "1px solid #313244",
      },
      ".cm-activeLineGutter": {
        backgroundColor: c.activeLine,
        color: c.lineNumberActive,
      },
      ".cm-matchingBracket": {
        backgroundColor: c.matchingBracket,
        outline: "none",
      },
      // The SQL grammar never tags function calls, so a decoration layer marks
      // them (see codemirrorSqlFunctionHighlight.ts). Third-party themes do not
      // define this rule, so their token colours are unchanged.
      ".cm-sql-function-name, .cm-sql-function-name *": {
        color: `${c.function} !important`,
      },
    },
    { dark: isDark },
  );

  const highlightStyle = HighlightStyle.define([
    { tag: tags.keyword, color: c.keyword },
    { tag: tags.controlKeyword, color: c.keyword },
    { tag: tags.definitionKeyword, color: c.keyword },
    { tag: tags.moduleKeyword, color: c.keyword },
    { tag: tags.operatorKeyword, color: c.keyword },
    { tag: tags.string, color: c.string },
    { tag: SQL_QUOTED_IDENTIFIER_HIGHLIGHT_TAG, color: c.variable },
    { tag: tags.number, color: c.number },
    { tag: tags.integer, color: c.number },
    { tag: tags.float, color: c.number },
    { tag: tags.comment, color: c.comment, fontStyle: "italic" },
    { tag: tags.lineComment, color: c.comment, fontStyle: "italic" },
    { tag: tags.blockComment, color: c.comment, fontStyle: "italic" },
    { tag: tags.typeName, color: c.type },
    { tag: tags.typeOperator, color: c.type },
    { tag: tags.name, color: c.variable }, // ← 添加：普通标识符（字段名、表名等）
    { tag: tags.variableName, color: c.variable },
    { tag: tags.definition(tags.variableName), color: c.variable },
    { tag: tags.function(tags.variableName), color: c.function },
    { tag: tags.function(tags.propertyName), color: c.function },
    { tag: SQL_BUILTIN_HIGHLIGHT_TAG, color: c.builtin },
    { tag: tags.propertyName, color: c.property },
    { tag: tags.operator, color: c.operator },
    { tag: tags.compareOperator, color: c.operator },
    { tag: tags.logicOperator, color: c.operator },
    { tag: tags.arithmeticOperator, color: c.operator },
    { tag: tags.punctuation, color: c.punctuation },
    { tag: tags.paren, color: c.punctuation },
    { tag: tags.brace, color: c.punctuation },
    { tag: tags.bracket, color: c.punctuation },
    { tag: tags.tagName, color: c.tag },
    { tag: tags.attributeName, color: c.attribute },
    { tag: tags.attributeValue, color: c.string },
    { tag: tags.className, color: c.className },
    { tag: tags.bool, color: c.keyword },
    { tag: tags.null, color: c.keyword },
    { tag: tags.meta, color: c.meta },
    { tag: tags.invalid, color: c.invalid },
    { tag: tags.heading, color: c.keyword, fontWeight: "bold" },
    { tag: tags.heading1, color: c.keyword, fontWeight: "bold" },
    { tag: tags.heading2, color: c.keyword, fontWeight: "bold" },
    { tag: tags.heading3, color: c.keyword, fontWeight: "bold" },
    { tag: tags.strong, color: c.foreground, fontWeight: "bold" },
    { tag: tags.emphasis, color: c.foreground, fontStyle: "italic" },
    { tag: tags.link, color: c.type, textDecoration: "underline" },
    { tag: tags.url, color: c.type, textDecoration: "underline" },
    { tag: tags.labelName, color: c.property },
    { tag: tags.namespace, color: c.className },
    { tag: tags.macroName, color: c.function },
    { tag: tags.literal, color: c.string },
    { tag: tags.regexp, color: c.string },
    { tag: tags.escape, color: c.string },
    { tag: tags.processingInstruction, color: c.keyword },
    { tag: tags.inserted, color: c.string },
    { tag: tags.deleted, color: c.invalid },
    { tag: tags.changed, color: c.property },
    { tag: tags.self, color: c.keyword },
    { tag: tags.derefOperator, color: c.operator },
    { tag: tags.unit, color: c.type },
    { tag: tags.angleBracket, color: c.punctuation },
    { tag: tags.annotation, color: c.property },
    { tag: tags.modifier, color: c.keyword },
    { tag: tags.list, color: c.foreground },
    { tag: tags.quote, color: c.string, fontStyle: "italic" },
    { tag: tags.monospace, color: c.foreground },
    { tag: tags.strikethrough, color: c.invalid, textDecoration: "line-through" },
    { tag: tags.contentSeparator, color: c.operator },
    { tag: tags.special(tags.name), color: c.builtin },
  ]);

  return [theme, syntaxHighlighting(highlightStyle)];
}

export type IdeEditorThemeColors = {
  dark: boolean;
  background: string;
  foreground: string;
  selection: string;
  selectionMatch: string;
  cursor: string;
  gutterBackground: string;
  gutterForeground: string;
  gutterActiveForeground: string;
  activeLine: string;
  matchingBracket: string;
  gutterBorder: string;
  keyword: string;
  string: string;
  number: string;
  comment: string;
  type: string;
  variable: string;
  function: string;
  operator: string;
  punctuation: string;
  property: string;
  table: string;
  schema?: string;
  alias?: string;
  builtin: string;
  meta: string;
  invalid: string;
  tag: string;
  attribute: string;
  className: string;
  keywordBold?: boolean;
  stringBold?: boolean;
  numberBold?: boolean;
};

export const IDE_EDITOR_THEMES = {
  ideaLight: {
    dark: false,
    background: "#ffffff",
    foreground: "#080808",
    selection: "#a6d2ff",
    selectionMatch: "#93d9d9",
    cursor: "#000000",
    gutterBackground: "#f2f2f2",
    gutterForeground: "#adadad",
    gutterActiveForeground: "#767a8a",
    activeLine: "#fcfaed",
    matchingBracket: "#93d9d9",
    gutterBorder: "#d4d4d4",
    keyword: "#0033b3",
    string: "#067d17",
    number: "#1750eb",
    comment: "#8c8c8c",
    type: "#0033b3",
    variable: "#174ad4",
    function: "#00627a",
    operator: "#080808",
    punctuation: "#080808",
    property: "#871094",
    table: "#871094",
    builtin: "#0033b3",
    meta: "#9e880d",
    invalid: "#f50000",
    tag: "#0033b3",
    attribute: "#871094",
    className: "#174be6",
    keywordBold: true,
    stringBold: true,
    numberBold: true,
  },
  ideaDark: {
    dark: true,
    background: "#2b2b2b",
    foreground: "#a9b7c6",
    selection: "#214283",
    selectionMatch: "#3b514d",
    cursor: "#bbbbbb",
    gutterBackground: "#313335",
    gutterForeground: "#606366",
    gutterActiveForeground: "#a4a3a3",
    activeLine: "#323232",
    matchingBracket: "#3b514d",
    gutterBorder: "#4d4d4d",
    keyword: "#cc7832",
    string: "#6a8759",
    number: "#6897bb",
    comment: "#808080",
    type: "#a9b7c6",
    variable: "#a9b7c6",
    function: "#ffc66d",
    operator: "#cc7832",
    punctuation: "#a9b7c6",
    property: "#9876aa",
    table: "#9876aa",
    builtin: "#cc7832",
    meta: "#bbb529",
    invalid: "#ff0000",
    tag: "#e8bf6a",
    attribute: "#bababa",
    className: "#a9b7c6",
  },
  jetbrainsLight: {
    dark: false,
    background: "#ffffff",
    foreground: "#080808",
    selection: "#a6d2ff",
    selectionMatch: "#c9ecec",
    cursor: "#000000",
    gutterBackground: "#ffffff",
    gutterForeground: "#aeb3c2",
    gutterActiveForeground: "#767a8a",
    activeLine: "#f5f8fe",
    matchingBracket: "#93d9d9",
    gutterBorder: "#ebecf0",
    keyword: "#0033b3",
    string: "#067d17",
    number: "#1750eb",
    comment: "#8c8c8c",
    type: "#0033b3",
    variable: "#174ad4",
    function: "#00627a",
    operator: "#080808",
    punctuation: "#080808",
    property: "#871094",
    table: "#871094",
    builtin: "#0033b3",
    meta: "#9e880d",
    invalid: "#f50000",
    tag: "#0033b3",
    attribute: "#871094",
    className: "#174be6",
    keywordBold: true,
    stringBold: true,
    numberBold: true,
  },
  jetbrainsDark: {
    dark: true,
    background: "#1e1f22",
    foreground: "#bcbec4",
    selection: "#2e436e",
    selectionMatch: "#114957",
    cursor: "#ced0d6",
    gutterBackground: "#1e1f22",
    gutterForeground: "#4b5059",
    gutterActiveForeground: "#a1a3ab",
    activeLine: "#26282e",
    matchingBracket: "#43454a",
    gutterBorder: "#313438",
    keyword: "#cf8e6d",
    string: "#6aab73",
    number: "#2aacb8",
    comment: "#7a7e85",
    type: "#cf8e6d",
    variable: "#bcbec4",
    function: "#56a8f5",
    operator: "#bcbec4",
    punctuation: "#bcbec4",
    property: "#c77dbb",
    table: "#c77dbb",
    builtin: "#cf8e6d",
    meta: "#b3ae60",
    invalid: "#f75464",
    tag: "#2fbaa3",
    attribute: "#b3ae60",
    className: "#56a8f5",
  },
  cursorLight: {
    dark: false,
    background: "#fcfcfc",
    foreground: "#141414eb",
    // Cursor/VS Code light `editor.selectionBackground`. The previous translucent
    // neutral (#1414141e) composited to a near-background #e1e1e1 on the #fcfcfc
    // canvas, so a mouse selection was barely visible.
    selection: "#add6ff",
    selectionMatch: "#14141411",
    cursor: "#141414eb",
    gutterBackground: "#fcfcfc",
    gutterForeground: "#1414147a",
    gutterActiveForeground: "#141414ad",
    activeLine: "#ededed",
    matchingBracket: "#1414141e",
    gutterBorder: "#14141413",
    keyword: "#b3003f",
    string: "#9e94d5",
    number: "#b8448b",
    comment: "#141414ad",
    type: "#206595",
    variable: "#206595",
    function: "#db704b",
    operator: "#b3003f",
    punctuation: "#141414eb",
    property: "#1f8a65",
    table: "#1f8a65",
    builtin: "#206595",
    meta: "#1f8a65",
    invalid: "#cf2d56",
    tag: "#206595",
    attribute: "#6049b3",
    className: "#206595",
  },
  cursorDark: {
    dark: true,
    background: "#181818",
    foreground: "#e4e4e4eb",
    // Cursor/VS Code dark `editor.selectionBackground`. The previous translucent
    // neutral (#40404099) composited to #303030 on the #181818 canvas — visually
    // almost indistinguishable from the editor background.
    selection: "#264f78",
    selectionMatch: "#404040cc",
    cursor: "#e4e4e4eb",
    gutterBackground: "#181818",
    gutterForeground: "#e4e4e442",
    gutterActiveForeground: "#e4e4e4eb",
    activeLine: "#262626",
    matchingBracket: "#e4e4e41e",
    gutterBorder: "#e4e4e413",
    keyword: "#82d2ce",
    string: "#e394dc",
    number: "#ebc88d",
    comment: "#e4e4e45e",
    type: "#efb080",
    variable: "#87c3ff",
    function: "#efb080",
    operator: "#d6d6dd",
    punctuation: "#d6d6dd",
    property: "#82d2ce",
    table: "#aaa0fa",
    builtin: "#a8cc7c",
    meta: "#a8cc7c",
    invalid: "#e34671",
    tag: "#82d2ce",
    attribute: "#aaa0fa",
    className: "#efb080",
  },
  claudeLight: {
    dark: false,
    background: "#fffdf8",
    foreground: "#302820",
    selection: "#ead8c6",
    selectionMatch: "#e7d8c8",
    cursor: "#b86b3c",
    gutterBackground: "#f8f1e9",
    gutterForeground: "#9a7f66",
    gutterActiveForeground: "#5f4b3a",
    activeLine: "#f4e9de",
    matchingBracket: "#e2c9b1",
    gutterBorder: "#ddcdbb",
    keyword: "#9a4f2e",
    string: "#4f7d5d",
    number: "#2d6f91",
    comment: "#8c745f",
    type: "#7a5aa8",
    variable: "#3e5f75",
    function: "#b86b3c",
    operator: "#6b5544",
    punctuation: "#6b5544",
    property: "#9a4f2e",
    table: "#7a5aa8",
    builtin: "#4f7d5d",
    meta: "#8f6b2e",
    invalid: "#c3493d",
    tag: "#7a5aa8",
    attribute: "#b86b3c",
    className: "#7a5aa8",
  },
  claudeDark: {
    dark: true,
    background: "#211f1c",
    foreground: "#d8d0c4",
    selection: "#44382f",
    selectionMatch: "#564539",
    cursor: "#d28a5f",
    gutterBackground: "#1b1917",
    gutterForeground: "#8f7f70",
    gutterActiveForeground: "#d8d0c4",
    activeLine: "#2a2723",
    matchingBracket: "#564539",
    gutterBorder: "#7f6c5b59",
    keyword: "#d28a5f",
    string: "#74b195",
    number: "#65a1c6",
    comment: "#a39686",
    type: "#a08fcd",
    variable: "#d8d0c4",
    function: "#d69a6b",
    operator: "#e0d0c0",
    punctuation: "#c9b9a7",
    property: "#d28a5f",
    table: "#a08fcd",
    builtin: "#74b195",
    meta: "#d4ae63",
    invalid: "#e2675f",
    tag: "#a08fcd",
    attribute: "#d69a6b",
    className: "#a08fcd",
  },
} satisfies Record<string, IdeEditorThemeColors>;

function createIdeEditorTheme(EditorView: typeof import("@codemirror/view").EditorView, c: IdeEditorThemeColors): Extension {
  return cachedEditorTheme(EditorView, `ide:${JSON.stringify(c)}`, () => buildIdeEditorTheme(EditorView, c));
}

function buildIdeEditorTheme(EditorView: CodeMirrorViewConstructor, c: IdeEditorThemeColors): Extension {
  const schemaColor = normalizeOptionalSqlSemanticColor(c.schema);
  const aliasColor = normalizeOptionalSqlSemanticColor(c.alias);
  const theme = EditorView.theme(
    {
      "&": {
        backgroundColor: c.background,
        color: c.foreground,
        [EDITOR_SELECTION_BACKGROUND_CSS_VAR]: c.selection,
        [SQL_TABLE_COLOR_CSS_VAR]: c.table,
        ...optionalSqlSemanticColorVars(schemaColor, aliasColor),
      },
      ...optionalSqlSemanticColorRules(schemaColor, aliasColor),
      ".cm-content": {
        caretColor: c.cursor,
      },
      ".cm-cursor": {
        borderLeftColor: c.cursor,
      },
      "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": {
        backgroundColor: c.selection,
      },
      ".cm-selectionMatch": {
        backgroundColor: c.selectionMatch,
      },
      ".cm-activeLine": {
        backgroundColor: c.activeLine,
      },
      ".cm-gutters": {
        backgroundColor: c.gutterBackground,
        borderRight: `1px solid ${c.gutterBorder}`,
        color: c.gutterForeground,
      },
      ".cm-activeLineGutter": {
        backgroundColor: c.activeLine,
        color: c.gutterActiveForeground,
      },
      ".cm-matchingBracket": {
        backgroundColor: c.matchingBracket,
        outline: "none",
      },
      // See codemirrorSqlFunctionHighlight.ts: function calls carry a dedicated
      // class because the SQL grammar has no function token, and this rule keeps
      // the custom/IDE "function" colour working for them.
      ".cm-sql-function-name, .cm-sql-function-name *": {
        color: `${c.function} !important`,
      },
    },
    { dark: c.dark },
  );

  const highlightStyle = HighlightStyle.define([
    { tag: [tags.keyword, tags.controlKeyword, tags.definitionKeyword, tags.moduleKeyword, tags.operatorKeyword, tags.modifier, tags.bool, tags.null], color: c.keyword, ...(c.keywordBold ? { fontWeight: "bold" } : {}) },
    { tag: [tags.string, tags.regexp, tags.escape, tags.inserted], color: c.string, ...(c.stringBold ? { fontWeight: "bold" } : {}) },
    { tag: [tags.number, tags.integer, tags.float], color: c.number, ...(c.numberBold ? { fontWeight: "bold" } : {}) },
    { tag: [tags.comment, tags.lineComment, tags.blockComment, tags.quote], color: c.comment, fontStyle: "italic" },
    { tag: [tags.typeName, tags.typeOperator, tags.unit], color: c.type },
    { tag: [tags.name, tags.variableName, tags.definition(tags.variableName), SQL_QUOTED_IDENTIFIER_HIGHLIGHT_TAG], color: c.variable },
    { tag: [tags.function(tags.variableName), tags.function(tags.propertyName), tags.function(tags.name), tags.macroName], color: c.function },
    { tag: [SQL_BUILTIN_HIGHLIGHT_TAG, tags.special(tags.name)], color: c.builtin },
    { tag: [tags.propertyName, tags.labelName, tags.annotation], color: c.property },
    { tag: [tags.operator, tags.compareOperator, tags.logicOperator, tags.arithmeticOperator, tags.derefOperator], color: c.operator },
    { tag: [tags.punctuation, tags.separator, tags.paren, tags.brace, tags.bracket, tags.angleBracket], color: c.punctuation },
    { tag: tags.tagName, color: c.tag },
    { tag: tags.attributeName, color: c.attribute },
    { tag: tags.attributeValue, color: c.string },
    { tag: [tags.className, tags.namespace], color: c.className },
    { tag: [tags.meta, tags.processingInstruction], color: c.meta },
    { tag: tags.invalid, color: c.invalid },
    { tag: [tags.heading, tags.heading1, tags.heading2, tags.heading3], color: c.keyword, fontWeight: "bold" },
    { tag: tags.strong, color: c.foreground, fontWeight: "bold" },
    { tag: tags.emphasis, color: c.foreground, fontStyle: "italic" },
    { tag: [tags.link, tags.url], color: c.type, textDecoration: "underline" },
    { tag: tags.literal, color: c.string },
    { tag: tags.deleted, color: c.invalid },
    { tag: tags.changed, color: c.property },
    { tag: tags.self, color: c.keyword },
    { tag: tags.list, color: c.foreground },
    { tag: tags.monospace, color: c.foreground },
    { tag: tags.strikethrough, color: c.invalid, textDecoration: "line-through" },
    { tag: tags.contentSeparator, color: c.operator },
  ]);

  return [theme, syntaxHighlighting(highlightStyle)];
}

async function loadIdeEditorTheme(colors: IdeEditorThemeColors): Promise<Extension> {
  return createIdeEditorTheme((await import("@codemirror/view")).EditorView, colors);
}

// ======================================================

const TABLE_ICON: LucideIconNode = [
  ["path", { d: "M12 3v18" }],
  ["rect", { width: "18", height: "18", x: "3", y: "3", rx: "2" }],
  ["path", { d: "M3 9h18" }],
  ["path", { d: "M3 15h18" }],
];

const COLUMNS_ICON: LucideIconNode = [
  ["rect", { width: "18", height: "18", x: "3", y: "3", rx: "2" }],
  ["path", { d: "M12 3v18" }],
];

const KEYWORD_ICON: LucideIconNode = [
  ["path", { d: "m16 18 6-6-6-6" }],
  ["path", { d: "m8 6-6 6 6 6" }],
];

const SNIPPET_ICON: LucideIconNode = [
  ["path", { d: "M8 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h1" }],
  ["path", { d: "M16 3h1a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-1" }],
];

const FUNCTION_ICON: LucideIconNode = [
  ["path", { d: "m15 10 5 5-5 5" }],
  ["path", { d: "M4 4v7a4 4 0 0 0 4 4h12" }],
];

const DATABASE_LINK_ICON: LucideIconNode = [
  ["path", { d: "M9 17H7A5 5 0 0 1 7 7h2" }],
  ["path", { d: "M15 7h2a5 5 0 0 1 0 10h-2" }],
  ["path", { d: "M8 12h8" }],
];

const SCHEMA_ICON: LucideIconNode = [["path", { d: "M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2v11z" }]];

const SEQUENCE_ICON: LucideIconNode = [
  ["path", { d: "M8 5h13" }],
  ["path", { d: "M13 12h8" }],
  ["path", { d: "M13 19h8" }],
  ["path", { d: "M3 10a2 2 0 0 0 2 2h3" }],
  ["path", { d: "M3 5v12a2 2 0 0 0 2 2h3" }],
];

const VARIABLE_ICON: LucideIconNode = [
  ["path", { d: "M8 21s-4-3-4-9 4-9 4-9" }],
  ["path", { d: "M16 3s4 3 4 9-4 9-4 9" }],
  ["line", { x1: "15", x2: "9", y1: "9", y2: "15" }],
  ["line", { x1: "9", x2: "15", y1: "9", y2: "15" }],
];

function encodeSvgIcon(iconNode: LucideIconNode): string {
  const body = iconNode
    .map(
      ([tag, attrs]) =>
        `<${tag} ${Object.entries(attrs)
          .map(([key, value]) => `${key}="${value}"`)
          .join(" ")} />`,
    )
    .join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

function lucideCompletionIconMask(iconNode: LucideIconNode) {
  const mask = encodeSvgIcon(iconNode);
  return {
    "--dbx-completion-icon-mask": mask,
  };
}

function colorMixValue(fallback: string, preferred: string): string {
  return SUPPORTS_COLOR_MIX ? preferred : fallback;
}

function oklchValue(fallback: string, preferred: string): string {
  return SUPPORTS_OKLCH ? preferred : fallback;
}

export function cellDetailActiveLineColor(): string {
  return colorMixValue("var(--accent)", "color-mix(in oklch, var(--foreground) 4%, transparent)");
}

/** Resolve the concrete CodeMirror theme used by the "Follow app theme" setting. */
export function resolveEditorTheme(theme: EditorTheme, appAppearance: AppThemeAppearance, appPalette: AppThemePalette = "pearl"): Exclude<EditorTheme, "app"> {
  if (theme === "app") {
    switch (appPalette) {
      case "vscode":
        return appAppearance === "dark" ? "vscode-dark" : "vscode-light";
      case "idea":
        return appAppearance === "dark" ? "idea-dark" : "idea-light";
      case "xcode":
        return appAppearance === "dark" ? "xcode-dark" : "xcode";
      case "jetbrains":
        return appAppearance === "dark" ? "jetbrains-dark" : "jetbrains-light";
      case "cursor":
        return appAppearance === "dark" ? "cursor-dark" : "cursor-light";
      case "claude":
        return appAppearance === "dark" ? "claude-dark" : "claude-light";
      case "custom":
        // The custom UI palette routes the follow-app editor to verified,
        // self-consistent themes. The caller derives appAppearance from the
        // actual custom background luminance, so dark backgrounds pick the
        // dark theme and light backgrounds the light theme.
        return appAppearance === "dark" ? "one-dark" : "vscode-light";
      default:
        return appAppearance === "dark" ? "one-dark" : "vscode-light";
    }
  }
  return theme;
}

/**
 * Diagnostic marker colors for the editor surface, chosen from the resolved
 * editor appearance so error/warning underlines stay legible on the actual
 * editor background instead of using app-level warning/destructive tokens.
 */
export function editorDiagnosticColors(appearance: AppThemeAppearance): { error: string; warning: string } {
  return appearance === "dark" ? { error: "#f87171", warning: "#fbbf24" } : { error: "#dc2626", warning: "#b45309" };
}

/** Load a CodeMirror theme extension by theme name. */
// Keep the cursor row and its line number distinct from the canvas, while
// retaining the palette of each built-in theme. Custom colors are user-owned.
const SQL_ACTIVE_LINE_COLORS: Record<Exclude<EditorTheme, "app" | "custom">, string> = {
  "one-dark": "#383f4b",
  "vscode-dark": "#343434",
  "vscode-light": "#e8e8e8",
  nord: "#404b5e",
  okaidia: "#161712",
  material: "#40474e",
  "duotone-light": "#ede2d4",
  "duotone-dark": "#3e394a",
  xcode: "#deecff",
  "xcode-dark": "#3e3f45",
  "idea-light": "#f8f0d4",
  "idea-dark": "#414141",
  "jetbrains-light": "#e4edfc",
  "jetbrains-dark": "#32353d",
  "cursor-light": "#e5e5e5",
  "cursor-dark": "#2e2e2e",
  "claude-light": "#f0e2d4",
  "claude-dark": "#36302b",
};

export async function loadSqlEditorTheme(...args: Parameters<typeof loadEditorTheme>): Promise<Extension> {
  const [theme, appearance = "dark", , palette] = args;
  const resolved = resolveEditorTheme(theme, appearance, palette);
  const loadedTheme = await loadEditorTheme(...args);
  const { EditorView } = await import("@codemirror/view");
  const base = isTauriRuntime() && isMacOS() ? withMacSqlTokenColors(EditorView, loadedTheme) : loadedTheme;
  if (resolved === "custom") return base;

  const activeLine = cachedEditorTheme(EditorView, `sql-active-line:${resolved}`, () =>
    EditorView.theme({
      ".cm-activeLine, .cm-activeLineGutter": { backgroundColor: SQL_ACTIVE_LINE_COLORS[resolved] },
    }),
  );
  return [activeLine, base];
}

export async function loadEditorTheme(theme: EditorTheme, appAppearance: AppThemeAppearance = "dark", customColors?: CustomThemeColors, appPalette: AppThemePalette = "pearl"): Promise<Extension> {
  const resolvedTheme = resolveEditorTheme(theme, appAppearance, appPalette);
  switch (resolvedTheme) {
    case "one-dark":
      return (await import("@codemirror/theme-one-dark")).oneDark;
    case "vscode-dark":
      return (await import("@uiw/codemirror-theme-vscode")).vscodeDark;
    case "vscode-light":
      return (await import("@uiw/codemirror-theme-vscode")).vscodeLight;
    case "nord":
      return (await import("@uiw/codemirror-theme-nord")).nord;
    case "okaidia":
      return (await import("@uiw/codemirror-theme-okaidia")).okaidia;
    case "material":
      return (await import("@uiw/codemirror-theme-material")).materialDark;
    case "duotone-light":
      return (await import("@uiw/codemirror-theme-duotone")).duotoneLight;
    case "duotone-dark":
      return (await import("@uiw/codemirror-theme-duotone")).duotoneDark;
    case "xcode":
      return (await import("@uiw/codemirror-theme-xcode")).xcodeLight;
    case "xcode-dark":
      return (await import("@uiw/codemirror-theme-xcode")).xcodeDark;
    case "idea-light":
      return loadIdeEditorTheme(IDE_EDITOR_THEMES.ideaLight);
    case "idea-dark":
      return loadIdeEditorTheme(IDE_EDITOR_THEMES.ideaDark);
    case "jetbrains-light":
      return loadIdeEditorTheme(IDE_EDITOR_THEMES.jetbrainsLight);
    case "jetbrains-dark":
      return loadIdeEditorTheme(IDE_EDITOR_THEMES.jetbrainsDark);
    case "cursor-light":
      return loadIdeEditorTheme(IDE_EDITOR_THEMES.cursorLight);
    case "cursor-dark":
      return loadIdeEditorTheme(IDE_EDITOR_THEMES.cursorDark);
    case "claude-light":
      return loadIdeEditorTheme(IDE_EDITOR_THEMES.claudeLight);
    case "claude-dark":
      return loadIdeEditorTheme(IDE_EDITOR_THEMES.claudeDark);
    case "custom":
      return createCustomTheme((await import("@codemirror/view")).EditorView, customColors, appAppearance === "dark");
    default:
      return (await import("@codemirror/theme-one-dark")).oneDark;
  }
}

export function buildEditorFontThemeRules(opts?: { fixedHeight?: boolean; scrollable?: boolean }, defaults?: { size?: number; family?: string }): CodeMirrorStyleSpec {
  return {
    "&": {
      ...(opts?.fixedHeight ? { height: "100%" } : {}),
      fontSize: `var(${EDITOR_FONT_SIZE_CSS_VAR}, ${defaults?.size ?? 13}px)`,
    },
    ...(opts?.scrollable ? { ".cm-scroller": { overflowX: "auto", overflowY: "auto" } } : {}),
    ".cm-content": {
      fontFamily: `var(${EDITOR_FONT_FAMILY_CSS_VAR}, ${defaults?.family ?? "monospace"})`,
      // Ligature fonts (Fira Code, Cascadia Code, JetBrains Mono, ...) combine
      // runs like `--`/`==` into a single shaped glyph. CodeMirror repaints
      // edited lines by patching individual character spans, and that
      // per-keystroke patching can race the browser's ligature reshaping when
      // the same character is typed repeatedly in place, leaving earlier
      // characters unpainted until something else forces a repaint (dbx#7900).
      // Disabling ligatures here avoids the reshaping entirely, matching the
      // same fix already applied to DataGridConditionEditor.vue.
      fontVariantLigatures: "none",
      fontFeatureSettings: '"liga" 0, "calt" 0',
      lineHeight: `var(${SQL_EDITOR_LINE_HEIGHT_CSS_VAR}, ${DEFAULT_SQL_EDITOR_LINE_HEIGHT})`,
      padding: "0",
    },
    ".cm-line": {
      padding: "0 2px !important",
    },
    ".cm-selectionLayer .cm-selectionBackground": {
      display: "none",
    },
    // 光标是零宽元素，可见部分只来自 border-left。在 WebView 页面缩放（uiScale）下
    // 1 CSS px 不再映射为整数设备像素，1.2px 的小数边框加上 transform 造成的独立绘制层
    // 会被 WebKit 舍入丢弃，表现为光标在部分列/部分窗口宽度下不显示。
    // 因此：用 margin-top 代替 transform（不产生绘制层），并给边框整数宽度。
    // 颜色仍由各主题的 borderLeftColor 提供，无需改动主题。
    ".cm-cursor": {
      height: "1.6em !important",
      marginTop: "-0.3em",
      borderLeftWidth: "2px",
      marginLeft: "-1px",
    },
    ".cm-trimmedSelection": {
      backgroundColor: `var(${EDITOR_SELECTION_BACKGROUND_CSS_VAR}, rgb(148 163 184 / 38%))`,
      borderRadius: "0",
    },
    ".cm-trimmedSelection-topLeft": {
      borderTopLeftRadius: "3px",
    },
    ".cm-trimmedSelection-topRight": {
      borderTopRightRadius: "3px",
    },
    ".cm-trimmedSelection-bottomLeft": {
      borderBottomLeftRadius: "3px",
    },
    ".cm-trimmedSelection-bottomRight": {
      borderBottomRightRadius: "3px",
    },
    // CodeMirror's base theme gives `.cm-gutter` `min-height: 100%` inside a
    // `.cm-gutters` box that is itself sized by `height: 100%` of a scroller
    // whose height comes from the content. That percentage cycle makes WebKit
    // re-run layout for the whole gutter subtree on every layout pass, which
    // costs ~160ms per collapse with a few hundred lines selected. The gutter's
    // own spacers already span the full content height and the background is
    // painted by `.cm-gutters`, so dropping the cyclic minimum is visually inert.
    ".cm-gutter": {
      minHeight: "0",
    },
    ".cm-gutters": {
      borderRight: "0 !important",
      fontSize: `var(${EDITOR_FONT_SIZE_CSS_VAR}, ${defaults?.size ?? 13}px)`,
      fontFamily: `var(${EDITOR_FONT_FAMILY_CSS_VAR}, ${defaults?.family ?? "monospace"})`,
      position: "sticky",
      userSelect: "none",
    },
    ".cm-scroller[data-scrolled-x] > .cm-gutters, .cm-gutters[data-scrolled-x], .cm-gutters.cm-gutters-scrolled-x": {
      backgroundColor: `var(--background-solid, var(--background))`,
      boxShadow: "2px 0 8px rgba(0, 0, 0, 0.18)",
    },
    ".cm-gutters:after": {
      background: "rgba(148, 163, 184, 0.38)",
      bottom: "0",
      content: "''",
      pointerEvents: "none",
      position: "absolute",
      right: "0",
      top: "0",
      width: "1px",
      zIndex: "10",
    },
    // Single lines render vertically centered here. Wrapped lines are anchored
    // to the first visual row by createQueryEditorLineNumberAlignmentExtension,
    // which sets an inline `align-items: flex-start` (inline style survives
    // CodeMirror's className rebuild, unlike a toggled class).
    ".cm-lineNumbers .cm-gutterElement": {
      alignItems: "center",
      cursor: "pointer",
      display: "flex",
      justifyContent: "flex-end",
      paddingRight: "8px",
      userSelect: "none",
    },
    ".cm-foldGutter": {
      minWidth: "16px",
    },
    ".cm-foldGutter .cm-gutterElement": {
      alignItems: "center",
      cursor: "pointer",
      display: "flex",
      justifyContent: "center",
      padding: "0",
      userSelect: "none",
    },
    ".cm-foldMarker-svg": {
      alignItems: "center",
      color: "var(--muted-foreground)",
      display: "inline-flex",
      flexShrink: "0",
      height: "16px",
      justifyContent: "center",
      opacity: "0.65",
      transition: "opacity 0.15s",
      verticalAlign: "middle",
      width: "16px",
    },
    ".cm-foldMarker-svg:hover": {
      opacity: "0.95",
    },
    ".cm-foldMarker-svg svg": {
      display: "block",
      height: "16px",
      width: "16px",
    },
    ".cm-run-statement-gutter": {
      minWidth: "28px",
    },
    ".cm-run-statement-gutter .cm-gutterElement": {
      alignItems: "center",
      boxSizing: "border-box",
      display: "flex",
      justifyContent: "center",
      minWidth: "28px",
      padding: "0 2px",
    },
    ".cm-run-statement-marker": {
      alignItems: "center",
      background: "transparent",
      border: "1px solid transparent",
      borderRadius: "var(--dbx-radius-fixed-6)",
      boxSizing: "border-box",
      color: "transparent",
      display: "inline-flex",
      flexShrink: "0",
      height: `min(24px, calc(var(${EDITOR_FONT_SIZE_CSS_VAR}, ${defaults?.size ?? 13}px) * 1.6))`,
      justifyContent: "center",
      margin: "0",
      outline: "none",
      padding: "0",
      position: "relative",
      transition: "color 0.15s, background-color 0.15s",
      userSelect: "none",
      verticalAlign: "middle",
      whiteSpace: "nowrap",
      width: `min(24px, calc(var(${EDITOR_FONT_SIZE_CSS_VAR}, ${defaults?.size ?? 13}px) * 1.6))`,
    },
    ".cm-run-statement-marker--active": {
      background: "rgb(16 185 129 / 0.1)",
      color: "rgb(4 120 87)",
      cursor: "pointer",
    },
    ".cm-run-statement-marker--active:hover": {
      background: "rgb(16 185 129 / 0.2)",
      color: "rgb(6 95 70)",
    },
    ".cm-run-statement-marker--code-block": {
      background: "rgb(59 130 246 / 0.12)",
      color: "rgb(29 78 216)",
      cursor: "pointer",
    },
    ".cm-run-statement-marker--code-block:hover": {
      background: "rgb(59 130 246 / 0.22)",
      color: "rgb(30 64 175)",
    },
    "&.cm-editor .cm-run-statement-marker > svg": {
      display: "block",
      flexShrink: "0",
      height: "min(14px, 70%)",
      pointerEvents: "none",
      width: "min(14px, 70%)",
    },
    ".cm-statement-execution-badge": {
      alignItems: "center",
      borderRadius: "9999px",
      bottom: "-1px",
      boxShadow: "0 0 0 1px rgb(255 255 255 / 0.9)",
      color: "white",
      display: "inline-flex",
      height: "min(9px, 45%)",
      justifyContent: "center",
      pointerEvents: "none",
      position: "absolute",
      right: "-1px",
      width: "min(9px, 45%)",
    },
    ".cm-statement-execution-badge--success": {
      background: "rgb(5 150 105)",
    },
    ".cm-statement-execution-badge--error": {
      background: "rgb(220 38 38)",
    },
    ".cm-statement-execution-badge svg": {
      display: "block",
      height: "75%",
      width: "75%",
    },
    "&.cm-editor.cm-focused .cm-run-statement-marker:focus-visible": {
      outline: "1px solid var(--ring)",
      outlineOffset: "1px",
    },
    "&.cm-editor .cm-run-statement-marker--executed": {
      background: "rgb(16 185 129 / 0.18)",
      color: "rgb(6 95 70)",
    },
    "&.cm-editor .cm-settings-preview-run-highlight": {
      background: "rgb(16 185 129 / 0.12)",
    },
    ".dark &.cm-editor .cm-run-statement-marker--active": {
      color: "rgb(110 231 183)",
    },
    ".dark &.cm-editor .cm-run-statement-marker--active:hover, .dark &.cm-editor .cm-run-statement-marker--executed": {
      color: "rgb(167 243 208)",
    },
    ".dark &.cm-editor .cm-run-statement-marker--code-block": {
      background: "rgb(59 130 246 / 0.18)",
      color: "rgb(147 197 253)",
    },
    ".dark &.cm-editor .cm-run-statement-marker--code-block:hover": {
      background: "rgb(59 130 246 / 0.28)",
      color: "rgb(191 219 254)",
    },
  };
}

/** Build a CodeMirror theme extension for font size + font family. */
export function editorFontTheme(EditorView: typeof import("@codemirror/view").EditorView, size: number, family: string, opts?: { fixedHeight?: boolean; scrollable?: boolean }): Extension {
  const key = `font:${JSON.stringify([size, family, !!opts?.fixedHeight, !!opts?.scrollable])}`;
  return cachedEditorTheme(EditorView, key, () => EditorView.theme(buildEditorFontThemeRules(opts, { size, family })));
}

export function buildSqlCompletionThemeRules(): CodeMirrorStyleSpec {
  return {
    ".cm-tooltip.cm-tooltip-autocomplete": {
      background: "var(--popover)",
      backgroundClip: "padding-box",
      border: colorMixValue("1px solid var(--border)", "1px solid color-mix(in oklch, var(--border) 82%, var(--foreground) 18%)"),
      borderRadius: "var(--dbx-radius-md)",
      boxShadow: "0 8px 18px rgb(0 0 0 / 0.14)",
      color: "var(--popover-foreground)",
      display: "flex",
      flexDirection: "column",
      fontFamily: `var(${EDITOR_FONT_FAMILY_CSS_VAR}, var(--font-mono, monospace))`,
      maxWidth: "min(760px, calc(100vw - 24px))",
      minWidth: "min(280px, calc(100vw - 24px))",
      overflowX: "hidden",
      overflowY: "hidden",
      padding: "4px 0",
      scrollbarColor: colorMixValue("var(--muted-foreground) transparent", "color-mix(in oklch, var(--muted-foreground) 44%, transparent) transparent"),
      scrollbarWidth: "thin",
      zIndex: "9999",
    },
    ".cm-tooltip.cm-tooltip-autocomplete[data-dbx-completion-loading]": {
      paddingBottom: "0",
    },
    ".cm-completion-popup-loading": {
      alignItems: "center",
      background: colorMixValue("var(--muted)", "color-mix(in oklch, var(--muted) 45%, var(--popover))"),
      borderTop: colorMixValue("1px solid var(--border)", "1px solid color-mix(in oklch, var(--border) 78%, transparent)"),
      color: "var(--muted-foreground)",
      display: "flex",
      flex: "0 0 auto",
      fontFamily: "var(--font-sans, system-ui, -apple-system, sans-serif)",
      fontSize: "11px",
      fontWeight: "500",
      gap: "6px",
      lineHeight: "16px",
      marginTop: "4px",
      order: "1",
      padding: "5px 10px",
      userSelect: "none",
    },
    ".cm-tooltip.cm-completion-loading": {
      alignItems: "center",
      background: "var(--popover)",
      border: colorMixValue("1px solid var(--border)", "1px solid color-mix(in oklch, var(--border) 82%, var(--foreground) 18%)"),
      borderRadius: "var(--dbx-radius-md)",
      boxShadow: "0 6px 14px rgb(0 0 0 / 0.12)",
      color: "var(--muted-foreground)",
      display: "inline-flex",
      fontFamily: "var(--font-sans, system-ui, -apple-system, sans-serif)",
      fontSize: "12px",
      fontWeight: "500",
      gap: "6px",
      padding: "4px 10px",
      pointerEvents: "none",
      zIndex: "9999",
    },
    ".cm-completion-loading-spinner": {
      animation: "dbx-completion-loading-spin 0.75s linear infinite",
      border: colorMixValue("1.5px solid var(--border)", "1.5px solid color-mix(in oklch, var(--muted-foreground) 28%, transparent)"),
      borderRadius: "9999px",
      borderTopColor: "var(--primary)",
      display: "inline-block",
      flex: "0 0 11px",
      height: "11px",
      width: "11px",
    },
    ".cm-completion-loading-label": {
      overflow: "hidden",
      textOverflow: "ellipsis",
      whiteSpace: "nowrap",
    },
    "@keyframes dbx-completion-loading-spin": {
      to: {
        transform: "rotate(360deg)",
      },
    },
    "@media (prefers-reduced-motion: reduce)": {
      ".cm-completion-loading-spinner": {
        animationDuration: "1.6s",
      },
    },
    ".cm-tooltip.cm-tooltip-autocomplete *": {
      boxSizing: "border-box",
    },
    ".cm-tooltip.cm-tooltip-autocomplete > ul": {
      fontFamily: `var(${EDITOR_FONT_FAMILY_CSS_VAR}, var(--font-mono, monospace))`,
      maxHeight: "min(280px, calc(100vh - 32px))",
      minWidth: "min(280px, calc(100vw - 24px))",
      maxWidth: "inherit",
      overflowX: "hidden",
      overflowY: "auto",
      padding: "0 4px 0 !important",
      scrollbarColor: colorMixValue("var(--muted-foreground) transparent", "color-mix(in oklch, var(--muted-foreground) 44%, transparent) transparent"),
      scrollbarWidth: "thin",
      width: "max-content",
    },
    ".cm-tooltip.cm-tooltip-autocomplete > ul > li": {
      alignItems: "center",
      borderRadius: "var(--dbx-radius-sm)",
      color: "var(--popover-foreground)",
      display: "flex",
      fontSize: `clamp(12px, var(${EDITOR_FONT_SIZE_CSS_VAR}, 13px), 14px)`,
      fontWeight: "520",
      height: "28px",
      letterSpacing: "0",
      lineHeight: "28px",
      overflow: "hidden",
      padding: "0 10px !important",
      textOverflow: "clip",
      transition: "background-color 90ms ease, color 90ms ease",
      whiteSpace: "nowrap",
    },
    ".cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]": {
      background: `${colorMixValue("var(--accent)", "color-mix(in oklch, var(--primary) 14%, var(--popover))")} !important`,
      color: "var(--popover-foreground) !important",
      outline: colorMixValue("1px solid var(--border)", "1px solid color-mix(in oklch, var(--primary) 22%, transparent)"),
    },
    ".cm-tooltip.cm-tooltip-autocomplete > ul > li.cm-batch-column-selection-action": {
      background: "var(--popover)",
      borderRadius: "0",
      borderTop: colorMixValue("1px solid var(--border)", "1px solid color-mix(in oklch, var(--border) 82%, var(--foreground) 18%)"),
      bottom: "0",
      boxShadow: "0 -6px 12px rgb(0 0 0 / 0.06)",
      position: "sticky",
      zIndex: "1",
    },
    ".cm-completionIcon": {
      alignItems: "center",
      display: "inline-flex",
      flex: "0 0 15px",
      height: "15px",
      justifyContent: "center",
      marginRight: "0.65em",
      opacity: "1",
      position: "relative",
      overflow: "hidden",
      width: "15px",
    },
    ".cm-completionIcon:before": {
      backgroundColor: "currentColor",
      content: "''",
      display: "block",
      height: "15px",
      // The pseudo element must be pinned to the icon box: with `left`/`top`
      // left auto, engines disagree on the static position of an absolutely
      // positioned child of a flex container, and WebKit places it far enough
      // left for `overflow: hidden` to cut off half the glyph.
      left: "0",
      top: "0",
      position: "absolute",
      WebkitMaskImage: "var(--dbx-completion-icon-mask)",
      WebkitMaskPosition: "center",
      WebkitMaskRepeat: "no-repeat",
      WebkitMaskSize: "14px 14px",
      maskImage: "var(--dbx-completion-icon-mask)",
      maskPosition: "center",
      maskRepeat: "no-repeat",
      maskSize: "14px 14px",
      width: "15px",
    },
    ".cm-completionIcon:after": {
      content: "'none'",
      display: "none",
    },
    ".cm-completionIcon-table": {
      color: colorMixValue("var(--primary)", "color-mix(in oklch, var(--primary) 92%, var(--popover-foreground))"),
      ...lucideCompletionIconMask(TABLE_ICON),
    },
    ".cm-completionIcon-column": {
      color: colorMixValue("var(--blue-500, #3b82f6)", "color-mix(in oklch, var(--blue-500, #3b82f6) 92%, var(--popover-foreground))"),
      ...lucideCompletionIconMask(COLUMNS_ICON),
    },
    ".cm-completionIcon-keyword": {
      color: colorMixValue("var(--orange-500, #f97316)", "color-mix(in oklch, var(--orange-500, #f97316) 92%, var(--popover-foreground))"),
      ...lucideCompletionIconMask(KEYWORD_ICON),
    },
    ".cm-completionIcon-snippet": {
      color: colorMixValue("var(--violet-500, #8b5cf6)", "color-mix(in oklch, var(--violet-500, #8b5cf6) 92%, var(--popover-foreground))"),
      ...lucideCompletionIconMask(SNIPPET_ICON),
    },
    ".cm-completionIcon-function": {
      color: colorMixValue("var(--emerald-500, #10b981)", "color-mix(in oklch, var(--emerald-500, #10b981) 92%, var(--popover-foreground))"),
      ...lucideCompletionIconMask(FUNCTION_ICON),
    },
    ".cm-completionIcon-namespace": {
      color: colorMixValue("var(--sky-500, #0ea5e9)", "color-mix(in oklch, var(--sky-500, #0ea5e9) 92%, var(--popover-foreground))"),
      ...lucideCompletionIconMask(DATABASE_LINK_ICON),
    },
    ".cm-completionIcon-schema": {
      color: colorMixValue("var(--amber-500, #f59e0b)", "color-mix(in oklch, var(--amber-500, #f59e0b) 92%, var(--popover-foreground))"),
      ...lucideCompletionIconMask(SCHEMA_ICON),
    },
    // Sequences previously reused "variable" without any icon mask, which
    // rendered a blank slot (#12099). Match the sidebar's emerald ListTree.
    ".cm-completionIcon-sequence": {
      color: colorMixValue("var(--emerald-500, #10b981)", "color-mix(in oklch, var(--emerald-500, #10b981) 92%, var(--popover-foreground))"),
      ...lucideCompletionIconMask(SEQUENCE_ICON),
    },
    ".cm-completionIcon-variable": {
      color: colorMixValue("var(--rose-500, #f43f5e)", "color-mix(in oklch, var(--rose-500, #f43f5e) 92%, var(--popover-foreground))"),
      ...lucideCompletionIconMask(VARIABLE_ICON),
    },
    // Reuse the table glyph for aliases instead of CodeMirror's default text
    // icon, which is rendered as a solid black square in some themes.
    ".cm-completionIcon-text": {
      color: colorMixValue("var(--violet-500, #8b5cf6)", "color-mix(in oklch, var(--violet-500, #8b5cf6) 92%, var(--popover-foreground))"),
      ...lucideCompletionIconMask(TABLE_ICON),
    },
    ".cm-completionLabel": {
      color: "inherit",
      flex: "0 1 auto",
      fontFamily: `var(${EDITOR_FONT_FAMILY_CSS_VAR}, var(--font-mono, monospace))`,
      fontSize: `clamp(12px, var(${EDITOR_FONT_SIZE_CSS_VAR}, 13px), 14px)`,
      fontWeight: "520",
      letterSpacing: "0",
      minWidth: "8ch",
      overflow: "hidden",
      textOverflow: "ellipsis",
      whiteSpace: "nowrap",
    },
    ".cm-completionMatchedText": {
      color: oklchValue("rgb(29 132 245)", "oklch(0.62 0.19 255)"),
      fontWeight: "700",
      textDecoration: "none",
    },
    ".cm-completionDetail": {
      color: colorMixValue("var(--muted-foreground)", "color-mix(in oklch, var(--popover-foreground) 68%, var(--popover))"),
      fontFamily: `var(${EDITOR_FONT_FAMILY_CSS_VAR}, var(--font-mono, monospace))`,
      fontSize: `clamp(11px, calc(var(${EDITOR_FONT_SIZE_CSS_VAR}, 13px) - 1px), 13px)`,
      fontWeight: "500",
      fontStyle: "normal",
      flex: "1 1 0",
      marginLeft: "10px",
      minWidth: "0",
      opacity: "1",
      overflow: "hidden",
      textOverflow: "ellipsis",
      whiteSpace: "nowrap",
    },
    ".cm-tooltip.cm-completionInfo": {
      fontFamily: `var(${EDITOR_FONT_FAMILY_CSS_VAR}, var(--font-mono, monospace))`,
      maxWidth: "min(420px, calc(100vw - 24px))",
      overflowWrap: "anywhere",
      zIndex: "10000",
    },
    ".cm-tooltip.cm-completionInfo *": {
      fontFamily: "inherit",
    },
  };
}

export function sqlCompletionTheme(EditorView: typeof import("@codemirror/view").EditorView): Extension {
  return cachedEditorTheme(EditorView, "sql-completion", () => EditorView.theme(buildSqlCompletionThemeRules()));
}
