// What the web client makes of the commands of the MongoDB shell, for mongo_shell.rs. The
// rules are those of queryStore.ts and useQueryEditorCompletion.ts. See build-mongo.mjs.
import { MONGO_DOCUMENT_GRID_NULL, mongoDocumentGridEditorText, mongoDocumentGridValue } from "@/lib/mongo/mongoDocumentValues";
import { formatMongoShellText } from "@/lib/mongo/mongoFormatter";
import { buildMongoSyntaxDiagnostics } from "@/lib/mongo/mongoSyntaxDiagnostics";
import {
  buildMongoCompletionItemsFromContext,
  foldMongoKeySeparator,
  formatMongoIndexKeyPattern,
  getMongoCompletionContext,
  mongoCompletionNeedsCollections,
  mongoCompletionNeedsDatabases,
  mongoCompletionNeedsFields,
  mongoCompletionNeedsIndexes,
  shouldAutoOpenMongoCompletion,
  type MongoCompletionContext,
  type MongoCompletionField,
} from "@/lib/mongo/mongoCompletion";
import { checkMongoScript, isMongoScriptSyntax } from "@/lib/mongo/mongoScriptCheck";
import { recordMongoScriptCommands } from "@/lib/mongo/mongoScriptRecorder";
import {
  applyMongoFindSort,
  describeMongoCommandParseFailure,
  mongoDocumentsToQueryResult,
  mongoFindPageCoversLogicalLimit,
  parseMongoCommand,
  planMongoFindPagination,
  splitMongoCommandTextRanges,
  splitSiblingDbPrefix,
  type MongoFindCommand,
} from "@/lib/mongo/mongoShellCommand";
import { translateMongoSqlScript } from "@/lib/mongo/mongoSql";
import { shownCell } from "./mongo-cells";

/** Where the commands of a text are, in UTF-16 units. */
export const ranges = ({ text }: { text: string }) => splitMongoCommandTextRanges(text).map(({ from, to }) => [from, to]);

/**
 * The commands of a text, or that it is a script whose calls have to be recorded. The web
 * client leaves out a command it cannot read when it can read another; here it is told.
 */
export function commands({ text }: { text: string }) {
  const read = splitMongoCommandTextRanges(text).map((part) => (parseMongoCommand(part.text) ? { text: part.text } : { text: part.text, error: describeMongoCommandParseFailure(part.text) }));
  if (read.length > 0 && read.every((command) => !("error" in command))) return { commands: read };
  const readable = read.some((command) => !("error" in command));
  if (isMongoScriptSyntax(text)) {
    const problem = checkMongoScript(text);
    if (!problem) return { script: true };
    if (!readable) throw new Error(problem);
  }
  if (!readable) throw new Error(describeMongoCommandParseFailure(text));
  return { commands: read };
}

/** The commands a script calls, as expandMongoScriptCommands. It runs in an engine of its own. */
export function record({ text }: { text: string }) {
  const expansion = recordMongoScriptCommands(text);
  if (!expansion.ok) throw new Error(expansion.error);
  for (const command of expansion.commands) {
    if (parseMongoCommand(command)) continue;
    throw new Error(expansion.commands.length === 1 ? describeMongoCommandParseFailure(text) : `The script made an unsupported call ${command}: ${describeMongoCommandParseFailure(command)}`);
  }
  return expansion.commands;
}

/** Which documents a page of a find() has. Skip and limit are those of the command. */
export function findPage({ text, skip, limit, offset, size }: { text: string; skip: number; limit: number; offset: number; size: number }) {
  const sibling = splitSiblingDbPrefix(text);
  const plan = planMongoFindPagination(sibling ? `db${sibling.rest}` : text, { skip, limit } as MongoFindCommand, offset, size);
  if (!plan) throw new Error(describeMongoCommandParseFailure(text));
  return { skip: plan.requestSkip, limit: plan.requestLimit, logicalSkip: plan.logicalSkip, logicalLimit: plan.logicalLimit, whole: mongoFindPageCoversLogicalLimit(plan) };
}

/** A find() with another order. */
export function sorted({ text, column, direction }: { text: string; column: string; direction: "asc" | "desc" }) {
  const source = text.trim();
  const rest = splitSiblingDbPrefix(source)?.rest;
  const found = applyMongoFindSort(rest === undefined ? source : `db${rest}`, column, direction);
  if (!found) throw new Error("Only the documents of a find() can be sorted by the database.");
  return rest === undefined ? found : source.slice(0, source.length - rest.length) + found.slice(2);
}

/** The rows of what a command returned. `field` is the one whose values distinct() gave. */
export function result({ documents, typed, field }: { documents: unknown[]; typed: unknown[] | null; field?: string }) {
  const found = field === undefined ? documents : documents.map((value) => ({ [field]: value }));
  const { columns, rows, column_types } = mongoDocumentsToQueryResult(found, 0, documents.length, field === undefined ? (typed ?? undefined) : undefined);
  const raw = (row: number, column: number) => {
    const document = found[row];
    return document && typeof document === "object" && !Array.isArray(document) ? (document as Record<string, unknown>)[columns[column]!] : document;
  };
  return { columns, types: column_types ?? [], rows: rows.map((cells, row) => cells.map((value, column) => shownCell(value, raw(row, column)))) };
}

/**
 * The rows of documents in a file. JSON keeps the types of the values, other files have texts:
 * for what the grid shows those of its cells, for documents that are read for the file those
 * of a result, where a field that a document lacks is null. The web client does the same.
 */
export function exported({ documents, typed, columns, json, shown }: { documents: Record<string, unknown>[]; typed: Record<string, unknown>[] | null; columns: string[]; json: boolean; shown: boolean }) {
  if (json && typed) return typed.map((document) => columns.map((column) => (Object.hasOwn(document, column) ? document[column] : null)));
  if (shown) return documents.map((document) => columns.map((column) => (Object.hasOwn(document, column) ? gridText(document[column]) : "")));
  const found = mongoDocumentsToQueryResult(documents, 0, documents.length, typed ?? undefined, true, { documentGridValues: false });
  const places = columns.map((column) => found.columns.indexOf(column));
  return found.rows.map((row) => places.map((place) => row[place] ?? null));
}

function gridText(value: unknown) {
  const cell = mongoDocumentGridValue(value);
  return cell === MONGO_DOCUMENT_GRID_NULL ? null : (mongoDocumentGridEditorText(cell) ?? cell);
}

interface Place {
  text: string;
  cursor: number;
  /** The user asked for the list, which otherwise opens where something begins. */
  asked: boolean;
  /** Something was just chosen. Only the name of a collection is to follow by itself. */
  chosen: boolean;
}

function contextOf({ text, cursor, asked, chosen }: Place): MongoCompletionContext | null {
  if (!asked && !chosen && !shouldAutoOpenMongoCompletion(text, cursor)) return null;
  const context = getMongoCompletionContext(text, cursor);
  return context.mode === "none" || (chosen && context.mode !== "collectionRef") ? null : context;
}

/** What has to be known of the server to complete at a place, or null when nothing is offered. */
export function wants(place: Place) {
  const context = contextOf(place);
  return (
    context && {
      database: context.database ?? null,
      collection: context.collection ?? null,
      databases: mongoCompletionNeedsDatabases(context.mode),
      collections: mongoCompletionNeedsCollections(context),
      fields: mongoCompletionNeedsFields(context.mode),
      indexes: mongoCompletionNeedsIndexes(context.mode),
    }
  );
}

interface Known {
  databases?: string[];
  collections?: string[];
  fields?: MongoCompletionField[];
  indexes?: { name: string; keys: { field: string; direction: string | number }[] }[];
}

/** What can be typed at a place. An item takes the place of the text from `from` to its `to`. */
export function offer({ known, ...place }: Place & { known: Known }) {
  const context = contextOf(place);
  if (!context) return null;
  const indexes = known.indexes?.map(({ name, keys }) => ({ name, keyPattern: formatMongoIndexKeyPattern(keys) }));
  const items = buildMongoCompletionItemsFromContext(context, { ...known, indexes }).slice(0, 200);
  const line = /[^\n]*/;
  return {
    from: context.from,
    items: items.map((item) => {
      const to = place.cursor + (item.replaceClosingQuote && place.text[place.cursor] === item.replaceClosingQuote ? 1 : 0);
      return { label: item.label, detail: item.detail ?? "", type: item.type, apply: foldMongoKeySeparator(item.apply ?? item.label, line.exec(place.text.slice(to))![0]), to };
    }),
  };
}

/** The commands laid out. The caret stays behind the character it is behind. */
export function formatShell({ sql, anchor, head, settings }: { sql: string; anchor: number; head: number; settings?: { sqlFormatter?: object | null } }) {
  const text = formatMongoShellText(sql, settings?.sqlFormatter ?? undefined);
  if (anchor !== head) return { text, anchor: 0, head: text.length };
  let left = sql.slice(0, head).replace(/\s/g, "").length;
  let at = 0;
  while (left > 0 && at < text.length) if (/\S/.test(text[at++]!)) left--;
  return { text, anchor: at, head: at };
}

/** SQL as commands of the shell. */
export const translate = ({ sql }: { sql: string }) => translateMongoSqlScript(sql);

/** What is wrong with the commands, and which change more than they may be meant to. */
export function problems({ text, cursor }: { text: string; cursor: number }) {
  const lines = text.split("\n");
  const starts = [0];
  for (const line of lines) starts.push(starts[starts.length - 1] + line.length + 1);
  return buildMongoSyntaxDiagnostics(text, cursor).flatMap(({ span, message, severity }) => {
    const from = starts[span.start_line - 1] + span.start_column - 1;
    const to = starts[span.end_line - 1] + Math.min(span.end_column, lines[span.end_line - 1].length); // the last column is in it
    return from < to ? [{ from, to, message, error: severity === "error" }] : [];
  });
}
