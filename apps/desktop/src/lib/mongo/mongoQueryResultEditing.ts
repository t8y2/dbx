import { buildMongoUpdateDocument, formatMongoDeleteIdCondition, formatMongoShellLiteral, requireMongoSingleDeleteReceipt, serializeMongoDeleteId, serializeMongoDocumentId, type MongoDeleteId, type MongoInputValue } from "@/lib/mongo/mongoDocumentValues";
import { toRaw } from "vue";
import { connectionConfigFingerprint } from "@/lib/connection/connectionDatabaseInfo";
import type { ConnectionConfig } from "@/types/database";

export type MongoQueryWriteLocation = { connectionId: string; database: string; collection: string; revision: number; fingerprint: string };
export type MongoReadSource = { location: MongoQueryWriteLocation; token: string };
const mongoQueryWriteSources = new WeakMap<object, MongoReadSource & { serializedId: string }>();

export function captureMongoWriteLocation(store: { getConfig: (id: string) => ConnectionConfig | undefined; connectionStateRevision: (id: string) => number }, connectionId: string, database: string, collection: string): MongoQueryWriteLocation | undefined {
  const config = store.getConfig(connectionId);
  if (!config) return undefined;
  return { connectionId, database, collection, revision: store.connectionStateRevision(connectionId), fingerprint: connectionConfigFingerprint(config) };
}

export function sameMongoWriteLocation(first: MongoQueryWriteLocation | undefined, second: MongoQueryWriteLocation | undefined): boolean {
  return !!first && !!second && first.connectionId === second.connectionId && first.database === second.database && first.collection === second.collection && first.revision === second.revision && first.fingerprint === second.fingerprint;
}

/** Provenance is kept in memory so restored display results cannot acquire write authority. */
export function registerMongoQueryWriteSource(document: unknown, source: MongoReadSource): void {
  if (source.token && document && typeof document === "object" && !Array.isArray(document)) {
    const raw = toRaw(document);
    const rawId = (document as Record<string, unknown>)._id;
    if (rawId != null && !mongoQueryWriteSources.has(raw)) {
      mongoQueryWriteSources.set(raw, { location: { ...source.location }, token: source.token, serializedId: JSON.stringify(rawId) });
    }
  }
}

export function mongoQueryWriteSource(document: unknown, location: MongoQueryWriteLocation | undefined): (MongoReadSource & { document: Record<string, unknown> }) | undefined {
  if (!document || typeof document !== "object" || Array.isArray(document)) return undefined;
  const source = mongoQueryWriteSources.get(toRaw(document));
  if (!source || !sameMongoWriteLocation(source.location, location)) return undefined;
  const record = document as Record<string, unknown>;
  return record._id != null && JSON.stringify(record._id) === source.serializedId ? { document: record, location: source.location, token: source.token } : undefined;
}

export function mongoQueryWriteDocument(document: unknown, location: MongoQueryWriteLocation | undefined): Record<string, unknown> | undefined {
  return mongoQueryWriteSource(document, location)?.document;
}

export interface MongoQueryResultGridChanges {
  dirtyRows: Map<number, Map<number, MongoInputValue>>;
  deletedRows: Set<number>;
  columns: string[];
  rows: MongoInputValue[][];
}

export interface MongoQueryResultEditTarget {
  idColumn: string;
  /** Raw document behind a grid row, used for BSON-faithful `_id` values and field types. */
  documentAt: (rowIndex: number) => unknown;
}

export type MongoQueryResultOperation = { kind: "update"; rowIndex: number; id: unknown; update: Record<string, unknown> } | { kind: "delete"; rowIndex: number; id: unknown };

/**
 * Resolves the `_id` a mutation should target. The grid cell only carries a
 * display value, so require the original document's `_id` to keep BSON types
 * intact. A blank cell may represent an unsaved row.
 */
function mongoQueryResultRowId(row: MongoInputValue[] | undefined, idColumnIndex: number, document: unknown): unknown {
  const rawId = document && typeof document === "object" && !Array.isArray(document) ? (document as Record<string, unknown>)._id : undefined;
  if (rawId != null) return rawId;
  const displayed = row?.[idColumnIndex];
  if (displayed == null || String(displayed).trim() === "") return undefined;
  // The same rendered cell can represent a string, number, or ObjectId. Never
  // reconstruct a write filter from it, even for older or restored results.
  throw new Error("Reload this MongoDB result before writing: the original _id is unavailable.");
}

/**
 * Turns pending grid changes into the MongoDB mutations that apply them.
 * Updates come first so a shell preview reads in the same order it executes;
 * a row marked for deletion never carries dirty cells, since the grid drops
 * its edits when the row is marked.
 */
export function buildMongoQueryResultOperations(changes: MongoQueryResultGridChanges, target: MongoQueryResultEditTarget): MongoQueryResultOperation[] {
  const idColumnIndex = changes.columns.indexOf(target.idColumn);
  if (idColumnIndex < 0) return [];

  const operations: MongoQueryResultOperation[] = [];

  for (const [rowIndex, dirtyColumns] of changes.dirtyRows) {
    const document = target.documentAt(rowIndex);
    const id = mongoQueryResultRowId(changes.rows[rowIndex], idColumnIndex, document);
    if (id === undefined) continue;
    const update = buildMongoUpdateDocument(dirtyColumns, changes.columns, document);
    if (Object.keys(update).length === 0) continue;
    operations.push({ kind: "update", rowIndex, id, update });
  }

  for (const rowIndex of changes.deletedRows) {
    const id = mongoQueryResultRowId(changes.rows[rowIndex], idColumnIndex, target.documentAt(rowIndex));
    if (id === undefined) continue;
    operations.push({ kind: "delete", rowIndex, id });
  }

  return operations;
}

export function prepareMongoQueryResultWrite(
  changes: MongoQueryResultGridChanges,
  target: MongoQueryResultEditTarget & { collection: string; stillCurrent: () => boolean; writeTokenAt?: (rowIndex: number) => string | undefined },
  dispatch: { delete: (id: MongoDeleteId, token?: string) => Promise<unknown>; update: (id: string, update: string, token?: string) => Promise<unknown> },
  inserts: Array<{ preview: string; dispatch: () => Promise<unknown> }> = [],
) {
  const changed = "The MongoDB result changed. Reopen the result and verify any pending edits before saving.";
  if (!target.stillCurrent()) throw new Error(changed);
  for (const rowIndex of [...changes.dirtyRows.keys(), ...changes.deletedRows]) {
    if (!target.documentAt(rowIndex)) throw new Error(changed);
  }
  const operations: Array<{ preview: string; isCurrent: () => boolean; dispatch: () => Promise<unknown> }> = buildMongoQueryResultOperations(changes, target).map((operation) => {
    const sourceDocument = target.documentAt(operation.rowIndex);
    const token = target.writeTokenAt?.(operation.rowIndex);
    if (target.writeTokenAt && !token) throw new Error(changed);
    const isCurrent = () => sourceDocument === target.documentAt(operation.rowIndex) && token === target.writeTokenAt?.(operation.rowIndex);
    if (operation.kind === "delete") {
      const id = serializeMongoDeleteId(undefined, JSON.parse(JSON.stringify(operation.id)));
      return {
        preview: formatMongoQueryResultOperationPreview(target.collection, operation, id),
        isCurrent,
        dispatch: async () => requireMongoSingleDeleteReceipt(await (token ? dispatch.delete(id, token) : dispatch.delete(id))),
      };
    }
    const id = serializeMongoDocumentId(operation.id);
    const update = JSON.stringify(operation.update);
    return {
      preview: formatMongoQueryResultOperationPreview(target.collection, operation),
      isCurrent,
      dispatch: async () => {
        await (token ? dispatch.update(id, update, token) : dispatch.update(id, update));
      },
    };
  });
  operations.push(...inserts.map((insert) => ({ ...insert, isCurrent: target.stillCurrent })));
  const stillCurrent = () => target.stillCurrent() && operations.every((operation) => operation.isCurrent());
  return {
    statements: operations.map((operation) => operation.preview),
    stillCurrent,
    save: async () => {
      let completed = 0;
      try {
        if (!stillCurrent()) throw new Error(changed);
        for (const operation of operations) {
          if (!target.stillCurrent() || !operation.isCurrent()) throw new Error(changed);
          await operation.dispatch();
          completed++;
        }
        if (!stillCurrent()) throw new Error(changed);
      } catch (error) {
        if (!completed) throw error;
        throw new Error(`MongoDB confirmed ${completed} of ${operations.length} changes. ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  };
}

export function mongoCollectionExpression(collection: string): string {
  return `db.getCollection(${JSON.stringify(collection)})`;
}

export function formatMongoQueryResultOperationPreview(collection: string, operation: MongoQueryResultOperation, deleteId?: MongoDeleteId): string {
  const condition = formatMongoDeleteIdCondition(operation.id, deleteId);
  const filter = `{_id: ${condition}}`;
  if (operation.kind === "delete") return `${mongoCollectionExpression(collection)}.deleteOne(${filter})`;
  return `${mongoCollectionExpression(collection)}.updateOne(${filter}, ${formatMongoShellLiteral(operation.update)})`;
}
