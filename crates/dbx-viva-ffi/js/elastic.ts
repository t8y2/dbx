// What the web client makes of the documents of an Elasticsearch index, for
// elastic_documents.rs. The rules are those of DocumentBrowser.vue. See build-mongo.mjs.
//
// Documents come and go as the text the server sent: a number of Elasticsearch can have more
// digits than one of JavaScript.
import {
  documentStoreValueForGrid,
  formatDocumentStoreIdLabel,
  normalizeDocumentStoreRouting,
  parseDocumentStoreInputValue,
  parseDocumentStoreJsonDocument,
  planDocumentStoreIdentityMigration,
  prepareDocumentStoreWriteDocument,
  resolveDocumentStoreWriteRouting,
  serializeDocumentStoreId,
  stringifyDocumentStoreValue,
} from "@/lib/app/documentJsonValues";
import {
  buildElasticsearchQueryFromRules,
  currentDocumentFilterJson,
  currentDocumentSortJson,
  documentStoreProviderFor,
  elasticsearchFieldPathTreeFromFieldNames,
  elasticsearchQueryTypeOptions,
  elasticsearchStructuredFilter,
  formatDocumentQueryInput,
  type DocumentFieldPathNode,
  type DocumentFilterRule,
  type DocumentStoreKind,
} from "@/lib/app/documentStoreProvider";
import { stringifyJsonPreservingLargeNumbers } from "@/lib/common/safeJsonFormat";
import { splitInsertJsonDocumentTexts } from "@/lib/dataGrid/insertJsonDocument";
import { parseMongoSortInput } from "@/lib/document/documentConditionSync";
import { mongoDocumentDisplayValue, type MongoInputValue } from "@/lib/mongo/mongoDocumentValues";
import { plain, readDocument as read, type Document, type Input } from "./elastic-values";
import type { DatabaseType } from "@/types/database";
import { complaint } from "./mongo-complaints";

type Cell = null | number | boolean | string | { text: string; json: true };

interface Source {
  documents: string[];
  /** The server they are from, Elasticsearch when it is not told. */
  kind?: DocumentStoreKind;
}

const KIND: DocumentStoreKind = "elasticsearch";
const json = (value: unknown, indent?: number) => stringifyDocumentStoreValue(value, KIND, indent);

function cell(document: Document, column: string, kind: DocumentStoreKind): Cell {
  const value = mongoDocumentDisplayValue(document[column]);
  if (value === undefined || value === null) return null;
  const shown = documentStoreValueForGrid(value, kind);
  return typeof value === "object" && typeof shown === "string" && /^[{[]/.test(shown) ? { text: shown, json: true } : (shown as Cell);
}

export function elasticPage({ documents, kind = KIND }: Source) {
  const found = documents.map(read);
  const names = new Set(["_id"]);
  for (const document of found) for (const name of Object.keys(document)) names.add(name);
  const columns = [...names];
  const ids = found.map((document) => formatDocumentStoreIdLabel(document._id, kind));
  return {
    columns,
    types: [],
    rows: found.map((document) => columns.map((column) => cell(document, column, kind))),
    previews: found.map((document, row) => {
      const fields = Object.keys(document).filter((name) => name !== "_id").slice(0, 3);
      return `${ids[row]} - ${fields.map((name) => `${name}: ${json(document[name]).substring(0, 30)}`).join(", ")}`;
    }),
    ids,
    fields: [],
  };
}

interface Query {
  collection: string;
  filter: string;
  /** Without it only the text is searched for. */
  filters: boolean;
  sort: string;
  /** What is searched for in all fields. */
  text: string;
  /** What the rules of the builder make, in JSON. */
  rules: string;
  limit: number;
  skip?: number;
  kind?: DocumentStoreKind;
  /** Of a table of DynamoDB. */
  index?: string;
}

export function elasticQuery({ collection, filter: typed, filters, sort: order, text, rules, limit, skip = 0, kind = KIND, index }: Query) {
  let filter = filters ? currentDocumentFilterJson(typed, rules ? JSON.parse(rules) : null, kind) : undefined;
  if (index) filter = JSON.stringify({ ...(filter ? JSON.parse(filter) : {}), $index: index });
  if (text) {
    const search = elasticsearchStructuredFilter({ query_string: { query: text, lenient: true } });
    filter = JSON.stringify(filter ? { $and: [JSON.parse(filter), search] } : search);
  }
  const sort = currentDocumentSortJson(order);
  const by = parseMongoSortInput(order)?.[0];
  return {
    filter,
    sort,
    preview: documentStoreProviderFor(kind as DatabaseType).queryPreview({ collection, filterJson: filter ?? "{}", sortJson: sort ?? "", skip, limit }),
    sortedBy: by && { column: by.columnName, descending: by.direction === "desc" },
  };
}

export const elasticFormat = ({ text, kind = KIND }: { text: string; kind?: DocumentStoreKind }) => formatDocumentQueryInput(text, kind);

/** The fields of the builder, each after the one it is in, with the kinds of query it takes. */
export function elasticFields({ names, types }: { names: string[]; types: Record<string, string> }) {
  const all = [...new Set([...Object.keys(types), ...names, "_id", "_routing"])].filter(Boolean);
  const rows = (nodes: readonly DocumentFieldPathNode[], depth = 0): object[] =>
    nodes.flatMap(({ path, label, selectable, children }) => [
      { path, label, shown: path, kind: "scalar", selectable, depth, type: types[path] ?? "", queries: elasticsearchQueryTypeOptions(types[path]) },
      ...rows(children, depth + 1),
    ]);
  return rows(elasticsearchFieldPathTreeFromFieldNames(all, new Map(Object.entries(types))));
}

/** The query that rules make, or nothing while none of them is complete. */
export function elasticRules({ rules }: { rules: DocumentFilterRule[] }) {
  const query = elasticsearchStructuredFilter(buildElasticsearchQueryFromRules(rules));
  return { rules: query ? JSON.stringify(query) : "", count: rules.filter((rule) => buildElasticsearchQueryFromRules([rule])).length };
}

/** A change as the core takes it. Without an ID the server makes one. */
type Operation = { action: "put"; id: string; document: string; routing?: string } | { action: "insert"; document: string; routing?: string } | { action: "delete"; id: string; routing?: string; type?: string };

interface Changes extends Source {
  collection: string;
  columns: string[];
  cells: { row: number; column: number; value: Input }[];
  deleted: number[];
  added: { values: Input[] }[];
}

const metadata = (column: string | undefined) => !column || column === "_id" || column === "_routing";
const routingOf = (document: Document) => normalizeDocumentStoreRouting(document._routing);
const typeOf = (document: Document) => (typeof document._type === "string" && document._type.trim() ? document._type.trim() : undefined);
const place = (collection: string, endpoint: string, id: string, routing?: string) => `/${collection}/${endpoint}/${encodeURIComponent(id)}${routing ? `?routing=${encodeURIComponent(routing)}` : ""}`;
const body = (document: Document, mode: "insert" | "update") => prepareDocumentStoreWriteDocument(document, { kind: KIND, mode });

function removal(document: Document): Operation {
  return { action: "delete", id: serializeDocumentStoreId(document._id, KIND), routing: routingOf(document), type: typeOf(document) };
}

/** What a save sends to the core, and the same as requests. */
export function elasticPlan({ collection, columns, cells, deleted, added, documents }: Changes) {
  const operations: Operation[] = [];
  const statements: string[] = [];
  const rows = new Map<number, [string, MongoInputValue][]>();
  for (const { row, column, value } of cells) {
    const name = columns[column];
    if (metadata(name)) continue;
    if (!rows.has(row)) rows.set(row, []);
    rows.get(row)!.push([name!, plain(value)]);
  }
  for (const [row, changes] of rows) {
    const document = read(documents[row]!);
    const [id, routing] = [serializeDocumentStoreId(document._id, KIND), routingOf(document)];
    for (const [name, value] of changes) {
      if (value === null) delete document[name];
      else document[name] = parseDocumentStoreInputValue(value, KIND);
    }
    const written = body(document, "update");
    operations.push({ action: "put", id, document: json(written), routing });
    // The web client shows an update of the changed fields, and writes the whole document.
    statements.push(`PUT ${place(collection, "_doc", id, routing)}\n${json(written, 2)}`);
  }
  for (const row of deleted) {
    const operation = removal(read(documents[row]!)) as Extract<Operation, { action: "delete" }>;
    operations.push(operation);
    statements.push(`DELETE ${place(collection, "_doc", operation.id, operation.routing)}`);
  }
  for (const { values } of added) {
    const value = (name: string) => {
      const column = columns.indexOf(name);
      return column < 0 ? null : plain(values[column] ?? null);
    };
    const document: Document = {};
    columns.forEach((name, column) => {
      const given = plain(values[column] ?? null);
      if (!metadata(name) && given !== null) document[name] = parseDocumentStoreInputValue(given, KIND);
    });
    const id = value("_id");
    const routing = normalizeDocumentStoreRouting(value("_routing"));
    if (id === null || id === "") {
      operations.push({ action: "insert", document: json(document), routing });
      statements.push(`POST /${collection}/_doc${routing ? `?routing=${encodeURIComponent(routing)}` : ""}\n${json(document, 2)}`);
    } else {
      const name = serializeDocumentStoreId(parseDocumentStoreInputValue(id, KIND), KIND);
      operations.push({ action: "put", id: name, document: json(document), routing });
      statements.push(`PUT ${place(collection, "_doc", name, routing)}\n${json(document, 2)}`);
    }
  }
  return { operations, statements };
}

function parsed(text: string): Document {
  const result = parseDocumentStoreJsonDocument(text, KIND);
  if (result.ok) return result.document;
  throw new Error(complaint(result));
}

/** The ID a document is written under, or nothing. */
function named(id: unknown): string | undefined {
  const name = id === null || id === undefined ? "" : serializeDocumentStoreId(id, KIND).trim();
  return name || undefined;
}

/** The documents of a text, each to be added. */
export const elasticInsertion = ({ text }: { text: string }): Operation[] =>
  splitInsertJsonDocumentTexts(text).map((part) => {
    const document = parsed(part);
    const [id, routing] = [named(document._id), routingOf(document)];
    return id ? { action: "put", id, document: json(body(document, "update")), routing } : { action: "insert", document: json(body({ ...document, _id: undefined }, "update")), routing };
  });

/** A document in place of another. One with another ID or routing is added before the first goes. */
export function elasticReplacement({ text, documents }: { text: string } & Source): Operation[] {
  const document = parsed(text);
  const current = read(documents[0]!);
  const old = removal(current) as Extract<Operation, { action: "delete" }>;
  const id = "_id" in document ? named(document._id) : old.id;
  if (!id) throw new Error("A valid _id is required when changing document identity.");
  const plan = planDocumentStoreIdentityMigration({ write: { id, routing: resolveDocumentStoreWriteRouting(document, old.routing) }, current: { id: old.id, routing: old.routing } });
  const put: Operation = { action: "put", id: plan.writeId, document: json(body(document, "update")), routing: plan.writeRouting };
  return plan.action === "replace" ? [put] : [put, old];
}

/** A document to read and to edit. */
export function elasticDocument({ documents }: Source) {
  const text = json(read(documents[0]!), 2);
  return { shown: text, edited: text };
}

export const elasticJson = ({ documents }: Source) => stringifyJsonPreservingLargeNumbers(documents.map(read), 2);

/** The rows of documents in a file. In JSON what is in a field stays what it is. */
export function elasticRows({ documents, columns, json: whole, kind = KIND }: Source & { columns: string[]; json: boolean }) {
  return documents.map((text) => {
    const document = read(text);
    return columns.map((column) => {
      const value = document[column];
      if (value === undefined || value === null) return null;
      const shown = documentStoreValueForGrid(value, kind);
      // The application writes the numbers that JavaScript has no place for, by their text.
      return whole && typeof value === "object" ? { raw: shown } : shown;
    });
  });
}
