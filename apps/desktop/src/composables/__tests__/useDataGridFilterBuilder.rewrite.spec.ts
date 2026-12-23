import { describe, expect, it } from "vitest";
import { ref } from "vue";
import { rewriteDataGridImportedWhere, useDataGridFilterBuilder } from "@/composables/useDataGridFilterBuilder";
import { parseDataGridWhereCondition } from "@/lib/dataGrid/dataGridWhereConditionParser";
import { influxDbFilteredWhere } from "@/lib/influxdb/influxDbOpenWindow";

const COLUMNS = ["time", "host", "value"];
const RANGE = `"time" >= '2026-01-19T00:00:00Z' AND "time" < '2026-01-26T00:00:00Z'`;

function grid(initialWhere: string) {
  const box = ref(initialWhere);
  let id = 0;
  const builder = useDataGridFilterBuilder({
    columns: COLUMNS,
    createId: () => `rule-${++id}`,
    isComplete: () => true,
    buildCondition: async () => undefined,
    currentWhere: () => box.value,
    importFromWhere: (where, columns) => parseDataGridWhereCondition(where, columns, { createId: () => `rule-${++id}`, databaseType: "influxdb" }),
  });
  return { box, builder };
}

function ruleSummary(builder: ReturnType<typeof useDataGridFilterBuilder>) {
  return builder.rules.value.map((rule) => [rule.columnName, rule.mode, rule.rawValue]);
}

describe("rewriteDataGridImportedWhere", () => {
  it("leaves rules alone when they were not imported from the box", () => {
    const { box, builder } = grid(`"host" = 'a'`);
    builder.addRule({ columnName: "value", rawValue: "5" });
    const before = ruleSummary(builder);

    expect(rewriteDataGridImportedWhere(builder, box, influxDbFilteredWhere(box.value, RANGE))).toBe("independent");
    expect(box.value).toBe(`"host" = 'a' AND ${RANGE}`);
    expect(ruleSummary(builder)).toEqual(before);
    expect(builder.importedWhereInput.value).toBeUndefined();
  });

  it("re-imports rules that described the box, so they include the new range", () => {
    const { box, builder } = grid(`"host" = 'a'`);
    expect(builder.importTypedWhere(true)).toBe(true);
    expect(ruleSummary(builder).map(([column]) => column)).toEqual(["host"]);

    expect(rewriteDataGridImportedWhere(builder, box, influxDbFilteredWhere(box.value, RANGE))).toBe("reimported");
    expect(builder.importedWhereInput.value).toBe(box.value.trim());
    expect(ruleSummary(builder).map(([column]) => column)).toEqual(["host", "time", "time"]);
  });

  it("follows a step to the next range without keeping the old one", () => {
    const { box, builder } = grid(`"host" = 'a' AND ${RANGE}`);
    expect(builder.importTypedWhere(true)).toBe(true);
    const older = `"time" >= '2026-01-12T00:00:00Z' AND "time" < '2026-01-19T00:00:00Z'`;

    expect(rewriteDataGridImportedWhere(builder, box, influxDbFilteredWhere(`"host" = 'a'`, older))).toBe("reimported");
    const values = builder.rules.value.map((rule) => rule.rawValue).join(" ");
    expect(values).toContain("2026-01-12");
    expect(values).not.toContain("2026-01-26");
  });

  it("cuts the link when the new condition can't be parsed into rules", () => {
    const { box, builder } = grid(`"host" = 'a'`);
    expect(builder.importTypedWhere(true)).toBe(true);
    const unparsable = `"host" =~ /^a/ AND ${RANGE}`;
    expect(parseDataGridWhereCondition(unparsable, COLUMNS, { databaseType: "influxdb" })).toBeNull();

    expect(rewriteDataGridImportedWhere(builder, box, unparsable)).toBe("cleared");
    expect(box.value).toBe(unparsable);
    expect(builder.importedWhereInput.value).toBeUndefined();
  });

  it("treats rules imported from older box text as independent", () => {
    const { box, builder } = grid(`"host" = 'a'`);
    expect(builder.importTypedWhere(true)).toBe(true);
    box.value = `"host" = 'b'`;

    expect(rewriteDataGridImportedWhere(builder, box, influxDbFilteredWhere(box.value, RANGE))).toBe("independent");
    expect(builder.importedWhereInput.value).toBe(`"host" = 'a'`);
  });
});
