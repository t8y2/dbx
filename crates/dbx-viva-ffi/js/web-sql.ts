// The entry of web-sql.js. Every function takes and returns JSON.
import nearley from "nearley";
import { detectAndFormatStructured } from "@/lib/sql/autoFormat";
import { parseSqlFormatError } from "@/lib/sql/sqlFormatError";
import { mapQueryEditorFormatSelection } from "@/lib/editor/queryEditorFormatSelection";
import { formatSqlText, sqlFormatDialectForDbType, sqlFormatterLinesBetweenQueries } from "@/lib/sql/sqlFormatter";
import { normalizeSqlFormatterSettings } from "@/lib/sql/sqlFormatterConfig";
import { extractSqlParameterDescriptors, hasQuotedBracedSqlParameters, restoreMyBatisFragment, substituteSqlParameters } from "@/lib/sql/sqlParameters";
import { restoreSqlFromSourcePaste, SQL_SOURCE_PASTE_MAX_LENGTH } from "@/lib/sql/sqlSourcePaste";
import { expandSqlVariables } from "@/lib/sql/sqlVariables";
import { enabledSqlParameterSyntaxes, resolveSqlVariableSyntaxToggles } from "@/lib/sql/sqlVariableSyntax";

let parses = 0;
const { feed } = nearley.Parser.prototype;
nearley.Parser.prototype.feed = function (this: any, ...sql: any[]) {
  parses++;
  return (feed as any).apply(this, sql);
};

/**
 * Some statements of a long script, for an engine of their own. The whole script gives the
 * same text only when it is laid out statement by statement, so other settings and
 * dialects decline, and so does a part that did not parse at once: then the script as a
 * whole gets another layout.
 */
export async function formatPart(json: string): Promise<string> {
  const { sql, databaseType, settings } = JSON.parse(json);
  const formatter = normalizeSqlFormatterSettings(settings?.sqlFormatter);
  const dialect = sqlFormatDialectForDbType(databaseType);
  const separate = !formatter.customRulesEnabled && (formatter.layoutStyle === "dbx" || formatter.layoutStyle === "clauseNewline") && formatter.indentStyle === "standard" && !formatter.preserveEmptyLines && !["oracle", "dameng", "cypher"].includes(dialect);
  if (!separate) return JSON.stringify({});
  parses = 0;
  const text = await formatSqlText(sql, dialect, formatter).catch(() => undefined);
  return JSON.stringify(parses === 1 ? { text, blankLines: sqlFormatterLinesBetweenQueries(formatter) } : {});
}

/** The place of the selection in a script that was formatted in parts. */
export function select(json: string): string {
  const { sql, text, databaseType, anchor, head } = JSON.parse(json);
  return JSON.stringify({ text, fallback: false, ...mapQueryEditorFormatSelection(sql, text, { anchor, head }, sqlFormatDialectForDbType(databaseType)) });
}

/**
 * formatCurrentSql of QueryEditor.vue. The selection is counted in UTF-16 units. A failure
 * is what the web client's message is made of.
 */
export async function format(json: string): Promise<string> {
  const { sql, databaseType, settings, anchor, head } = JSON.parse(json);
  const formatter = normalizeSqlFormatterSettings(settings?.sqlFormatter);
  const structured = detectAndFormatStructured(sql, { indentSize: formatter.tabWidth, useTabs: formatter.useTabs });
  if (structured.kind === "unsupported") return JSON.stringify({ unsupported: true });
  if (structured.kind === "json" || structured.kind === "xml") {
    const text = structured.formatted;
    return JSON.stringify({ text, anchor: anchor === head ? text.length : 0, head: text.length });
  }
  const dialect = sqlFormatDialectForDbType(databaseType);
  if (formatter.layoutStyle === "datagrip") {
    // Its engine is a service of its own in the web client.
    return JSON.stringify({ failure: { kind: "generic", detail: "This client does not have the DataGrip layout. Choose another one in Settings → SQL Formatter." } });
  }
  let fallback = false;
  try {
    const text = await formatSqlText(sql, dialect, formatter, () => (fallback = true));
    return JSON.stringify({ text, fallback, ...mapQueryEditorFormatSelection(sql, text, { anchor, head }, dialect) });
  } catch (error) {
    return JSON.stringify({ failure: parseSqlFormatError(error) });
  }
}

const toggles = ({ databaseType, settings }: any) => resolveSqlVariableSyntaxToggles(settings?.sqlVariableSyntaxOverrides, databaseType, settings?.sqlVariableSubstitutionEnabled ?? true);

function parameterOptions(request: any) {
  const { databaseType, preserveQuoted } = request;
  return { databaseType, enabledSyntaxes: enabledSqlParameterSyntaxes(toggles(request)), preserveQuotedBracedParameters: preserveQuoted };
}

/**
 * resolvedExecutableSql of useSqlExecution.ts: SQL with what "@set name = value;" gives its
 * names, declared in the script up to its end, and then the placeholders that are left.
 */
export function prepare(json: string): string {
  const request = JSON.parse(json);
  const { atSet, dollar } = toggles(request);
  const options = { declarationSql: request.script, databaseType: request.databaseType, dollarReferencesEnabled: dollar };
  const sql = atSet ? expandSqlVariables(request.sql, options).sql : request.sql;
  return parameters(JSON.stringify({ ...request, sql })).replace(/}$/, `,"source":${JSON.stringify(sql)}}`);
}

/** The placeholders in SQL, and what it is with values for them. */
export function parameters(json: string): string {
  const request = JSON.parse(json);
  const options = parameterOptions(request);
  return JSON.stringify({
    parameters: extractSqlParameterDescriptors(request.sql, options),
    quoted: hasQuotedBracedSqlParameters(request.sql, { ...options, preserveQuotedBracedParameters: false }),
    sql: substituteSqlParameters(request.sql, request.values ?? {}, options),
  });
}

/** pasteClipboardSqlRestoringSource of useQueryEditorTextActions.ts: SQL out of program code. */
export function restore(json: string): string {
  const { sql, databaseType } = JSON.parse(json);
  const restored = restoreSqlFromSourcePaste(sql).sql;
  return JSON.stringify(sql.length > SQL_SOURCE_PASTE_MAX_LENGTH ? restored : restoreMyBatisFragment(restored, databaseType));
}
