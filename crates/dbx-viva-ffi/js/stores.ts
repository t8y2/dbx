// What the web client sends to the stores of documents that are no MongoDB and no
// Elasticsearch, for elastic_documents.rs. The rules are those of DocumentBrowser.vue. See
// build-mongo.mjs.
import { formatCouchDbDocumentOperationPreview, formatMeilisearchDocumentOperationPreview, formatSolrDocumentOperationPreview } from "@/lib/app/documentStoreSave";
import { parseDocumentStoreInputValue, parseDocumentStoreJsonDocument, planDocumentStoreIdentityMigration, prepareDocumentStoreWriteDocument, serializeDocumentStoreId, stringifyDocumentStoreValue } from "@/lib/app/documentJsonValues";
import { splitInsertJsonDocumentTexts } from "@/lib/dataGrid/insertJsonDocument";
import type { MongoInputValue } from "@/lib/mongo/mongoDocumentValues";
import { plain, readDocument, type Document, type Input } from "./elastic-values";
import { complaint } from "./mongo-complaints";

export type StoreKind = "dynamodb" | "couchdb" | "solr" | "meilisearch";
type Operation = { action: "put"; id: string; document: string } | { action: "insert"; document: string } | { action: "delete"; id: string };

interface Store {
  kind: StoreKind;
  collection: string;
  /** The attributes of the key of a table of DynamoDB. */
  keys?: string[];
  documents: string[];
}

interface Changes extends Store {
  columns: string[];
  cells: { row: number; column: number; value: Input }[];
  deleted: number[];
  added: { values: Input[] }[];
}

/** An item of DynamoDB with its key, which can also be given as its _id. */
function identified(document: Document, keys: string[] = []): { document: Document; id: string } {
  const next = { ...document };
  const given = next._id && typeof next._id === "object" && !Array.isArray(next._id) ? (next._id as Document) : undefined;
  const identity: Document = {};
  for (const key of keys) {
    const value = next[key] ?? given?.[key];
    if (value === undefined || value === null || value === "") throw new Error(`DynamoDB items require the key attribute ${key}`);
    next[key] = value;
    identity[key] = value;
  }
  next._id = identity;
  return { document: next, id: serializeDocumentStoreId(identity, "dynamodb") };
}

type Action = "insert" | "upsert" | "update" | "delete";

function request({ kind, collection }: Store, action: Action, id: unknown, document?: Document): string {
  switch (kind) {
    case "dynamodb": {
      const lines = [`DBX DYNAMODB ${action === "insert" ? "INSERT" : action === "delete" ? "DELETE" : "PUT"} ITEM`, `table: ${JSON.stringify(collection)}`];
      if (id !== undefined) lines.push("key:", stringifyDocumentStoreValue(id, kind, 2));
      if (document) lines.push("item:", stringifyDocumentStoreValue(document, kind, 2));
      return lines.join("\n");
    }
    case "couchdb":
      return formatCouchDbDocumentOperationPreview({ action, database: collection, id, document });
    case "solr":
      return formatSolrDocumentOperationPreview({ action, core: collection, id, document });
    case "meilisearch":
      return formatMeilisearchDocumentOperationPreview({ action, index: collection, id, document });
  }
}

/** What a save sends to the core, and how that is shown. */
export function storePlan(changes: Changes) {
  const { kind, keys, columns, cells, deleted, added, documents } = changes;
  const operations: Operation[] = [];
  const statements: string[] = [];
  const json = (document: Document) => stringifyDocumentStoreValue(document, kind);
  const rows = new Map<number, [string, MongoInputValue][]>();
  for (const { row, column, value } of cells) {
    const name = columns[column];
    if (!name || name === "_id") continue;
    if (!rows.has(row)) rows.set(row, []);
    rows.get(row)!.push([name, plain(value)]);
  }
  for (const [row, values] of rows) {
    const before = readDocument(documents[row]!);
    const after = { ...before };
    for (const [name, value] of values) {
      if (value === null) delete after[name];
      else after[name] = parseDocumentStoreInputValue(value, kind);
    }
    const document = prepareDocumentStoreWriteDocument(kind === "dynamodb" ? identified(after, keys).document : after, { kind, mode: "update" });
    operations.push({ action: "put", id: serializeDocumentStoreId(before._id, kind), document: json(document) });
    statements.push(request(changes, "update", before._id, document));
  }
  for (const row of deleted) {
    const { _id } = readDocument(documents[row]!);
    operations.push({ action: "delete", id: serializeDocumentStoreId(_id, kind) });
    statements.push(request(changes, "delete", _id));
  }
  for (const { values } of added) {
    const document: Document = {};
    let id: unknown;
    columns.forEach((name, column) => {
      const value = plain(values[column] ?? null);
      if (!name || value === null || (name === "_id" && value === "")) return;
      if (name === "_id") id = parseDocumentStoreInputValue(value, kind);
      else document[name] = parseDocumentStoreInputValue(value, kind);
    });
    if (kind === "dynamodb") {
      const item = identified(id === undefined ? document : { ...document, _id: id }, keys);
      operations.push({ action: "insert", document: json(item.document) });
      statements.push(request(changes, "insert", item.document._id, item.document));
    } else {
      operations.push(id === undefined ? { action: "insert", document: json(document) } : { action: "put", id: serializeDocumentStoreId(id, kind), document: json(document) });
      statements.push(request(changes, id === undefined ? "insert" : "upsert", id, document));
    }
  }
  return { operations, statements };
}

function parsed(text: string, kind: StoreKind): Document {
  const result = parseDocumentStoreJsonDocument(text, kind);
  if (result.ok) return result.document;
  throw new Error(complaint(result));
}

/** The ID a document is written under, or nothing. */
function named(id: unknown, kind: StoreKind): string | undefined {
  const name = id === undefined || id === null || id === "" ? "" : serializeDocumentStoreId(id, kind);
  return name.trim() ? name : undefined;
}

const body = (document: Document, kind: StoreKind, mode: "insert" | "update") => stringifyDocumentStoreValue(prepareDocumentStoreWriteDocument(document, { kind, mode }), kind);

/** The documents of a text, each to be added. */
export const storeInsertion = ({ text, kind, keys }: { text: string } & Store): Operation[] =>
  splitInsertJsonDocumentTexts(text).map((part) => {
    const document = parsed(part, kind);
    if (kind === "dynamodb") return { action: "insert", document: body(identified(document, keys).document, kind, "insert") };
    const id = named(document._id, kind);
    return id ? { action: "put", id, document: body(document, kind, "update") } : { action: "insert", document: body({ ...document, _id: undefined }, kind, "update") };
  });

/** A document in place of another. One with another ID is added before the first goes. */
export function storeReplacement({ text, kind, keys, documents }: { text: string } & Store): Operation[] {
  const old = serializeDocumentStoreId(readDocument(documents[0]!)._id, kind);
  const edited = parsed(text, kind);
  // The driver of DynamoDB moves an item itself when its key is another one.
  if (kind === "dynamodb") return [{ action: "put", id: old, document: body(identified(edited, keys).document, kind, "update") }];
  const id = "_id" in edited ? named(edited._id, kind) : old;
  if (!id) throw new Error("A valid _id is required when changing document identity.");
  const plan = planDocumentStoreIdentityMigration({ write: { id }, current: { id: old } });
  const put: Operation = { action: "put", id, document: body(plan.action === "replace" ? edited : moved(edited, kind), kind, "update") };
  return plan.action === "replace" ? [put] : [put, { action: "delete", id: old }];
}

/** A document of CouchDB under another ID is a new one, which has no revision yet. */
function moved(document: Document, kind: StoreKind): Document {
  if (kind !== "couchdb") return document;
  const { _rev, ...rest } = document;
  return rest;
}
