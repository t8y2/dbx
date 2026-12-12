import { describe, expect, it, vi } from "vitest";
import { buildMongoQueryResultOperations, formatMongoQueryResultOperationPreview, mongoQueryWriteDocument, prepareMongoQueryResultWrite, registerMongoQueryWriteSource, type MongoQueryResultGridChanges } from "@/lib/mongo/mongoQueryResultEditing";
import type { MongoInputValue } from "@/lib/mongo/mongoDocumentValues";

const COLUMNS = ["_id", "name", "score"];

function changes(overrides: Partial<MongoQueryResultGridChanges> = {}): MongoQueryResultGridChanges {
  return {
    dirtyRows: new Map(),
    deletedRows: new Set(),
    columns: COLUMNS,
    rows: [
      ["507f1f77bcf86cd799439011", "ada", 1],
      ["507f1f77bcf86cd799439012", "bob", 2],
    ],
    ...overrides,
  };
}

function documents(): unknown[] {
  return [
    { _id: { $oid: "507f1f77bcf86cd799439011" }, name: "ada", score: 1 },
    { _id: { $oid: "507f1f77bcf86cd799439012" }, name: "bob", score: 2 },
  ];
}

function target(documentList: unknown[] = documents()) {
  return { idColumn: "_id", documentAt: (rowIndex: number) => documentList[rowIndex] };
}

function dirty(entries: [number, [number, MongoInputValue][]][]): Map<number, Map<number, MongoInputValue>> {
  return new Map(entries.map(([rowIndex, cells]) => [rowIndex, new Map(cells)]));
}

describe("MongoDB query result grid mutations", () => {
  it("requires the current raw BSON document and checks its exact source and ID", () => {
    const location = { connectionId: "conn", database: "db", collection: "users", revision: 1, fingerprint: "mongo-a" };
    const id = "507f1f77bcf86cd799439011";
    const text = { _id: id };
    const object = { _id: { $oid: id } as unknown };
    registerMongoQueryWriteSource(text, { location, token: "read-source" });
    registerMongoQueryWriteSource(object, { location, token: "read-source" });

    expect(mongoQueryWriteDocument({ ...object }, location)).toBeUndefined();
    expect(mongoQueryWriteDocument(text, { ...location, collection: "elsewhere" })).toBeUndefined();
    expect(mongoQueryWriteDocument(text, { ...location, revision: 2 })).toBeUndefined();
    expect(mongoQueryWriteDocument(text, { ...location, fingerprint: "mongo-b" })).toBeUndefined();
    registerMongoQueryWriteSource(text, { location: { ...location, fingerprint: "mongo-b" }, token: "source-b" });
    expect(mongoQueryWriteDocument(text, { ...location, fingerprint: "mongo-b" })).toBeUndefined();
    expect(mongoQueryWriteDocument(text, location)?._id).toBe(id);
    expect(mongoQueryWriteDocument(object, location)?._id).toEqual({ $oid: id });
    object._id = id;
    expect(mongoQueryWriteDocument(object, location)).toBeUndefined();
  });

  it("freezes write values and stops the remaining operations when the source changes", async () => {
    let stillCurrent = true;
    const id = "507f1f77bcf86cd799439011";
    const edit = changes({ dirtyRows: dirty([[0, [[1, "confirmed name"]]]]), deletedRows: new Set([1]) });
    const dispatch = {
      update: vi.fn(async () => {
        stillCurrent = false;
      }),
      delete: vi.fn(async () => 1),
    };
    const plan = prepareMongoQueryResultWrite(
      edit,
      {
        ...target([{ _id: id }, { _id: { $oid: id } }]),
        collection: "users",
        stillCurrent: () => stillCurrent,
      },
      dispatch,
    );
    edit.dirtyRows.get(0)!.set(1, "changed while confirming");

    await expect(plan.save()).rejects.toThrow("MongoDB confirmed 1 of 2 changes");
    expect(dispatch.update).toHaveBeenCalledExactlyOnceWith(`__dbx_mongo_string_id__"${id}"`, '{"$set":{"name":"confirmed name"}}');
    expect(dispatch.delete).not.toHaveBeenCalled();
    await expect(plan.save()).rejects.toThrow("The MongoDB result changed");
    expect(dispatch.update).toHaveBeenCalledOnce();
  });

  it.each([0, undefined, "1"])("stops a multi-row save at a malformed delete receipt %s", async (receipt) => {
    const dispatch = { update: vi.fn(), delete: vi.fn().mockResolvedValue(receipt) };
    const plan = prepareMongoQueryResultWrite(
      changes({ deletedRows: new Set([0, 1]) }),
      {
        ...target(),
        collection: "users",
        stillCurrent: () => true,
      },
      dispatch,
    );

    await expect(plan.save()).rejects.toThrow("MongoDB did not confirm deleting exactly one document");
    expect(dispatch.delete).toHaveBeenCalledExactlyOnceWith('{"$oid":"507f1f77bcf86cd799439011"}');
  });

  it("turns rows marked for deletion into deleteOne operations keyed by the document _id", () => {
    const operations = buildMongoQueryResultOperations(changes({ deletedRows: new Set([1]) }), target());

    expect(operations).toEqual([{ kind: "delete", rowIndex: 1, id: { $oid: "507f1f77bcf86cd799439012" } }]);
  });

  it("deletes every selected row and keeps updates ahead of deletions", () => {
    const operations = buildMongoQueryResultOperations(changes({ dirtyRows: dirty([[0, [[1, "ada2"]]]]), deletedRows: new Set([1]) }), target());

    expect(operations.map((operation) => [operation.kind, operation.rowIndex])).toEqual([
      ["update", 0],
      ["delete", 1],
    ]);
  });

  it("refuses a display-only ID before emitting either an update or a deletion", () => {
    for (const edit of [{ deletedRows: new Set([0]) }, { dirtyRows: dirty([[0, [[1, "new"]]]]) }]) {
      expect(() => buildMongoQueryResultOperations(changes(edit), target([]))).toThrow("original _id");
    }
  });

  it.each([
    { label: "an out-of-range row index", deletedRows: new Set([7]) },
    { label: "a blank id cell", deletedRows: new Set([0]), rows: [["   ", "ada", 1]] as MongoInputValue[][] },
    { label: "a null id cell", deletedRows: new Set([0]), rows: [[null, "ada", 1]] as MongoInputValue[][] },
  ])("skips a deletion with $label rather than targeting the wrong document", ({ deletedRows, rows }) => {
    expect(buildMongoQueryResultOperations(changes({ deletedRows, ...(rows ? { rows } : {}) }), target([]))).toEqual([]);
  });

  it("produces no operations when the result has no _id column", () => {
    const withoutId = changes({ columns: ["name", "score"], deletedRows: new Set([0]), dirtyRows: dirty([[1, [[0, "bob2"]]]]) });

    expect(buildMongoQueryResultOperations(withoutId, target())).toEqual([]);
  });

  it("previews a deletion as a shell deleteOne against the queried collection", () => {
    const [operation] = buildMongoQueryResultOperations(changes({ deletedRows: new Set([0]) }), target());

    expect(formatMongoQueryResultOperationPreview("users", operation!)).toBe('db.getCollection("users").deleteOne({_id: ObjectId("507f1f77bcf86cd799439011")})');
  });

  it("keeps previewing updates as shell updateOne calls", () => {
    const [operation] = buildMongoQueryResultOperations(changes({ dirtyRows: dirty([[1, [[1, "bob2"]]]]) }), target());

    expect(formatMongoQueryResultOperationPreview("users", operation!)).toBe('db.getCollection("users").updateOne({_id: ObjectId("507f1f77bcf86cd799439012")}, {"$set":{"name":"bob2"}})');
  });

  it("drops an update whose dirty cells produce no field changes", () => {
    const idOnly = changes({ dirtyRows: dirty([[0, [[0, "507f1f77bcf86cd799439099"]]]]) });

    expect(buildMongoQueryResultOperations(idOnly, target())).toEqual([]);
  });
});
