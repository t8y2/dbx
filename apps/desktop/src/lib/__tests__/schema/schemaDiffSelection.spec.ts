import { describe, expect, it } from "vitest";
import { convertToSchemaDiffObjects, normalizeSchemaDiffDependencyGraph, schemaDiffObjectSelectionState, selectSchemaDiffInput, selectSchemaDiffInputForObject, setSchemaDiffObjectSelected, setSchemaDiffObjectSelectedWithDependencies, type SchemaDiffPreparation } from "../../schema/schemaDiff";

function createPreparation(): SchemaDiffPreparation {
  return {
    diffs: [
      {
        type: "modified",
        objectType: "table",
        name: "table_a",
        columns: [
          { type: "added", name: "a_col" },
          { type: "added", name: "a_other_col" },
        ],
      },
      {
        type: "modified",
        objectType: "table",
        name: "table_b",
        columns: [{ type: "added", name: "b_col" }],
      },
    ],
    syncSql: "-- table_a and table_b",
  };
}

function createDuplicateForeignKeyPreparation(): SchemaDiffPreparation {
  return {
    diffs: [
      {
        type: "modified",
        objectType: "table",
        name: "orders",
        foreignKeys: [
          {
            type: "removed",
            name: "fk_customer",
            target: { name: "fk_customer", column: "legacy_customer_id", ref_table: "customers", ref_column: "id" },
          },
          {
            type: "added",
            name: "fk_customer",
            source: { name: "fk_customer", column: "customer_id", ref_table: "customers", ref_column: "id" },
          },
        ],
      },
    ],
    syncSql: "-- orders",
  };
}

describe("schema diff SQL selection projections", () => {
  /**
   * #14726: comparing a sharded database against an unsharded one marks every
   * missing table as `delete`. Pre-selecting those meant one click in the review
   * tree dropped them, so drops now start unchecked while creates and modifies
   * stay selected.
   */
  it("leaves table and view drops unselected by default", () => {
    const preparation: SchemaDiffPreparation = {
      diffs: [
        { type: "removed", objectType: "table", name: "orders_2024", target: { name: "orders_2024" } },
        { type: "added", objectType: "table", name: "orders_2026", source: { name: "orders_2026" } },
        { type: "modified", objectType: "table", name: "orders", columns: [{ type: "added", name: "note" }] },
        { type: "removed", objectType: "view", name: "orders_view", target: { name: "orders_view" } },
      ],
      syncSql: "-- orders_2024 removed, orders_2026 added",
    } as SchemaDiffPreparation;

    const objects = convertToSchemaDiffObjects(preparation.diffs);
    const byName = new Map(objects.map((object) => [object.name, object]));

    expect(byName.get("orders_2024")?.operationType).toBe("delete");
    expect(byName.get("orders_2024")?.selected).toBe(false);
    expect(byName.get("orders_view")?.selected).toBe(false);
    expect(byName.get("orders_2026")?.selected).toBe(true);
    expect(byName.get("orders")?.selected).toBe(true);

    // The projection that produces the deploy SQL must therefore contain no drop
    // until the user selects one explicitly.
    const dropped = selectSchemaDiffInput(preparation, objects);
    expect(dropped.diffs.map((diff) => diff.name)).toEqual(["orders_2026", "orders"]);

    setSchemaDiffObjectSelected(objects, byName.get("orders_2024")!.id, true);
    expect(selectSchemaDiffInput(preparation, objects).diffs.map((diff) => diff.name)).toContain("orders_2024");
  });

  /**
   * A column that only the target has is a lone DROP COLUMN; a modified index is
   * a DROP + CREATE unit. Only the former may stay unchecked by default, so a
   * schema file missing a column cannot silently drop target data.
   */
  it("leaves lone drops on a modified table unselected but keeps replacement units", () => {
    const preparation: SchemaDiffPreparation = {
      diffs: [
        {
          type: "modified",
          objectType: "table",
          name: "orders",
          columns: [
            { type: "removed", name: "legacy_note" },
            { type: "added", name: "note" },
            { type: "modified", name: "status", changes: ["type: text → varchar(20)"] },
          ],
          indexes: [
            { type: "removed", name: "idx_legacy" },
            { type: "added", name: "idx_note" },
            { type: "modified", name: "idx_status", changes: ["columns: status → status(20)"] },
          ],
        },
      ],
      syncSql: "-- orders",
    } as SchemaDiffPreparation;

    const objects = convertToSchemaDiffObjects(preparation.diffs);
    const table = objects[0]!;
    const child = (kind: string, name: string) => table.children!.find((entry) => entry.objectKind === kind && entry.name === name)!;

    expect(child("column", "legacy_note").selected).toBe(false);
    expect(child("column", "note").selected).toBe(true);
    expect(child("column", "status").selected).toBe(true);
    expect(child("index", "idx_legacy").selected).toBe(false);
    expect(child("index", "idx_status").selected).toBe(true);
    expect(child("index", "idx_status").operationType).toBe("delete");

    const selected = selectSchemaDiffInput(preparation, objects);
    expect(selected.diffs[0]?.columns?.map((column) => `${column.type}:${column.name}`)).toEqual(["added:note", "modified:status"]);
    expect(selected.diffs[0]?.indexes?.map((index) => `${index.type}:${index.name}`)).toEqual(["added:idx_note", "modified:idx_status"]);
  });

  it("shows table charset changes and excludes them when table options are deselected", () => {
    const result = createPreparation();
    const charset = {
      source: { characterSet: "utf8mb4", collation: "utf8mb4_0900_ai_ci" },
      target: { characterSet: "latin1", collation: "latin1_swedish_ci" },
    };
    result.diffs[0].tableCharset = charset;
    const objects = convertToSchemaDiffObjects(result.diffs);
    const tableOptions = objects[0].children?.find((child) => child.objectKind === "tableOption");
    expect(tableOptions?.changes).toEqual(["character set: latin1 → utf8mb4", "collation: latin1_swedish_ci → utf8mb4_0900_ai_ci"]);
    expect(selectSchemaDiffInput(result, objects).diffs[0].tableCharset).toEqual(charset);
    setSchemaDiffObjectSelected(objects, tableOptions!.id, false);
    expect(selectSchemaDiffInput(result, objects).diffs[0].tableCharset).toBeUndefined();
    expect(selectSchemaDiffInput(result, objects).diffs[0].columns).toHaveLength(2);
  });

  it("keeps explicit same-name package specification and body identities separate through projection", () => {
    const functionDiffs = (["PACKAGE", "PACKAGE_BODY"] as const).map((programKind) => ({
      type: "modified" as const,
      name: 'Pkg.With.Dot,"中文😀',
      programKind,
      source: { name: 'Pkg.With.Dot,"中文😀', function_type: programKind, data_type: "", arguments: "", definition: `${programKind} original` },
    }));
    const result: SchemaDiffPreparation = { diffs: [], functionDiffs, syncSql: "" };
    const objects = convertToSchemaDiffObjects([], functionDiffs);
    expect(new Set(objects.map((object) => object.id)).size).toBe(2);
    expect(objects.map((object) => object.routineType)).toEqual(["PACKAGE", "PACKAGE_BODY"]);
    setSchemaDiffObjectSelected(objects, objects[0]!.id, false);
    expect(selectSchemaDiffInput(result, objects).functionDiffs).toEqual([functionDiffs[1]]);
    expect(selectSchemaDiffInputForObject(result, objects, objects[1]!.id).functionDiffs).toEqual([functionDiffs[1]]);
  });

  it("does not guess a package identity from an arbitrary source or target definition", () => {
    const source = { name: "P", function_type: "PACKAGE_BODY", data_type: "", arguments: "", definition: "retained body" };
    expect(() => convertToSchemaDiffObjects([], [{ type: "added", name: "P", source }])).toThrow("explicit program kind");
    expect(() => convertToSchemaDiffObjects([], [{ type: "removed", name: "P", target: source }])).toThrow("explicit program kind");
    expect(() => convertToSchemaDiffObjects([], [{ type: "conflict", name: "P", source: { ...source, function_type: "FUNCTION" }, target: source }])).toThrow("explicit program kind");
  });

  it("preserves legacy PostgreSQL overload IDs and selection", () => {
    const functionDiffs = ["integer", "text"].map((arguments_) => ({ type: "added" as const, name: "f", source: { name: "f", function_type: "FUNCTION", data_type: "", arguments: arguments_, definition: "original" } }));
    const objects = convertToSchemaDiffObjects([], functionDiffs);
    expect(objects.map((object) => object.id)).toEqual(["func-f-integer", "func-f-text"]);
    setSchemaDiffObjectSelected(objects, "func-f-text", false);
    expect(selectSchemaDiffInput({ diffs: [], functionDiffs, syncSql: "" }, objects).functionDiffs).toEqual([functionDiffs[0]]);
  });

  it("retains equal and unreadable Oracle originals without selecting executable steps", () => {
    const functionDiffs = (["equal", "unreadable", "conflict"] as const).map((type) => ({
      type,
      name: `${type}.Proc`,
      source: { name: `${type}.Proc`, function_type: "PROCEDURE", data_type: "", arguments: "", definition: "retained source" },
      target: { name: `${type}.Proc`, function_type: "PROCEDURE", data_type: "", arguments: "", definition: "retained target" },
      changes: type === "equal" ? [] : ["read or kind issue"],
    }));
    const result: SchemaDiffPreparation = { diffs: [], functionDiffs, syncSql: "" };
    const objects = convertToSchemaDiffObjects([], functionDiffs);
    expect(objects.map((object) => [object.operationType, object.selected, object.routineType])).toEqual([
      ["none", false, "PROCEDURE"],
      ["none", false, "PROCEDURE"],
      ["none", false, "PROCEDURE"],
    ]);
    expect(objects[1]!.sourceDdl).toBe("retained source");
    expect(objects[1]!.targetDdl).toBe("retained target");
    objects.forEach((object) => setSchemaDiffObjectSelected(objects, object.id, true));
    expect(selectSchemaDiffInput(result, objects).functionDiffs).toEqual([]);
  });

  it("keeps every composite foreign key column in the selection dependency closure", () => {
    const result = createPreparation();
    result.diffs[0]!.foreignKeys = [
      {
        type: "added",
        name: "fk_pair",
        source: {
          name: "fk_pair",
          column: "a_col, a_other_col",
          ref_table: "parent",
          ref_column: "id, code",
          column_pairs: [
            ["a_col", "id"],
            ["a_other_col", "code"],
          ],
        },
      },
    ];
    const objects = convertToSchemaDiffObjects(result.diffs);
    const foreignKey = objects[0]!.children!.find((child) => child.objectKind === "foreignKey")!;
    for (const column of ["a_col", "a_other_col"]) {
      setSchemaDiffObjectSelectedWithDependencies(objects, result, `col-table_a-${column}`, false);
      expect(foreignKey.selected).toBe(false);
      setSchemaDiffObjectSelectedWithDependencies(objects, result, foreignKey.id, true);
      expect(objects[0]!.children!.filter((child) => child.objectKind === "column").every((child) => child.selected)).toBe(true);
      expect(selectSchemaDiffInput(result, objects).diffs[0]!.foreignKeys![0]!.source!.column_pairs).toEqual([
        ["a_col", "id"],
        ["a_other_col", "code"],
      ]);
    }
  });

  it("selects a composite foreign key drop before removing either local column", () => {
    const result = createPreparation();
    result.diffs[0]!.columns!.forEach((column) => {
      column.type = "removed";
    });
    result.diffs[0]!.foreignKeys = [
      {
        type: "removed",
        name: "fk_pair",
        target: {
          name: "fk_pair",
          column: "a_col, a_other_col",
          ref_table: "parent",
          ref_column: "id, code",
          column_pairs: [
            ["a_col", "id"],
            ["a_other_col", "code"],
          ],
        },
      },
    ];
    const objects = convertToSchemaDiffObjects(result.diffs);
    const foreignKey = objects[0]!.children!.find((child) => child.objectKind === "foreignKey")!;
    for (const column of ["a_col", "a_other_col"]) {
      setSchemaDiffObjectSelected(objects, foreignKey.id, false);
      setSchemaDiffObjectSelectedWithDependencies(objects, result, `col-table_a-${column}`, true);
      expect(foreignKey.selected).toBe(true);
    }
  });

  it("keeps the focused table SQL separate from the full selected SQL", () => {
    const result = createPreparation();
    const objects = convertToSchemaDiffObjects(result.diffs);

    const selectedInput = selectSchemaDiffInput(result, objects);
    const focusedInput = selectSchemaDiffInputForObject(result, objects, "table-table_a");

    expect(selectedInput.diffs.map((diff) => diff.name)).toEqual(["table_a", "table_b"]);
    expect(focusedInput.diffs.map((diff) => diff.name)).toEqual(["table_a"]);
    expect(focusedInput.diffs[0]?.columns?.map((column) => column.name)).toEqual(["a_col", "a_other_col"]);
  });

  it("projects a child object without including sibling or parent changes", () => {
    const result = createPreparation();
    const objects = convertToSchemaDiffObjects(result.diffs);

    const focusedInput = selectSchemaDiffInputForObject(result, objects, "col-table_a-a_col");

    expect(focusedInput.diffs.map((diff) => diff.name)).toEqual(["table_a"]);
    expect(focusedInput.diffs[0]?.columns?.map((column) => column.name)).toEqual(["a_col"]);
  });

  it("updates the selected input after a checkbox change while leaving focused projection independent", () => {
    const result = createPreparation();
    const objects = convertToSchemaDiffObjects(result.diffs);

    setSchemaDiffObjectSelected(objects, "table-table_b", false);
    setSchemaDiffObjectSelected(objects, "col-table_a-a_col", false);

    const selectedInput = selectSchemaDiffInput(result, objects);
    const focusedInput = selectSchemaDiffInputForObject(result, objects, "table-table_a");

    expect(selectedInput.diffs.map((diff) => diff.name)).toEqual(["table_a"]);
    expect(selectedInput.diffs[0]?.columns?.map((column) => column.name)).toEqual(["a_other_col"]);
    expect(focusedInput.diffs[0]?.columns?.map((column) => column.name)).toEqual(["a_col", "a_other_col"]);
  });

  it("selects duplicate-name foreign keys independently and projects only the selected one", () => {
    const result = createDuplicateForeignKeyPreparation();
    const objects = convertToSchemaDiffObjects(result.diffs);
    const tableObject = objects[0]!;
    const [legacyForeignKey, currentForeignKey] = tableObject.children ?? [];
    const foreignKeyIds = tableObject.children?.map((child) => child.id) ?? [];

    expect(foreignKeyIds).toHaveLength(2);
    expect(new Set(foreignKeyIds).size).toBe(2);
    // The removed key is a lone drop, so only the added key starts selected.
    expect(schemaDiffObjectSelectionState(tableObject)).toEqual({ checked: false, indeterminate: true });

    expect(legacyForeignKey && setSchemaDiffObjectSelected(objects, legacyForeignKey.id, false)).toBe(true);
    expect(legacyForeignKey?.selected).toBe(false);
    expect(currentForeignKey?.selected).toBe(true);
    expect(tableObject.selected).toBe(false);
    expect(schemaDiffObjectSelectionState(tableObject)).toEqual({ checked: false, indeterminate: true });

    const selectedInput = selectSchemaDiffInput(result, objects);
    expect(selectedInput.diffs[0]?.foreignKeys?.map((foreignKey) => foreignKey.source?.column)).toEqual(["customer_id"]);

    expect(currentForeignKey && setSchemaDiffObjectSelected(objects, currentForeignKey.id, false)).toBe(true);
    expect(schemaDiffObjectSelectionState(tableObject)).toEqual({ checked: false, indeterminate: false });
    expect(selectSchemaDiffInput(result, objects).diffs).toEqual([]);

    const rebuiltObjects = convertToSchemaDiffObjects(result.diffs);
    expect(rebuiltObjects[0]?.children?.map((child) => child.id)).toEqual(foreignKeyIds);
  });

  it("returns an empty input for an object that is no longer present", () => {
    const result = createPreparation();
    const objects = convertToSchemaDiffObjects(result.diffs);

    expect(selectSchemaDiffInputForObject(result, objects, "missing-object")).toEqual({
      diffs: [],
      functionDiffs: [],
      sequenceDiffs: [],
      ruleDiffs: [],
      ownerDiffs: [],
    });
  });

  it("includes the complete predecessor closure in focused table SQL", () => {
    const result = createPreparation();
    result.diffs.push({
      type: "added",
      objectType: "table",
      name: "table_c",
    });
    result.dependencyGraph = {
      nodes: [
        { tableName: "table_a", dependsOn: ["table_b"], dependedBy: [] },
        { tableName: "table_b", dependsOn: ["table_c"], dependedBy: ["table_a"] },
        { tableName: "table_c", dependsOn: [], dependedBy: ["table_b"] },
      ],
    };
    const objects = convertToSchemaDiffObjects(result.diffs);

    const focusedInput = selectSchemaDiffInputForObject(result, objects, "table-table_a");

    expect(focusedInput.diffs.map((diff) => diff.name)).toEqual(["table_a", "table_b", "table_c"]);
  });

  it("normalizes the Rust dependency graph map and snake-case fields", () => {
    expect(
      normalizeSchemaDiffDependencyGraph({
        nodes: {
          table_a: { table_name: "table_a", depends_on: ["table_b"], depended_by: [] },
        },
      }),
    ).toEqual({
      nodes: [{ tableName: "table_a", dependsOn: ["table_b"], dependedBy: [] }],
    });
  });
});
