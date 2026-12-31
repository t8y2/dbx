import { describe, expect, it } from "vitest";
import { joinedRowChanges, joinedSaveOptions, type JoinedWriteSource } from "../../dataGrid/joinedRowChanges";

const sources: JoinedWriteSource[] = [
  { tableKey: "users", primaryKeys: ["id"], sourceColumns: ["id", "name", undefined, undefined] },
  { tableKey: "papers", primaryKeys: ["id"], sourceColumns: [undefined, undefined, "id", "title"] },
];

describe("joined row updates", () => {
  it("routes edits on both tables to their own primary key row", () => {
    const updates = joinedRowChanges(
      sources,
      [[1, "user", 20, "paper"]],
      new Map([
        [
          0,
          new Map([
            [1, "renamed"],
            [3, "retitled"],
          ]),
        ],
      ]),
    );
    expect(updates).toEqual([
      { sourceIndex: 0, rowIndex: 0, changes: new Map([[1, "renamed"]]) },
      { sourceIndex: 1, rowIndex: 0, changes: new Map([[3, "retitled"]]) },
    ]);
  });

  it("coalesces the same user repeated by a one-to-many join", () => {
    const rows = [
      [1, "user", 20, "one"],
      [1, "user", 21, "two"],
    ];
    const updates = joinedRowChanges(
      sources,
      rows,
      new Map([
        [0, new Map([[1, "same"]])],
        [1, new Map([[1, "same"]])],
      ]),
    );
    expect(updates).toHaveLength(1);
    expect(() =>
      joinedRowChanges(
        sources,
        rows,
        new Map([
          [0, new Map([[1, "first"]])],
          [1, new Map([[1, "second"]])],
        ]),
      ),
    ).toThrow("Conflicting edits");
  });

  it("rejects an outer join row without an existing target record", () => {
    expect(() => joinedRowChanges(sources, [[1, "user", null, null]], new Map([[0, new Map([[3, "new"]])]]))).toThrow("unmatched outer-join");
  });

  it("never treats an unbound expression or incomplete key as writable", () => {
    expect(() => joinedRowChanges(sources, [[1, "user", 20, "paper", 5]], new Map([[0, new Map([[4, "value"]])]]))).toThrow("unique source");
    expect(() => joinedRowChanges([{ ...sources[0]!, primaryKeys: ["missing"] }], [[1, "user"]], new Map([[0, new Map([[1, "new"]])]]))).toThrow("complete primary key");
  });

  it("distinguishes composite keys and physical tables", () => {
    const composite = [{ tableKey: "users", primaryKeys: ["tenant", "id"], sourceColumns: ["tenant", "id", "name"] }];
    expect(
      joinedRowChanges(
        composite,
        [
          [1, 2, "a"],
          [2, 2, "b"],
        ],
        new Map([
          [0, new Map([[2, "x"]])],
          [1, new Map([[2, "y"]])],
        ]),
      ),
    ).toHaveLength(2);
  });
});

describe("joined save options", () => {
  it("passes the PostgreSQL identifier quote preference to each edited table", () => {
    const targets = sources.map(({ tableKey, primaryKeys, sourceColumns }) => ({ tableMeta: { tableName: tableKey, primaryKeys }, sourceColumns }));
    const groups = joinedSaveOptions(targets, {
      databaseType: "postgres",
      quoteIdentifiers: false,
      columns: ["id", "name", "id", "title"],
      rows: [[1, "user", 20, "paper"]],
      dirtyRows: new Map([
        [
          0,
          new Map([
            [1, "renamed"],
            [3, "retitled"],
          ]),
        ],
      ]),
      newRows: [],
      deletedRows: new Set(),
    });
    expect(groups.map((group) => group.quoteIdentifiers)).toEqual([false, false]);
  });

  it("keeps the Kingbase compatibility mode when routing flag edits to their source table", () => {
    const options = joinedSaveOptions([{ tableMeta: { tableName: "flags", primaryKeys: ["id"] }, sourceColumns: ["id", "flag"] }], {
      databaseType: "kingbase",
      compatibilityMode: "sqlserver",
      columns: ["id", "flag"],
      rows: [[7, false]],
      dirtyRows: new Map([[0, new Map([[1, true]])]]),
      newRows: [],
      deletedRows: new Set(),
    });
    expect(options[0]?.compatibilityMode).toBe("sqlserver");
  });

  it("keeps the connected server version so saved rows are addressed like the rows that were read", () => {
    const options = joinedSaveOptions([{ tableMeta: { tableName: "events", primaryKeys: ["id"] }, sourceColumns: ["id", "name"] }], {
      databaseType: "neo4j",
      serverVersion: "Neo4j/4.4.44",
      identifierQuote: "`",
      includeDatabaseName: false,
      columns: ["id", "name"],
      rows: [[1, "user"]],
      dirtyRows: new Map([[0, new Map([[1, "renamed"]])]]),
      newRows: [],
      deletedRows: new Set(),
    });
    expect(options).toHaveLength(1);
    expect(options[0]!.serverVersion).toBe("Neo4j/4.4.44");
    expect(options[0]!.databaseType).toBe("neo4j");
  });
});
