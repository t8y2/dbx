import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useExportTracker } from "@/composables/useExportTracker";
import { hasActiveDictionaryExport, startDataDictionaryExport, type DictionaryExportRequest } from "@/lib/docs/dataDictionaryExportTask";
import * as api from "@/lib/backend/api";
import { renderDataDictionaryPdf } from "@/lib/docs/renderDataDictionaryPdf";
import { saveDataDictionaryFile } from "@/lib/docs/saveDataDictionaryFile";

const compile = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: compile }));

vi.mock("@/lib/backend/api", () => ({
  collectDocsSnapshotForExport: vi.fn(),
  loadDocsAnnotations: vi.fn(),
  applyDocsAnnotations: vi.fn(),
  listObjects: vi.fn(),
  listTriggers: vi.fn(),
}));
vi.mock("@/lib/docs/renderDataDictionaryPdf", () => ({ renderDataDictionaryPdf: vi.fn() }));
vi.mock("@/lib/docs/saveDataDictionaryFile", () => ({ saveDataDictionaryFile: vi.fn() }));

const tracker = useExportTracker();
const snapshot = (database: string, names: string[], warnings: unknown[] = []) => ({
  project: { database },
  tables: names.map((name) => ({ name, schema: null, kind: "TABLE", columns: [], indexes: [], foreignKeys: [] })),
  warnings,
});

function request(databases = ["shop"], names = ["a"]): DictionaryExportRequest {
  return {
    connectionId: "connection",
    databases,
    schemas: [],
    objects: databases.flatMap((database) => names.map((name) => ({ database, schema: "", name, kind: "TABLE" as const }))),
    layout: {} as DictionaryExportRequest["layout"],
    labels: {} as DictionaryExportRequest["labels"],
    outputPath: "/tmp/dictionary.pdf",
    overwrite: true,
    continueOnError: true,
    warningText: (warning) => (warning.kind === "tableSkipped" ? (warning.reason ?? "skipped") : "warning"),
    skippedDatabase: (database, reason) => `${database}: ${reason}`,
    missingObject: (object) => `${object.database}.${object.name}: unavailable`,
    onSuccess: vi.fn(),
    onFailure: vi.fn(),
  };
}

beforeEach(() => {
  vi.mocked(api.collectDocsSnapshotForExport).mockReset();
  vi.mocked(api.loadDocsAnnotations).mockResolvedValue(null);
  vi.mocked(api.applyDocsAnnotations).mockImplementation(async (_id, raw) => raw);
  vi.mocked(api.listObjects).mockReset().mockResolvedValue([]);
  vi.mocked(api.listTriggers).mockReset().mockResolvedValue([]);
  vi.mocked(renderDataDictionaryPdf).mockReset();
  vi.mocked(renderDataDictionaryPdf).mockResolvedValue(new Uint8Array([1, 2]));
  vi.mocked(saveDataDictionaryFile).mockReset();
  vi.mocked(saveDataDictionaryFile).mockResolvedValue("/tmp/dictionary.pdf");
});

afterEach(async () => {
  await vi.waitFor(() => expect(hasActiveDictionaryExport("connection")).toBe(false));
  for (const task of tracker.tasks.value) tracker.removeTask(task.exportId);
});

describe("background dictionary export", () => {
  it("survives its caller, tracks completed objects over multiple databases and finishes only after the file is written", async () => {
    let resolveSave!: (path: string) => void;
    vi.mocked(saveDataDictionaryFile).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSave = resolve;
        }),
    );
    vi.mocked(api.collectDocsSnapshotForExport).mockImplementation(async (_id, database, _schemas, _names, progress) => {
      progress({ completed: 0, total: 2, current: "" });
      progress({ completed: 1, total: 2, current: "a" });
      progress({ completed: 2, total: 2, current: "b" });
      return snapshot(database, ["a", "b"]) as never;
    });
    const input = request(["shop", "archive"], ["a", "b"]);
    expect(startDataDictionaryExport(input)).toBe(true);
    expect(startDataDictionaryExport(input)).toBe(false);
    await vi.waitFor(() => expect(saveDataDictionaryFile).toHaveBeenCalledOnce());
    const task = tracker.tasks.value[0]!;
    expect(task.dictionaryCompleted).toBe(4);
    expect(task.dictionaryTotal).toBe(4);
    expect(task.status).toBe("Writing");
    expect(task.filePath).toBe("");
    expect(input.onSuccess).not.toHaveBeenCalled();
    resolveSave("/tmp/dictionary.pdf");
    await vi.waitFor(() => expect(task.status).toBe("Done"));
    expect(task.filePath).toBe("/tmp/dictionary.pdf");
    expect(input.onSuccess).toHaveBeenCalledWith("/tmp/dictionary.pdf", 0);
    expect(hasActiveDictionaryExport("connection")).toBe(false);
  });

  it("reports save failures, frees the connection slot and permits a retry", async () => {
    vi.mocked(api.collectDocsSnapshotForExport).mockResolvedValue(snapshot("shop", ["a"]) as never);
    vi.mocked(saveDataDictionaryFile).mockRejectedValueOnce(new Error("disk full"));
    const input = request();
    startDataDictionaryExport(input);
    await vi.waitFor(() => expect(tracker.tasks.value[0]?.status).toBe("Error"));
    expect(tracker.tasks.value[0]?.errorMessage).toBe("disk full");
    expect(input.onSuccess).not.toHaveBeenCalled();
    expect(input.onFailure).toHaveBeenCalledOnce();
    expect(startDataDictionaryExport(request())).toBe(true);
    await vi.waitFor(() => expect(tracker.tasks.value[1]?.status).toBe("Done"));
  });

  it("preserves skipped-object warnings only when continue-on-error is enabled", async () => {
    vi.mocked(api.collectDocsSnapshotForExport).mockResolvedValue(snapshot("shop", ["a"], [{ kind: "tableSkipped", table: ".b", reason: "denied" }]) as never);
    const input = request(["shop"], ["a", "b"]);
    startDataDictionaryExport(input);
    await vi.waitFor(() => expect(tracker.tasks.value[0]?.status).toBe("Done"));
    expect(tracker.tasks.value[0]?.dictionaryWarnings).toBe(1);
    expect(renderDataDictionaryPdf).toHaveBeenCalledWith(expect.any(Array), expect.anything(), expect.anything(), ["denied"]);
    const strict = request(["shop"], ["a", "b"]);
    strict.continueOnError = false;
    startDataDictionaryExport(strict);
    await vi.waitFor(() => expect(tracker.tasks.value[1]?.status).toBe("Error"));
    expect(saveDataDictionaryFile).toHaveBeenCalledTimes(1);
  });

  it("renders PostgreSQL column types with udt spellings without changing the collected snapshot", async () => {
    const raw = {
      project: { database: "shop" },
      tables: [{ name: "a", schema: null, kind: "TABLE", columns: [{ name: "id", data_type: "bigint" }] }],
      warnings: [],
    };
    vi.mocked(api.collectDocsSnapshotForExport).mockResolvedValue(raw as never);
    const input = request();
    input.connection = { db_type: "postgres" };
    startDataDictionaryExport(input);
    await vi.waitFor(() => expect(renderDataDictionaryPdf).toHaveBeenCalledOnce());

    const [tables] = vi.mocked(renderDataDictionaryPdf).mock.calls[0]!;
    expect(tables[0]!.columns[0]!.data_type).toBe("int8");
    expect((raw.tables[0]!.columns[0] as { data_type: string }).data_type).toBe("bigint");
  });

  it("does not silently export a partial PDF when a selected object disappears", async () => {
    vi.mocked(api.collectDocsSnapshotForExport).mockResolvedValue(snapshot("shop", ["a"]) as never);
    const input = request(["shop"], ["a", "b"]);
    startDataDictionaryExport(input);
    await vi.waitFor(() => expect(tracker.tasks.value[0]?.status).toBe("Done"));
    expect(renderDataDictionaryPdf).toHaveBeenCalledWith(expect.any(Array), expect.anything(), expect.anything(), ["shop.b: unavailable"]);
    expect(tracker.tasks.value[0]?.dictionaryWarnings).toBe(1);

    const strict = request(["shop"], ["a", "b"]);
    strict.continueOnError = false;
    startDataDictionaryExport(strict);
    await vi.waitFor(() => expect(tracker.tasks.value[1]?.status).toBe("Error"));
    expect(tracker.tasks.value[1]?.errorMessage).toContain("shop.b: unavailable");
    expect(saveDataDictionaryFile).toHaveBeenCalledTimes(1);
  });

  it("ignores stale and out-of-order progress callbacks", async () => {
    let firstProgress!: Parameters<typeof api.collectDocsSnapshotForExport>[4];
    vi.mocked(api.collectDocsSnapshotForExport).mockImplementation(async (_id, database, _schemas, _names, progress) => {
      if (database === "shop") {
        firstProgress = progress;
        progress({ completed: 2, total: 2, current: "b" });
        progress({ completed: 1, total: 2, current: "a" });
      } else {
        firstProgress({ completed: 0, total: 2, current: "old" });
        progress({ completed: 1, total: 2, current: "new" });
      }
      return snapshot(database, ["a", "b"]) as never;
    });
    let resolveRender!: (bytes: Uint8Array) => void;
    vi.mocked(renderDataDictionaryPdf).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRender = resolve;
        }),
    );
    startDataDictionaryExport(request(["shop", "archive"], ["a", "b"]));
    await vi.waitFor(() => expect(renderDataDictionaryPdf).toHaveBeenCalled());
    expect(tracker.tasks.value[0]?.dictionaryCompleted).toBe(4);
    expect(tracker.tasks.value[0]?.dictionaryCurrent).toBe("");
    resolveRender(new Uint8Array([1]));
    await vi.waitFor(() => expect(tracker.tasks.value[0]?.status).toBe("Done"));
  });
});

describe("dictionary file formats", () => {
  function formatRequest(format: "html" | "pdf" | "md" | "xlsx"): DictionaryExportRequest {
    const input = request();
    return {
      ...input,
      format,
      outputPath: `/tmp/dictionary.${format}`,
      connection: { db_type: "mysql" },
      layout: { ...input.layout, title: "Store dictionary", includeIndexesAndForeignKeys: false },
      labels: {
        ...input.labels,
        contentsHeading: "Contents",
        kindTable: "Table",
        kindView: "View",
        kindMaterializedView: "Materialized View",
        column: "Column",
        object: "Object",
        type: "Type",
        comment: "Comment",
        warnings: "Warnings",
        nullable: "Nullable",
        primaryKey: "Primary key",
        defaultValue: "Default",
        extra: "Extra",
      },
      html: format === "html" ? { lang: "en", backToContents: "Contents", catalogLabels: { PROCEDURE: "Procedures", FUNCTION: "Functions", TRIGGER: "Triggers" } } : undefined,
    };
  }

  beforeEach(() => {
    vi.mocked(api.collectDocsSnapshotForExport).mockResolvedValue(snapshot("shop", ["a"]) as never);
    vi.mocked(saveDataDictionaryFile).mockImplementation(async (path) => path);
  });

  it("compiles the HTML catalog and writes only its CHM bytes", async () => {
    const input = { ...formatRequest("html"), format: "chm" as const, outputPath: "/tmp/test.chm" };
    const archive = new TextEncoder().encode("ITSFtest");
    compile.mockResolvedValueOnce(archive.buffer);
    expect(startDataDictionaryExport(input)).toBe(true);
    await vi.waitFor(() => expect(input.onSuccess).toHaveBeenCalled());
    expect(compile).toHaveBeenCalledWith("compile_dictionary_chm", { html: expect.stringContaining("Store dictionary"), title: "Store dictionary" });
    expect(vi.mocked(saveDataDictionaryFile).mock.calls[0]![1]).toEqual(archive);
  });

  it("does not write disguised HTML if the CHM compiler is unavailable", async () => {
    const input = { ...formatRequest("html"), format: "chm" as const, outputPath: "/tmp/test.chm" };
    compile.mockRejectedValueOnce(new Error("Install chmcmd"));
    expect(startDataDictionaryExport(input)).toBe(true);
    await vi.waitFor(() => expect(input.onFailure).toHaveBeenCalled());
    expect(saveDataDictionaryFile).not.toHaveBeenCalled();
  });

  it("does not read the catalog or write a file when HTML labels are missing", async () => {
    const input = { ...formatRequest("html"), html: undefined };
    expect(startDataDictionaryExport(input)).toBe(true);
    await vi.waitFor(() => expect(input.onFailure).toHaveBeenCalledExactlyOnceWith(new Error("HTML dictionary labels are missing")));
    expect(tracker.tasks.value[0]?.status).toBe("Error");
    expect(api.listObjects).not.toHaveBeenCalled();
    expect(api.listTriggers).not.toHaveBeenCalled();
    expect(saveDataDictionaryFile).not.toHaveBeenCalled();
  });

  it.each([{ db_type: "postgres" }, { db_type: "jdbc", connection_string: "jdbc:postgresql://localhost/shop" }] as const)("skips routines in a database with every schema unchecked on $db_type", async (connection) => {
    const input = formatRequest("html");
    input.connection = connection;
    input.databases = ["shop", "archive"];
    input.schemas = [{ database: "shop", name: "public" }];
    input.objects = [{ database: "shop", schema: "public", name: "a", kind: "TABLE" }];
    const raw = snapshot("shop", ["a"]);
    vi.mocked(api.collectDocsSnapshotForExport).mockResolvedValue({ ...raw, tables: raw.tables.map((table) => ({ ...table, schema: "public" })) } as never);
    vi.mocked(api.listObjects).mockImplementation(async (_id, database) => [{ name: database === "shop" ? "find_item" : "excluded", object_type: "FUNCTION", schema: "public" }]);
    startDataDictionaryExport(input);
    await vi.waitFor(() => expect(input.onSuccess).toHaveBeenCalledExactlyOnceWith(input.outputPath, 0));
    expect(api.collectDocsSnapshotForExport).toHaveBeenCalledOnce();
    expect(api.listObjects).toHaveBeenCalledExactlyOnceWith("connection", "shop", "public", ["PROCEDURE", "FUNCTION"]);
    const html = new TextDecoder().decode(vi.mocked(saveDataDictionaryFile).mock.calls[0]![1]);
    expect(html).toContain("shop.public.find_item");
    expect(html).not.toContain("excluded");
  });

  it("keeps flat database scopes and shows a confirmed zero trigger count", async () => {
    const input = formatRequest("html");
    input.databases = ["shop", "archive"];
    startDataDictionaryExport(input);
    await vi.waitFor(() => expect(input.onSuccess).toHaveBeenCalledExactlyOnceWith(input.outputPath, 0));
    expect(vi.mocked(api.listObjects).mock.calls.map(([, database]) => database)).toEqual(["shop", "archive"]);
    expect(api.listTriggers).toHaveBeenCalledOnce();
    expect(new TextDecoder().decode(vi.mocked(saveDataDictionaryFile).mock.calls[0]![1])).toContain("Triggers <span>0</span>");
  });

  it.each([{ db_type: "jdbc" }, { db_type: "jdbc", connection_string: "jdbc:mysql://localhost/shop" }, { db_type: "access" }, { db_type: "sqlserver", driver_profile: "sqlserver-legacy" }] as const)("hides unverified empty trigger results on $db_type", async (connection) => {
    const input = { ...formatRequest("html"), connection, continueOnError: false };
    startDataDictionaryExport(input);
    await vi.waitFor(() => expect(input.onSuccess).toHaveBeenCalledExactlyOnceWith(input.outputPath, 0));
    const html = new TextDecoder().decode(vi.mocked(saveDataDictionaryFile).mock.calls[0]![1]);
    expect(html).not.toContain("Triggers");
    expect(html).toContain("Functions <span>0</span>");
  });

  it("keeps trigger links without claiming a total when one relation fails", async () => {
    const input = formatRequest("html");
    input.objects = request(["shop"], ["a", "b"]).objects;
    vi.mocked(api.collectDocsSnapshotForExport).mockResolvedValue(snapshot("shop", ["a", "b"]) as never);
    vi.mocked(api.listTriggers)
      .mockResolvedValueOnce([{ name: "audit", timing: "AFTER", event: "UPDATE" }])
      .mockRejectedValueOnce(new Error("denied"));
    startDataDictionaryExport(input);
    await vi.waitFor(() => expect(input.onSuccess).toHaveBeenCalledExactlyOnceWith(input.outputPath, 1));
    const html = new TextDecoder().decode(vi.mocked(saveDataDictionaryFile).mock.calls[0]![1]);
    expect(html).toContain("<h3>Triggers</h3>");
    expect(html).toContain("shop.a / audit</a>");
    expect(html).toContain("shop.b · Triggers — denied");
  });

  it("fails without saving if a strict HTML export cannot read the catalog", async () => {
    const input = { ...formatRequest("html"), continueOnError: false };
    const error = new Error("Trigger metadata denied");
    vi.mocked(api.listTriggers).mockRejectedValue(error);
    startDataDictionaryExport(input);
    await vi.waitFor(() => expect(input.onFailure).toHaveBeenCalledExactlyOnceWith(error));
    expect(tracker.tasks.value[0]?.status).toBe("Error");
    expect(saveDataDictionaryFile).not.toHaveBeenCalled();
  });

  it.each([false, true])("handles denied MySQL routine metadata with continueOnError=%s", async (continueOnError) => {
    const input = { ...formatRequest("html"), continueOnError };
    const error = new Error("Access denied for routines");
    vi.mocked(api.listObjects).mockRejectedValue(error);
    startDataDictionaryExport(input);
    if (!continueOnError) {
      await vi.waitFor(() => expect(input.onFailure).toHaveBeenCalledExactlyOnceWith(error));
      expect(saveDataDictionaryFile).not.toHaveBeenCalled();
      return;
    }
    await vi.waitFor(() => expect(input.onSuccess).toHaveBeenCalledExactlyOnceWith(input.outputPath, 1));
    const [, bytes] = vi.mocked(saveDataDictionaryFile).mock.calls[0]!;
    const html = new TextDecoder().decode(bytes);
    expect(html).toContain("shop · Procedures / Functions — Access denied for routines");
    expect(html).not.toContain("<h3>Procedures");
    expect(html).not.toContain("<h3>Functions");
  });

  it("writes HTML with catalog entries and escaped read warnings in permissive mode", async () => {
    const input = formatRequest("html");
    vi.mocked(api.listObjects).mockResolvedValue([{ name: "find_item", object_type: "FUNCTION", schema: "shop" }]);
    vi.mocked(api.listTriggers).mockRejectedValue(new Error("Denied: <role>"));
    startDataDictionaryExport(input);
    await vi.waitFor(() => expect(input.onSuccess).toHaveBeenCalledExactlyOnceWith(input.outputPath, 1));
    const [path, bytes, options] = vi.mocked(saveDataDictionaryFile).mock.calls[0]!;
    const html = new TextDecoder().decode(bytes);
    expect(path).toBe(input.outputPath);
    expect(options.format).toBe("html");
    expect(html).toContain("shop.find_item");
    expect(html).toContain("shop.a · Triggers — Denied: &lt;role&gt;");
    expect(html).not.toContain("<h3>Triggers");
    expect(tracker.tasks.value[0]?.dictionaryWarnings).toBe(1);
  });

  it.each(["pdf", "md", "xlsx"] as const)("keeps the %s export path independent of HTML metadata reads", async (format) => {
    const input = formatRequest(format);
    startDataDictionaryExport(input);
    await vi.waitFor(() => expect(input.onSuccess).toHaveBeenCalledExactlyOnceWith(input.outputPath, 0));
    expect(api.listObjects).not.toHaveBeenCalled();
    expect(api.listTriggers).not.toHaveBeenCalled();
    const [, bytes, options] = vi.mocked(saveDataDictionaryFile).mock.calls[0]!;
    expect(options.format).toBe(format);
    if (format === "pdf") {
      expect(renderDataDictionaryPdf).toHaveBeenCalledTimes(1);
      expect(bytes).toEqual(new Uint8Array([1, 2]));
    } else {
      expect(renderDataDictionaryPdf).not.toHaveBeenCalled();
      if (format === "md") expect(new TextDecoder().decode(bytes)).toContain("## Table: shop.a");
      else expect(Array.from(bytes.subarray(0, 4))).toEqual([0x50, 0x4b, 0x03, 0x04]);
    }
  });
});
