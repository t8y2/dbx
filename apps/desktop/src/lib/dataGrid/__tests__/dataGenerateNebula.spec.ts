import { describe, expect, it, vi } from "vitest";
import { removeDataGenerateSession, startDataGenerateSession, type DataGenerateSessionConfig } from "@/composables/useDataGenerateSession";
import { executeMultiWithProgress, executeQuery } from "@/lib/backend/api";
import { createTableGenerateState, defaultGeneratorParams, formatGeneratedRowValues, formatGeneratedValue, generateInsertBatches, generateTableData, generateTableRowsChunk, UniqueValueGenerationError, type TableGenerateConfig } from "../dataGenerate";
import { nebulaVidSequence } from "../nebulaGenerate";

vi.mock("@/lib/backend/api", () => ({ executeQuery: vi.fn(), executeMultiWithProgress: vi.fn() }));
vi.mock("@/composables/useDialogSources", () => ({ openDataGenerateSession: vi.fn() }));
vi.mock("@/composables/useExportTracker", () => ({
  useExportTracker: () => ({ addDataGenerationTask: vi.fn(), registerTaskCancelHandler: vi.fn(), updateDataGenerationTask: vi.fn() }),
}));

function config(vidType: string, tableType = "TABLE"): TableGenerateConfig {
  const nebula = nebulaVidSequence({ columns: ["Name", "Vid Type"], rows: [["demo", vidType]] });
  return {
    database: "demo",
    schema: "demo",
    tableName: "order",
    tableType,
    rowCount: 3,
    nebula: { ...nebula, start: 35 },
    columns: [{ columnName: "ID", dataType: "string", generatorKey: "sequence", rowCount: 3 }],
  };
}

function sessionConfig(cfg: TableGenerateConfig, databaseType: "nebula" | "postgres"): DataGenerateSessionConfig {
  const preview = generateTableData(cfg, databaseType);
  return {
    connectionId: "test",
    database: cfg.database,
    databaseType,
    label: cfg.tableName,
    targets: [{ ...cfg, ...preview, targetRowCount: cfg.rowCount, isSample: false, resolvedColumns: cfg.columns }],
    options: { extendedInsert: true, truncate: false, useTransaction: false, continueOnError: false, batchRows: 3, timeoutSecs: 30 },
  };
}

describe("NebulaGraph generated inserts (#17355)", () => {
  it("keeps a regular ID property separate from a bounded string VID", () => {
    const result = generateTableData(config("FIXED_STRING(1)"), "nebula");
    expect(result.columns).toEqual(["VID", "ID"]);
    expect(result.sql).toBe('INSERT VERTEX IF NOT EXISTS `order` (`ID`) VALUES\n"z":("1"),\n"0":("2"),\n"1":("3");');
  });

  it("uses the same integer endpoints for preview and streamed single-row edge inserts", () => {
    const cfg = config("int64", "VIEW");
    const sample = generateTableData(cfg, "nebula", 2);
    expect(sample.rows).toEqual([
      [35, 36, 1],
      [36, 37, 2],
    ]);
    const state = createTableGenerateState(cfg, "nebula");
    const rows = [...generateTableRowsChunk(cfg, state, 2), ...generateTableRowsChunk(cfg, state, 2)];
    const values = rows.map((row) => formatGeneratedRowValues(cfg, "nebula", state, row));
    const batch = generateInsertBatches("nebula", state, values, true);
    expect(batch.statements).toEqual(["35->36", "36->37", "37->35"].map((key, i) => `INSERT EDGE IF NOT EXISTS \`order\` (\`ID\`) VALUES ${key}:("${i + 1}");`));
    expect(batch.rowsPerStatement).toEqual([1, 1, 1]);
  });

  it("sends each single-row nGQL statement directly and accounts for failed writes", async () => {
    const cfg = config("INT64");
    const preview = generateTableData(cfg, "nebula", 1);
    const query = vi.mocked(executeQuery).mockReset();
    query.mockResolvedValue({ columns: [], rows: [], affected_rows: 0, execution_time_ms: 0 }).mockRejectedValueOnce(new Error("write failed"));
    const session = startDataGenerateSession(
      {
        connectionId: "test",
        database: cfg.database,
        databaseType: "nebula",
        label: cfg.tableName,
        targets: [{ ...cfg, ...preview, targetRowCount: cfg.rowCount, isSample: true, resolvedColumns: cfg.columns }],
        options: { extendedInsert: false, truncate: true, useTransaction: true, continueOnError: true, batchRows: 2, timeoutSecs: 30 },
      },
      { invalidateMetadataCache: vi.fn() },
    );
    await vi.waitFor(() => expect(session.status).toBe("completed"));
    expect(session.results[0]).toMatchObject({ processedRows: 2, insertedRows: null, err: 1, error: "write failed" });
    removeDataGenerateSession(session.id);
    expect(query.mock.calls.map((call) => call[2])).toEqual([35, 36, 37].map((id, i) => `INSERT VERTEX IF NOT EXISTS \`order\` (\`ID\`) VALUES ${id}:("${i + 1}");`));
  });

  it.each(["TABLE", "VIEW"])("reports processed rows without claiming new records when replaying the same %s keys", async (type) => {
    const run = sessionConfig(config("INT64", type), "nebula");
    const preview = run.targets[0];
    const keys = new Set<string>();
    const query = vi
      .mocked(executeQuery)
      .mockReset()
      .mockImplementation(async (_id, _db, sql) => {
        for (const match of sql.matchAll(/(\d+(?:->\d+)?):\(/g)) keys.add(match[1]);
        return { columns: [], rows: [], affected_rows: 0, execution_time_ms: 0 };
      });
    for (const added of [3, 0]) {
      const previous = keys.size;
      const session = startDataGenerateSession(run, { invalidateMetadataCache: vi.fn() });
      await vi.waitFor(() => expect(session.status).toBe("completed"));
      expect(keys.size - previous).toBe(added);
      expect(session.results[0]).toMatchObject({ total: 3, processedRows: 3, insertedRows: null, err: 0 });
      removeDataGenerateSession(session.id);
    }
    expect(query.mock.calls.map((call) => call[2])).toEqual([preview.sql, preview.sql]);
    expect(preview.sql).toContain(type === "TABLE" ? "INSERT VERTEX IF NOT EXISTS" : "INSERT EDGE IF NOT EXISTS");
  });

  it("still reports successful SQL inserts with a known count", async () => {
    const cfg = { ...config("INT64"), nebula: undefined };
    vi.mocked(executeMultiWithProgress).mockResolvedValueOnce([{ columns: [], rows: [], affected_rows: 3, execution_time_ms: 0 }]);
    const session = startDataGenerateSession(sessionConfig(cfg, "postgres"), { invalidateMetadataCache: vi.fn() });
    await vi.waitFor(() => expect(session.status).toBe("completed"));
    expect(session.results[0]).toMatchObject({ total: 3, processedRows: 3, insertedRows: 3, err: 0 });
    removeDataGenerateSession(session.id);
  });

  it("distinguishes graph keys from identically named properties in the preview", () => {
    const cfg = config("INT64");
    cfg.columns[0].columnName = "VID";
    const result = generateTableData(cfg, "nebula");
    expect(result.columns).toEqual(["id(vertex)", "VID"]);
    expect(result.sql).toContain("`order` (`VID`) VALUES");
  });

  it("handles tags and edges without properties", () => {
    expect(generateTableData({ ...config("INT64"), columns: [] }, "nebula").sql).toContain("() VALUES\n35:()");
    expect(generateTableData({ ...config("FIXED_STRING(8)", "VIEW"), columns: [] }, "nebula").sql).toContain('() VALUES\n"z"->"10":()');
  });

  it("rejects ambiguous metadata and exhausted VID space before sampling", () => {
    expect(() => nebulaVidSequence({ columns: ["Name"], rows: [["INT64"]] })).toThrow(/VID/);
    expect(() => config("FIXED_STRING(0)")).toThrow(/VID/);
    expect(() => generateTableData({ ...config("FIXED_STRING(1)"), rowCount: 37 }, "nebula", 1)).toThrow(/VID/);
    expect(() => generateTableData(config("INT64", "unknown"), "nebula")).toThrow();
    expect(() => generateTableData({ ...config("INT64"), nebula: undefined }, "nebula")).toThrow();
  });

  it("formats nGQL typed values and escapes string content", () => {
    expect(formatGeneratedValue('A "B"\\C\nD', "nebula", "string")).toBe('"A \\"B\\"\\\\C\\nD"');
    expect(formatGeneratedValue("1", "nebula", "bool")).toBe("true");
    expect(formatGeneratedValue("0", "nebula", "bool")).toBe("false");
    expect(formatGeneratedValue(null, "nebula", "int16")).toBe("NULL");
    expect(formatGeneratedValue("9223372036854775807", "nebula", "int64")).toBe("9223372036854775807");
    expect(formatGeneratedValue("1.25", "nebula", "double")).toBe("1.25");
    expect(formatGeneratedValue(-0.5, "nebula", "float")).toBe("-0.5");
    expect(formatGeneratedValue("2026-01-02 12:34:56", "nebula", "date")).toBe('date("2026-01-02")');
    expect(formatGeneratedValue("12:34:56", "nebula", "time")).toBe('time("12:34:56")');
    for (const type of ["datetime", "timestamp"]) {
      expect(formatGeneratedValue("2026-01-02 12:34:56", "nebula", type)).toBe(`${type}("2026-01-02T12:34:56")`);
    }
  });

  it("honors the storage widths of int8 and fixed_string properties", () => {
    expect(defaultGeneratorParams("weight", { dataType: "int8" }, "number", "nebula").max).toBe(127);
    const cfg = config("INT64");
    cfg.columns = [{ columnName: "code", dataType: "fixed_string(4)", rowCount: 3, generatorKey: "enum", generatorParams: { values: "中文" } }];
    expect(generateTableData(cfg, "nebula").rows[0][1]).toBe("中");
  });

  it.each(["DURATION", "geography", "GEOGRAPHY(POINT)"])("rejects unsupported %s properties before preview or streaming", (dataType) => {
    const cfg = config("INT64");
    cfg.columns[0].dataType = dataType;
    expect(() => formatGeneratedValue("text", "nebula", dataType)).toThrow(dataType);
    cfg.columns[0].generatorParams = { includeNull: true, nullPercent: 100 };
    expect(() => generateTableData(cfg, "nebula", 1)).toThrow(dataType);
    expect(() => createTableGenerateState(cfg, "nebula")).toThrow(dataType);
  });

  it.each([
    { generatorKey: "sequence", generatorParams: { startValue: 12345, increment: 100 } },
    { generatorKey: "number", generatorParams: { min: 12345, max: 12345 } },
  ])("fits $generatorKey values to fixed_string bytes in the preview and streamed inserts", ({ generatorKey, generatorParams }) => {
    const cfg = config("INT64");
    cfg.columns[0] = { ...cfg.columns[0], dataType: "FIXED_STRING(3)", generatorKey, generatorParams };
    const preview = generateTableData(cfg, "nebula", 1);
    expect(preview.rows).toEqual([[35, "123"]]);
    expect(preview.sql).toContain('35:("123")');
    const state = createTableGenerateState(cfg, "nebula");
    const [row] = generateTableRowsChunk(cfg, state, 1);
    expect(formatGeneratedRowValues(cfg, "nebula", state, row)).toBe('35:("123")');
  });

  it("applies the same byte limit to fixed_string defaults and preserves nulls", () => {
    const cfg = config("INT64");
    cfg.columns[0] = { ...cfg.columns[0], dataType: "fixed_string(3)", columnDefault: "12345", generatorParams: { includeDefault: true } };
    expect(generateTableData(cfg, "nebula", 1).rows).toEqual([[35, "123"]]);
    cfg.columns[0].generatorParams = { includeNull: true, nullPercent: 100 };
    expect(generateTableData(cfg, "nebula", 1).rows).toEqual([[35, null]]);
  });

  it("checks uniqueness after converting fixed_string values to their stored width", () => {
    const cfg = config("INT64");
    cfg.columns[0] = { ...cfg.columns[0], dataType: "fixed_string(2)", generatorParams: { startValue: 123, unique: true } };
    expect(() => generateTableData(cfg, "nebula", 2)).toThrow(UniqueValueGenerationError);
  });
});
