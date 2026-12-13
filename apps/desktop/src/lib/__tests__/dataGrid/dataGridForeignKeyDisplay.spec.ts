import { describe, expect, it } from "vitest";
import {
  collectForeignKeyDisplayTuples,
  createForeignKeyDisplayRequestCoordinator,
  findMatchingForeignKeyDisplayAssociation,
  foreignKeyDisplayAssociationMatches,
  foreignKeyDisplayConfigIsUsable,
  foreignKeyDisplayLookupRequestKey,
  foreignKeyDisplayMapFromResult,
  foreignKeyDisplayRequiresUniquenessCheck,
  foreignKeyDisplayTargetColumnsAreUnique,
  foreignKeyDisplayTargetValidation,
  foreignKeyDisplayTupleKey,
  formatForeignKeyDisplayValue,
  manualReferenceColumnValidation,
  manualReferenceKeyColumnIsUnique,
  manualReferenceKeyColumns,
  manualReferenceKeySupportsColumns,
  reconcileManualReferenceColumn,
  splitForeignKeyDisplayBatches,
} from "@/lib/dataGrid/dataGridForeignKeyDisplay";
import { buildColumnForeignKeyAssociationsMap } from "@/lib/dataGrid/dataGridForeignKeyNavigation";
import type { ColumnInfo, QueryResult } from "@/types/database";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

describe("dataGridForeignKeyDisplay", () => {
  it("matches single-column and composite foreign-key associations for dictionary display", () => {
    const singleAssoc = buildColumnForeignKeyAssociationsMap([{ name: "fk_user", column: "user_id", ref_schema: "public", ref_table: "users", ref_column: "id" }]).get("user_id")!;
    const singleConfig = {
      kind: "foreign-key-display" as const,
      referenceMode: "foreign-key" as const,
      refSchema: "public",
      refTable: "users",
      keyPairs: [{ sourceColumn: "user_id", refColumn: "id" }],
      displayColumn: "name",
    };

    expect(foreignKeyDisplayAssociationMatches(singleConfig, singleAssoc[0]!, "public")).toBe(true);
    expect(foreignKeyDisplayConfigIsUsable(singleConfig, singleAssoc, "public")).toBe(true);
    // Migrated legacy single-column config without a sourceColumn still matches single-column FKs by refColumn.
    const keylessLegacyConfig = { ...singleConfig, keyPairs: [{ sourceColumn: "", refColumn: "id" }] };
    expect(foreignKeyDisplayAssociationMatches(keylessLegacyConfig, singleAssoc[0]!, "public")).toBe(true);
    expect(foreignKeyDisplayConfigIsUsable(keylessLegacyConfig, singleAssoc, "public")).toBe(true);
    expect(foreignKeyDisplayConfigIsUsable({ ...keylessLegacyConfig, keyPairs: [{ sourceColumn: "", refColumn: "other_id" }] }, singleAssoc, "public")).toBe(false);
    expect(foreignKeyDisplayConfigIsUsable({ ...singleConfig, refTable: "accounts" }, singleAssoc, "public")).toBe(false);
    expect(foreignKeyDisplayConfigIsUsable({ ...singleConfig, refSchema: "archive" }, singleAssoc, "public")).toBe(false);

    const compositeAssocs = buildColumnForeignKeyAssociationsMap(
      [
        { name: "fk_phys_comp", column: "tenant_id", ref_schema: "public", ref_table: "users", ref_column: "tenant_id" },
        { name: "fk_phys_comp", column: "user_id", ref_schema: "public", ref_table: "users", ref_column: "id" },
      ],
      [
        { name: "dbx_vfk:r1:fwd", column: "tenant_id", ref_schema: "crm", ref_table: "profiles", ref_column: "tenant_id" },
        { name: "dbx_vfk:r1:fwd", column: "user_id", ref_schema: "crm", ref_table: "profiles", ref_column: "profile_id" },
      ],
      { databaseType: "postgres" },
    ).get("user_id")!;

    const compositeConfig = {
      kind: "foreign-key-display" as const,
      referenceMode: "foreign-key" as const,
      refSchema: "crm",
      refTable: "profiles",
      keyPairs: [
        { sourceColumn: "user_id", refColumn: "profile_id" },
        { sourceColumn: "tenant_id", refColumn: "tenant_id" },
      ],
      displayColumn: "display_name",
    };

    expect(foreignKeyDisplayAssociationMatches(compositeConfig, compositeAssocs[1]!, "public", { databaseType: "postgres" })).toBe(true);
    expect(foreignKeyDisplayAssociationMatches(compositeConfig, compositeAssocs[0]!, "public", { databaseType: "postgres" })).toBe(false);
    expect(foreignKeyDisplayConfigIsUsable(compositeConfig, compositeAssocs, "public", { databaseType: "postgres" })).toBe(true);
    expect(findMatchingForeignKeyDisplayAssociation(compositeConfig, compositeAssocs, "public", { databaseType: "postgres" })).toBe(compositeAssocs[1]);
    expect(foreignKeyDisplayConfigIsUsable(singleConfig, compositeAssocs, "public", { databaseType: "postgres" })).toBe(false);
  });

  it("allows explicit manual references without foreign-key metadata", () => {
    const manual = {
      kind: "foreign-key-display" as const,
      referenceMode: "manual" as const,
      refTable: "dictionary",
      keyPairs: [{ sourceColumn: "status", refColumn: "dict_key" }],
      displayColumn: "dict_value",
    };
    const automatic = { ...manual, referenceMode: "foreign-key" as const };
    const assocs = buildColumnForeignKeyAssociationsMap([{ name: "fk_dict", column: "status", ref_table: "dictionary", ref_column: "dict_key" }]).get("status")!;

    expect(foreignKeyDisplayConfigIsUsable(manual, [])).toBe(true);
    expect(foreignKeyDisplayConfigIsUsable(automatic, [])).toBe(false);
    expect(foreignKeyDisplayConfigIsUsable(automatic, assocs)).toBe(true);
  });

  it("requires uniqueness validation for virtual targets and rejects non-unique 1:N reverse virtual FKs", () => {
    const physicalAssoc = buildColumnForeignKeyAssociationsMap([{ name: "fk_customer", column: "customer_id", ref_schema: "public", ref_table: "customers", ref_column: "id" }]).get("customer_id")![0]!;
    const virtualAssoc = buildColumnForeignKeyAssociationsMap([], [{ name: "dbx_vfk:r1:rev", column: "id", ref_schema: "public", ref_table: "orders", ref_column: "customer_id" }]).get("id")![0]!;
    const autoConfig = {
      kind: "foreign-key-display" as const,
      referenceMode: "foreign-key" as const,
      refSchema: "public",
      refTable: "orders",
      keyPairs: [{ sourceColumn: "id", refColumn: "customer_id" }],
      displayColumn: "order_no",
    };

    expect(foreignKeyDisplayRequiresUniquenessCheck(autoConfig, physicalAssoc)).toBe(false);
    expect(foreignKeyDisplayRequiresUniquenessCheck(autoConfig, virtualAssoc)).toBe(true);
    expect(foreignKeyDisplayRequiresUniquenessCheck(autoConfig, undefined)).toBe(true);
    expect(foreignKeyDisplayRequiresUniquenessCheck({ ...autoConfig, referenceMode: "manual" }, physicalAssoc)).toBe(true);

    // Reverse bidirectional virtual FK: customers.id -> orders.customer_id (orders only has PK on id)
    const ordersColumns = [
      { name: "id", is_primary_key: true },
      { name: "customer_id", is_primary_key: false },
      { name: "order_no", is_primary_key: false },
    ].map((column) => ({ data_type: "bigint", is_nullable: false, column_default: null, extra: null, ...column })) as ColumnInfo[];
    const ordersRefKeys = [{ columns: ["id"] }];

    expect(foreignKeyDisplayTargetColumnsAreUnique(ordersColumns, ordersRefKeys, ["customer_id"])).toBe(false);
    expect(foreignKeyDisplayTargetValidation(ordersColumns, ordersRefKeys, ["customer_id"], "available")).toBe("invalid");
    expect(foreignKeyDisplayTargetValidation(ordersColumns, ordersRefKeys, ["customer_id"], "loading")).toBe("pending");
    expect(foreignKeyDisplayTargetValidation(ordersColumns, ordersRefKeys, ["customer_id"], "unavailable")).toBe("unavailable");

    // Forward virtual FK: orders.customer_id -> customers.id (customers has PK on id)
    const customersColumns = [
      { name: "tenant_id", is_primary_key: true },
      { name: "id", is_primary_key: true },
      { name: "name", is_primary_key: false },
    ].map((column) => ({ data_type: "varchar", is_nullable: false, column_default: null, extra: null, ...column })) as ColumnInfo[];
    expect(foreignKeyDisplayTargetColumnsAreUnique(customersColumns, [{ columns: ["id"] }], ["id"])).toBe(true);
    expect(foreignKeyDisplayTargetValidation(customersColumns, [{ columns: ["id"] }], ["id"], "available")).toBe("valid");

    // Composite virtual FK: (tenant_id, id) is unique with PK (tenant_id, id) or superkey of PK (id), but (tenant_id) alone is not
    expect(foreignKeyDisplayTargetColumnsAreUnique(customersColumns, [{ columns: ["tenant_id", "id"] }], ["tenant_id", "id"])).toBe(true);
    expect(foreignKeyDisplayTargetColumnsAreUnique(customersColumns, [{ columns: ["id"] }], ["tenant_id", "id"])).toBe(true);
    expect(foreignKeyDisplayTargetColumnsAreUnique(customersColumns, [{ columns: ["tenant_id", "id"] }], ["tenant_id"])).toBe(false);
  });

  it("uses backend-approved reference keys with exact metadata identity", () => {
    const columns = [
      { name: "tenant_id", is_primary_key: true },
      { name: "record_id", is_primary_key: true },
      { name: "code", is_primary_key: false },
      { name: "Code", is_primary_key: false },
    ].map((column) => ({ data_type: "varchar", is_nullable: false, column_default: null, extra: null, ...column })) as ColumnInfo[];

    const referenceKeys = [{ columns: ["code"] }];
    expect(manualReferenceKeyColumns(columns, referenceKeys).map((column) => column.name)).toEqual(["code"]);
    expect(manualReferenceKeyColumnIsUnique(columns, referenceKeys, "code")).toBe(true);
    expect(manualReferenceKeyColumnIsUnique(columns, referenceKeys, "Code")).toBe(false);
    expect(manualReferenceKeyColumnIsUnique(columns, [], "tenant_id")).toBe(false);
  });

  it("supports composite manual unique keys via extra mapped columns and/or exact equals filters", () => {
    const columns = ["org_id", "tenant_id", "dict_key", "dict_value", "label"].map((name) => ({ name, data_type: "varchar", is_nullable: false, column_default: null, is_primary_key: false, extra: null })) as ColumnInfo[];
    const twoColKey = [{ columns: ["dict_key", "dict_value"] }];
    const statusFilter = { column: "dict_key", mode: "equals" as const, value: "status" };

    // 2-column unique key satisfied via equals filter
    expect(manualReferenceKeyColumns(columns, twoColKey, statusFilter).map((column) => column.name)).toEqual(["dict_value"]);
    expect(manualReferenceKeyColumnIsUnique(columns, twoColKey, "dict_value", statusFilter)).toBe(true);
    expect(manualReferenceKeyColumnIsUnique(columns, twoColKey, "dict_key", statusFilter)).toBe(false);

    // 2-column unique key satisfied via extra mapped column
    expect(manualReferenceKeyColumns(columns, twoColKey, undefined, ["dict_key"]).map((column) => column.name)).toEqual(["dict_value"]);
    expect(manualReferenceKeyColumnIsUnique(columns, twoColKey, "dict_value", undefined, ["dict_key"])).toBe(true);
    expect(manualReferenceKeyColumnIsUnique(columns, twoColKey, "dict_value", undefined, ["dict_value"])).toBe(false);

    // 3-column unique key satisfied via 1 extra mapped column + 1 equals filter
    const threeColKey = [{ columns: ["org_id", "tenant_id", "dict_value"] }];
    expect(manualReferenceKeyColumnIsUnique(columns, threeColKey, "dict_value", { column: "org_id", mode: "equals", value: "acme" })).toBe(false);
    expect(manualReferenceKeyColumnIsUnique(columns, threeColKey, "dict_value", { column: "org_id", mode: "equals", value: "acme" }, ["tenant_id"])).toBe(true);

    // Exact case matching and non-empty equals filter rules
    const casedKey = [{ columns: ["DictKey", "dict_value"] }];
    expect(manualReferenceKeySupportsColumns(casedKey, ["dict_value"], { column: "DictKey", mode: "equals", value: "status" })).toBe(true);
    expect(manualReferenceKeySupportsColumns(casedKey, ["dict_value"], { column: "dictkey", mode: "equals", value: "status" })).toBe(false);
    expect(manualReferenceKeySupportsColumns(casedKey, ["dict_value"], { column: "DictKey", mode: "equals", value: "  " })).toBe(false);
    expect(manualReferenceKeySupportsColumns(casedKey, ["dict_value"], { column: "DictKey", mode: "like", value: "status" })).toBe(false);
    expect(manualReferenceKeySupportsColumns([{ columns: ["dict_key"] }], ["label"], { column: "dict_key", mode: "equals", value: "x" })).toBe(false);
  });

  it("preserves saved reference columns when metadata is invalid or unavailable", () => {
    const columns = [{ name: "id", data_type: "bigint", is_nullable: false, column_default: null, is_primary_key: true, extra: null }] as ColumnInfo[];

    expect(reconcileManualReferenceColumn("legacy_code", columns, "available")).toBe("legacy_code");
    expect(reconcileManualReferenceColumn("legacy_code", [], "unavailable")).toBe("legacy_code");
    expect(reconcileManualReferenceColumn("", columns, "available")).toBe("id");
    expect(reconcileManualReferenceColumn("", columns, "unavailable")).toBe("");
    expect(manualReferenceColumnValidation(columns, [], "legacy_code", "available")).toBe("invalid");
    expect(manualReferenceColumnValidation(columns, [], "legacy_code", "unavailable")).toBe("unavailable");
    expect(manualReferenceColumnValidation(columns, [{ columns: ["tenant_id", "legacy_code"] }], "legacy_code", "available", { column: "tenant_id", mode: "equals", value: "" })).toBe("invalid");
  });

  it("deduplicates single-column keys with type-safe identities and bounded batches", () => {
    const rows = [[100], [100], ["100"], [null], [101], [{ id: 1 }]] as QueryResult["rows"];
    const tuples = collectForeignKeyDisplayTuples(rows, [0]);
    expect(tuples).toEqual([[100], ["100"], [101]]);
    expect(splitForeignKeyDisplayBatches(tuples, undefined, 2)).toEqual([[{ prefixValues: [], lastValues: [100, "100"] }], [{ prefixValues: [], lastValues: [101] }]]);

    // SQL-equivalent numeric values collapse without collapsing text keys
    const numericRows = [[100], ["100.0"], ["1e2"], ["0100"], [101]] as QueryResult["rows"];
    expect(collectForeignKeyDisplayTuples(numericRows, [0], ["decimal(20, 4)"])).toEqual([[100], [101]]);
    expect(collectForeignKeyDisplayTuples(numericRows, [0], ["varchar"])).toEqual([[100], ["100.0"], ["1e2"], ["0100"], [101]]);

    // Caps large pages at 2000 unique tuples and four 500-value batches
    const largeRows = Array.from({ length: 2500 }, (_, index) => [index]) as QueryResult["rows"];
    const largeTuples = collectForeignKeyDisplayTuples(largeRows, [0]);
    const batches = splitForeignKeyDisplayBatches(largeTuples);
    expect(largeTuples).toHaveLength(2000);
    expect(batches).toHaveLength(4);
    expect(batches.every((batch) => batch.length === 1 && batch[0]!.lastValues.length === 500)).toBe(true);
  });

  it("builds labels from single-column query results and matches numeric driver strings cleanly", () => {
    const result = {
      columns: ["id", "name", "code"],
      rows: [
        [100, "张三", "U100"],
        [101, "李四", "U101"],
        [102, null, "U102"],
        [103, "  ", "U103"],
        [100, "重复", "U100-duplicate"],
      ],
    } as QueryResult;
    const labels = foreignKeyDisplayMapFromResult(result, ["id"], "name");
    const codeLabels = foreignKeyDisplayMapFromResult(result, ["id"], "code");
    const mismatchedCaseLabels = foreignKeyDisplayMapFromResult(result, ["ID"], "CODE");

    expect(formatForeignKeyDisplayValue(100, [100], labels)).toBe("100 (张三)");
    expect(formatForeignKeyDisplayValue(102, [102], labels)).toBe("102");
    expect(formatForeignKeyDisplayValue(103, [103], labels)).toBe("103");
    expect(formatForeignKeyDisplayValue(null, [null], labels)).toBe("NULL");
    expect(mismatchedCaseLabels.size).toBe(0);
    expect(formatForeignKeyDisplayValue("same", ["same"], new Map([["string\u0000same", "same"]]))).toBe("same");
    expect(formatForeignKeyDisplayValue(100, [100], codeLabels)).toBe("100 (U100)");
    expect(foreignKeyDisplayMapFromResult(result, ["missing"], "code")).toEqual(new Map());

    const numericResult = { columns: ["id", "name"], rows: [["100.00", "numeric label"]] } as QueryResult;
    const numericLabels = foreignKeyDisplayMapFromResult(numericResult, ["id"], "name", ["decimal(20, 2)"]);
    expect(formatForeignKeyDisplayValue(100, [100], numericLabels, ["decimal(20, 2)"])).toBe("100 (numeric label)");

    const textResult = {
      columns: ["id", "name"],
      rows: [
        ["01", "leading zero"],
        ["1", "plain"],
      ],
    } as QueryResult;
    const textLabels = foreignKeyDisplayMapFromResult(textResult, ["id"], "name", ["varchar"]);
    expect(formatForeignKeyDisplayValue("01", ["01"], textLabels, ["varchar"])).toBe("01 (leading zero)");
    expect(formatForeignKeyDisplayValue("1", ["1"], textLabels, ["varchar"])).toBe("1 (plain)");

    const largeNumericResult = {
      columns: ["id", "name"],
      rows: [
        ["9007199254740992", "even"],
        ["9007199254740993", "odd"],
      ],
    } as QueryResult;
    const largeNumericLabels = foreignKeyDisplayMapFromResult(largeNumericResult, ["id"], "name", ["decimal(20, 0)"]);
    expect(formatForeignKeyDisplayValue("9007199254740992", ["9007199254740992"], largeNumericLabels, ["decimal(20, 0)"])).toBe("9007199254740992 (even)");
    expect(formatForeignKeyDisplayValue("9007199254740993", ["9007199254740993"], largeNumericLabels, ["decimal(20, 0)"])).toBe("9007199254740993 (odd)");
  });

  it("collects, prefix-groups, maps, and formats composite foreign-key tuples across rows with identical single-column values", () => {
    const rows = [
      ["t1", 10, "row-1"],
      ["t2", 10, "row-2"],
      ["t1", "10.0", "row-1-dup-numeric"],
      ["t1", 20, "row-3"],
      [null, 10, "row-null"],
    ] as QueryResult["rows"];
    const keyDataTypes = ["varchar", "bigint"];

    const tuples = collectForeignKeyDisplayTuples(rows, [0, 1], keyDataTypes);
    expect(tuples).toEqual([
      ["t1", 10],
      ["t2", 10],
      ["t1", 20],
    ]);

    expect(splitForeignKeyDisplayBatches(tuples, keyDataTypes, 200, 50)).toEqual([
      [
        { prefixValues: ["t1"], lastValues: [10, 20] },
        { prefixValues: ["t2"], lastValues: [10] },
      ],
    ]);
    expect(splitForeignKeyDisplayBatches(tuples, keyDataTypes, 200, 1)).toHaveLength(2);

    const requestKeyA = foreignKeyDisplayLookupRequestKey({
      connectionId: "c1",
      database: "db",
      schema: "public",
      table: "users",
      refColumns: ["tenant_id", "id"],
      displayColumn: "name",
      keyDataTypes,
      tuples: [
        ["t1", 10],
        ["t2", 10],
      ],
    });
    const requestKeyB = foreignKeyDisplayLookupRequestKey({
      connectionId: "c1",
      database: "db",
      schema: "public",
      table: "users",
      refColumns: ["tenant_id", "id"],
      displayColumn: "name",
      keyDataTypes,
      tuples: [
        ["t2", 10],
        ["t1", "10.00"],
      ],
    });
    expect(requestKeyA).toBe(requestKeyB);

    const lookupResult = {
      columns: ["tenant_id", "id", "name"],
      rows: [
        ["t1", "10.00", "Alice"],
        ["t2", "10.00", "Bob"],
        ["t1", "20", "Charlie"],
      ],
    } as QueryResult;
    const labels = foreignKeyDisplayMapFromResult(lookupResult, ["tenant_id", "id"], "name", keyDataTypes);

    expect(foreignKeyDisplayTupleKey(["t1", 10], keyDataTypes)).not.toBe(foreignKeyDisplayTupleKey(["t2", 10], keyDataTypes));
    expect(formatForeignKeyDisplayValue(10, ["t1", 10], labels, keyDataTypes)).toBe("10 (Alice)");
    expect(formatForeignKeyDisplayValue(10, ["t2", 10], labels, keyDataTypes)).toBe("10 (Bob)");
    expect(formatForeignKeyDisplayValue(20, ["t1", 20], labels, keyDataTypes)).toBe("20 (Charlie)");
    expect(formatForeignKeyDisplayValue(10, [null, 10], labels, keyDataTypes)).toBe("10");
  });

  it("deduplicates in-flight requests and reuses the bounded cache across generations", async () => {
    const coordinator = createForeignKeyDisplayRequestCoordinator({ concurrency: 2 });
    const gate = deferred<number>();
    const generation = coordinator.beginGeneration();
    let calls = 0;
    const task = () => {
      calls += 1;
      return gate.promise;
    };
    const requestScope = { connectionId: "c1", database: "db", schema: "public", table: "users", refColumns: ["id"], displayColumn: "name" };
    const firstKey = foreignKeyDisplayLookupRequestKey({ ...requestScope, tuples: [[100], ["100"]] });
    const reorderedKey = foreignKeyDisplayLookupRequestKey({ ...requestScope, tuples: [["100"], [100]] });
    expect(reorderedKey).toBe(firstKey);
    expect(
      foreignKeyDisplayLookupRequestKey({
        ...requestScope,
        filter: { column: "dict_type", mode: "equals", value: "order_status" },
        tuples: [[100], ["100"]],
      }),
    ).not.toBe(firstKey);

    const first = coordinator.request(generation, firstKey, task);
    const duplicate = coordinator.request(generation, reorderedKey, task);
    expect(calls).toBe(1);
    gate.resolve(7);
    await expect(Promise.all([first, duplicate])).resolves.toEqual([7, 7]);

    const nextGeneration = coordinator.beginGeneration();
    await expect(coordinator.request(nextGeneration, firstKey, async () => 8)).resolves.toBe(7);
    expect(calls).toBe(1);
    coordinator.dispose();
  });

  it("enforces one concurrency limit and cancels stale queued work across generations", async () => {
    const coordinator = createForeignKeyDisplayRequestCoordinator({ concurrency: 2 });
    const oldGate = deferred<void>();
    const oldGeneration = coordinator.beginGeneration();
    let oldStarted = 0;
    let newStarted = 0;
    let active = 0;
    let maxActive = 0;
    const oldRequests = Array.from({ length: 8 }, (_, index) =>
      coordinator.request(oldGeneration, `old-${index}`, async () => {
        oldStarted += 1;
        active += 1;
        maxActive = Math.max(maxActive, active);
        await oldGate.promise;
        active -= 1;
        return `old-${index}`;
      }),
    );
    await Promise.resolve();
    expect(oldStarted).toBe(2);

    const newGeneration = coordinator.beginGeneration();
    const newRequests = Array.from({ length: 8 }, (_, index) =>
      coordinator.request(newGeneration, `new-${index}`, async () => {
        newStarted += 1;
        active += 1;
        maxActive = Math.max(maxActive, active);
        await Promise.resolve();
        active -= 1;
        return `new-${index}`;
      }),
    );
    oldGate.resolve();

    const [oldResults, newResults] = await Promise.all([Promise.all(oldRequests), Promise.all(newRequests)]);
    expect(oldStarted).toBe(2);
    expect(newStarted).toBe(8);
    expect(maxActive).toBe(2);
    expect(oldResults).toEqual(Array(8).fill(undefined));
    expect(newResults).toEqual(Array.from({ length: 8 }, (_, index) => `new-${index}`));
    coordinator.dispose();
  });
});
