// What the web client makes of MongoDB documents, conditions and changes, for mongo_script.rs.
// The rules are those of DocumentBrowser.vue. See build-mongo.mjs.
import { formatDocumentStoreIdLabel, parseDocumentStoreJsonDocument, planDocumentStoreIdentityMigration, prepareDocumentStoreWriteDocument, serializeDocumentStoreId, stringifyDocumentStoreValue } from "@/lib/app/documentJsonValues";
import { currentDocumentFilterJson, currentDocumentSortJson, documentStoreProviderFor, formatDocumentQueryInput } from "@/lib/app/documentStoreProvider";
import { splitInsertJsonDocumentTexts } from "@/lib/dataGrid/insertJsonDocument";
import { parseMongoSortInput } from "@/lib/document/documentConditionSync";
import { documentQueryMenuDetail } from "@/lib/mongo/documentQueryMenu";
import {
  buildMongoCompletionItemsFromContext,
  getMongoDocumentQueryCompletionContext,
  inferMongoCompletionFields,
  mongoCompletionNeedsFields,
  plainMongoCompletionInsertion,
  shouldAutoOpenMongoDocumentQueryCompletion,
  type MongoCompletionField,
  type MongoDocumentQueryKind,
} from "@/lib/mongo/mongoCompletion";
import {
  buildMongoCopyDocumentFromOriginal,
  buildMongoInsertDocument,
  buildMongoUpdateDocument,
  formatMongoDeleteIdCondition,
  formatMongoPageJson,
  formatMongoShellLiteral,
  MONGO_DOCUMENT_GRID_NULL,
  mongoDocumentDisplayText,
  mongoDocumentGridColumnTypes,
  mongoDocumentGridDisplayText,
  mongoDocumentGridEditorText,
  mongoDocumentGridValue,
  mongoDocumentIdForGrid,
  serializeMongoDeleteId,
  serializeMongoDocumentId,
  type MongoInputValue,
} from "@/lib/mongo/mongoDocumentValues";

type Document = Record<string, unknown>;

/** Documents as the core reads them. Only `typed` ones keep every BSON type. */
interface Documents {
  documents: Document[];
  typed: Document[] | null;
}

/** A cell with the text its editor starts with, and what it shows when that is another. */
type Cell = null | number | boolean | string | { text: string; shown?: string; json?: boolean };

/** A cell from the grid. `$null` is a BSON null, and null is no field. */
type Input = MongoInputValue | { $null: true };

const provider = documentStoreProviderFor("mongodb");
const typedOf = (page: Documents, index: number) => page.typed?.[index] ?? page.documents[index];
const input = (value: Input): MongoInputValue => (value !== null && typeof value === "object" ? MONGO_DOCUMENT_GRID_NULL : value);

function cell(document: Document, column: string): Cell {
  if (document[column] === undefined) return "";
  const value = column === "_id" ? mongoDocumentIdForGrid(document[column]) : mongoDocumentGridValue(document[column]);
  if (column === "_id" && typeof document._id === "object") return { text: String(value), shown: mongoDocumentDisplayText(document._id), json: typeof value === "string" && value.startsWith("{") };
  if (value === null || value === MONGO_DOCUMENT_GRID_NULL) return null;
  const text = mongoDocumentGridEditorText(value);
  const shown = mongoDocumentGridDisplayText(value);
  if (text !== undefined || shown !== undefined) return { text: text ?? String(value), shown, json: text !== undefined && typeof document[column] === "object" };
  return value as Cell;
}

export function page({ documents, typed }: Documents) {
  const names = new Set(["_id"]);
  for (const document of documents) for (const name of Object.keys(document)) names.add(name);
  const columns = [...names];
  return {
    columns,
    types: mongoDocumentGridColumnTypes(documents, columns),
    rows: documents.map((document) => columns.map((column) => cell(document, column))),
    previews: documents.map((document) => {
      const fields = Object.keys(document).filter((name) => name !== "_id").slice(0, 3);
      return `${idLabel(document)} - ${fields.map((name) => `${name}: ${stringifyDocumentStoreValue(document[name], "mongodb").substring(0, 30)}`).join(", ")}`;
    }),
    ids: documents.map(idLabel),
    fields: inferMongoCompletionFields(documents),
  };
}

const idLabel = (document: Document) => formatDocumentStoreIdLabel(document._id, "mongodb");

/** A document to read, and to edit. The core keeps the types of what was not changed in it. */
export const document = (page: Documents) => ({
  shown: page.typed ? formatMongoShellLiteral(page.typed[0], { pretty: true }) : stringifyDocumentStoreValue(page.documents[0], "mongodb", 2),
  edited: stringifyDocumentStoreValue(page.documents[0], "mongodb", 2),
});

export const pageJson = (page: Documents) => formatMongoPageJson(page.typed ?? page.documents);

interface Query {
  collection: string;
  filter: string;
  /** Without it all documents are read, whatever the filter says. */
  filters: boolean;
  structured: Document | null;
  sort: string;
  skip: number;
  limit: number;
}

/** The query in JSON, as the shell writes it, and the field it is sorted by. */
export function query(query: Query) {
  const filter = query.filters ? currentDocumentFilterJson(query.filter, query.structured, "mongodb") : undefined;
  const sort = currentDocumentSortJson(query.sort);
  const preview = provider.queryPreview({ collection: query.collection, filterJson: filter ?? "{}", sortJson: sort ?? "", skip: query.skip, limit: query.limit });
  const by = parseMongoSortInput(query.sort)?.[0];
  return { filter, sort, preview, sortedBy: by && { column: by.columnName, descending: by.direction === "desc" } };
}

export const formatQuery = ({ text }: { text: string }) => formatDocumentQueryInput(text, "mongodb");

interface Completion {
  text: string;
  /** In UTF-16 units, as everything here. */
  cursor: number;
  end: number;
  kind: MongoDocumentQueryKind;
  fields: MongoCompletionField[];
  /** The user asked for the list, which otherwise opens where something begins. */
  asked: boolean;
}

/** What can be typed at the cursor, with the text that each choice leaves. */
export function complete({ text, cursor, end, kind, fields, asked }: Completion) {
  if (!asked && !shouldAutoOpenMongoDocumentQueryCompletion(text, cursor, kind)) return { items: [] };
  const context = getMongoDocumentQueryCompletionContext(text, cursor, kind);
  if (context.mode === "none") return { items: [] };
  const sorted = mongoCompletionNeedsFields(context.mode) ? fields : [];
  const items = buildMongoCompletionItemsFromContext(context, { fields: sorted }).slice(0, 100);
  return {
    items: items.map((item) => {
      const to = Math.min(end + (item.replaceClosingQuote ? 1 : 0), text.length);
      const inserted = plainMongoCompletionInsertion(item.apply ?? item.label, text.slice(to));
      return {
        label: item.label,
        detail: documentQueryMenuDetail(item) ?? "",
        type: item.type,
        text: text.slice(0, context.from) + inserted.text + text.slice(to),
        from: context.from + inserted.selectionStart,
        to: context.from + inserted.selectionEnd,
        same: text.slice(context.from, to) === inserted.text,
      };
    }),
  };
}

/** The changes of a grid: cells by the row and the column, rows to delete, rows to add. */
interface Changes extends Documents {
  collection: string;
  columns: string[];
  cells: { row: number; column: number; value: Input }[];
  deleted: number[];
  added: { values: Input[]; copyOf?: number; edited?: number[] }[];
}

type Operation = { update: string; document: string } | { match: string; document?: string } | { delete: string | { bsonDocument: Document } } | { insert: string; typed: boolean };

/**
 * The condition that finds a document whose ID the web client cannot name to the core, which
 * takes it for a string then: a document, a date, a binary or a decimal.
 */
function condition(page: Documents, row: number): Document | undefined {
  const id = page.typed?.[row]?._id;
  const plain = !id || typeof id !== "object" || ["$oid", "$numberInt", "$numberLong", "$numberDouble"].includes(Object.keys(id)[0] ?? "");
  return plain ? undefined : { _id: { $eq: id } };
}

/**
 * A value that was edited as JSON, with the types of what is in it as it was. Text has only
 * one kind of number, and a string in place of a date.
 */
function keepTypes(edited: unknown, before: unknown, typed: unknown): unknown {
  if (JSON.stringify(edited) === JSON.stringify(before)) return typed;
  if (typeof edited === "number" && typed && typeof typed === "object") {
    if ("$numberInt" in typed && Number.isInteger(edited) && Math.abs(edited) < 2 ** 31) return { $numberInt: String(edited) };
    if ("$numberDouble" in typed) return { $numberDouble: String(edited) };
  }
  const nested = (value: unknown): value is Document => !!value && typeof value === "object";
  if (!nested(edited) || !nested(before) || !nested(typed) || Array.isArray(edited) !== Array.isArray(before)) return edited;
  if (Array.isArray(edited)) return edited.map((item, index) => keepTypes(item, (before as unknown as unknown[])[index], (typed as unknown as unknown[])[index]));
  return Object.fromEntries(Object.entries(edited).map(([name, value]) => [name, name in before ? keepTypes(value, before[name], typed[name]) : value]));
}

/** What a save sends to the core, and the same as the shell writes it. */
export function plan({ collection, columns, cells, deleted, added, ...page }: Changes) {
  const operations: Operation[] = [];
  const statements: string[] = [];
  const rows = new Map<number, Map<number, MongoInputValue>>();
  for (const { row, column, value } of cells) {
    if (!rows.has(row)) rows.set(row, new Map());
    rows.get(row)!.set(column, input(value));
  }
  for (const [row, changes] of rows) {
    const update = buildMongoUpdateDocument(changes, columns, typedOf(page, row));
    if (Object.keys(update).length === 0) continue;
    const [document, typed] = [page.documents[row]!, page.typed?.[row]];
    const fields = update.$set as Document | undefined;
    if (typed) for (const name of Object.keys(fields ?? {})) fields![name] = keepTypes(fields![name], document[name], typed[name]);
    const match = condition(page, row);
    operations.push(match ? { match: JSON.stringify(match), document: JSON.stringify(update) } : { update: serializeMongoDocumentId(document._id), document: JSON.stringify(update) });
    statements.push(`db.${collection}.updateOne({_id: ${formatMongoShellLiteral(match ? typed!._id : document._id)}}, ${formatMongoShellLiteral(update)})`);
  }
  for (const row of deleted) {
    const { operation, statement } = removal(collection, page, row);
    operations.push(operation);
    statements.push(statement);
  }
  for (const { values, copyOf, edited } of added) {
    const row = values.map(input);
    const source = copyOf === undefined ? undefined : page.typed?.[copyOf];
    const copy = source && buildMongoCopyDocumentFromOriginal(source, row, columns, columns.map((_, index) => !!edited?.includes(index)), { excludePrimaryKeys: true });
    const document = copy ?? buildMongoInsertDocument(row, columns);
    operations.push({ insert: JSON.stringify(document), typed: !!copy });
    statements.push(`db.${collection}.insertOne(${formatMongoShellLiteral(document)})`);
  }
  return { operations, statements };
}

function removal(collection: string, page: Documents, row: number): { operation: Operation; statement: string } {
  const id = page.documents[row]!._id;
  const match = condition(page, row);
  if (match) return { operation: { match: JSON.stringify(match) }, statement: `db.${collection}.deleteOne({_id: ${formatMongoShellLiteral(page.typed![row]!._id)}})` };
  const target = serializeMongoDeleteId(id, page.typed?.[row]?._id);
  return { operation: { delete: target }, statement: `db.${collection}.deleteOne({_id: ${formatMongoDeleteIdCondition(id, target)}})` };
}

const COMPLAINTS = {
  empty: "Invalid JSON",
  invalid: "Invalid JSON",
  "not-object": "Document JSON must be an object",
  "unsupported-number": "JSON contains a number outside MongoDB int64 range",
};

function parsed(text: string): Document {
  const result = parseDocumentStoreJsonDocument(text, "mongodb");
  if (result.ok) return result.document;
  throw new Error(result.error === "duplicate-key" ? `Duplicate JSON key: ${result.field}` : COMPLAINTS[result.error]);
}

/** The documents of a text, each to be inserted. */
export const insertion = ({ text }: { text: string }) => splitInsertJsonDocumentTexts(text).map((part) => ({ insert: written(parsed(part), "insert"), typed: true }));

const written = (document: Document, mode: "insert" | "update") => stringifyDocumentStoreValue(prepareDocumentStoreWriteDocument(document, { kind: "mongodb", mode }), "mongodb");

/** A document in place of another. One with another ID is added before the first goes. */
export function replacement({ text, ...page }: { text: string } & Documents) {
  const edited = parsed(text);
  const document = page.typed ? (keepTypes(edited, page.documents[0], page.typed[0]) as Document) : edited;
  const current = page.documents[0]!._id;
  const currentId = serializeDocumentStoreId(current, "mongodb");
  const id = "_id" in edited ? serializeDocumentStoreId(edited._id, "mongodb") : currentId;
  const plan = planDocumentStoreIdentityMigration({ write: { id }, current: { id: currentId } });
  const match = condition(page, 0);
  if (plan.action === "replace" && match) return [{ match: JSON.stringify(match), document: written(document, "update") }];
  if (plan.action === "replace") return [{ update: plan.writeId, document: written(document, "update") }];
  return [{ insert: written(document, "insert"), typed: true }, removal("", page, 0).operation];
}
