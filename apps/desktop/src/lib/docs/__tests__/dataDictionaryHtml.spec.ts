// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/lib/backend/api";
import { appendTimestampToFileName, type DictionaryTable } from "../dataDictionary";
import { collectDictionaryHtmlCatalog } from "../dataDictionaryHtmlCatalog";
import { renderDataDictionaryTabular, type DictionaryTabularLabels } from "../renderDataDictionaryTabular";

vi.mock("@/lib/backend/api", () => ({ listObjects: vi.fn(), listTriggers: vi.fn() }));

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(api.listObjects).mockResolvedValue([]);
  vi.mocked(api.listTriggers).mockResolvedValue([]);
});

const relation: DictionaryTable = {
  database: "store",
  schema: "public",
  name: "items",
  kind: "TABLE",
  note: "<img src=x>",
  noteSource: null,
  shadowedNote: null,
  estimatedRows: null,
  viewDefinition: null,
  groupId: null,
  columnNotes: {},
  indexes: [],
  foreignKeys: [],
  columns: [{ name: "id", data_type: "varchar", is_nullable: false, is_primary_key: true, column_default: "'<b>demo</b>'", extra: null, comment: "Identifier", character_maximum_length: 48, numeric_precision: null, numeric_scale: null }],
};

describe("HTML dictionary", () => {
  it("uses unique fragment IDs and renders database metadata as text", () => {
    const labels = {
      kindTable: "Table",
      kindView: "View",
      kindMaterializedView: "Materialized View",
      contentsHeading: "Contents",
      type: "Type",
      column: "Column",
      nullable: "Nullable",
      primaryKey: "Primary key",
      defaultValue: "Default",
      extra: "Extra",
      comment: "Comment",
      warnings: "Warnings",
      yes: "Yes",
      no: "No",
    } as DictionaryTabularLabels;
    const bytes = renderDataDictionaryTabular("html", [relation, { ...relation, schema: "archive", note: null }], labels, {
      title: "Catalog closing tag </title>",
      includeIndexesAndForeignKeys: false,
      warnings: ["Permission: <role>"],
      html: { lang: "en", backToContents: "Contents", catalogLabels: { PROCEDURE: "Procedures", FUNCTION: "Functions", TRIGGER: "Triggers" }, catalog: [{ kind: "TRIGGER", name: "store.public.items / audit" }], showTriggerCount: true, showRoutineCount: true },
    });
    const document = new DOMParser().parseFromString(new TextDecoder().decode(bytes), "text/html");
    expect(document.querySelector("title")?.textContent).toBe("Catalog closing tag </title>");
    expect(document.querySelector("img, b, script, role")).toBeNull();
    expect(document.querySelector("article")?.textContent).toContain("'<b>demo</b>'");
    expect(document.querySelector("article")?.textContent).toContain("varchar(48)");
    expect(document.querySelector("article")?.textContent).toContain("Identifier");
    expect([...document.querySelectorAll("nav h3")].map((heading) => heading.textContent)).toEqual(["Table 2", "View 0", "Materialized View 0", "Procedures 0", "Functions 0", "Triggers 1"]);
    expect([...document.querySelectorAll("nav a")].map((link) => document.querySelector(link.getAttribute("href")!)?.querySelector("h2")?.textContent)).toEqual(["Tablestore.public.items", "Tablestore.archive.items", "Triggersstore.public.items / audit"]);
    expect(appendTimestampToFileName("sales.html", new Date(2026, 1, 2, 3, 4, 5))).toBe("sales_20260202030405.html");
  });

  it("reads routines in chosen schemas and triggers on exported relations, reporting read failures", async () => {
    vi.mocked(api.listObjects)
      .mockResolvedValueOnce([{ name: "find_item", object_type: "FUNCTION", schema: "public", signature: "text" }])
      .mockRejectedValueOnce(new Error("denied"));
    vi.mocked(api.listTriggers).mockResolvedValue([{ name: "audit", timing: "AFTER", event: "UPDATE", level: "ROW" }]);
    const onReadError = vi.fn();
    const { catalog, showTriggerCount, showRoutineCount } = await collectDictionaryHtmlCatalog(
      "conn",
      { db_type: "postgres" },
      [relation],
      [
        { database: "store", schema: "public" },
        { database: "store", schema: "private" },
      ],
      onReadError,
    );
    expect(api.listObjects).toHaveBeenCalledWith("conn", "store", "public", ["PROCEDURE", "FUNCTION"]);
    expect(api.listTriggers).toHaveBeenCalledOnce();
    expect(api.listTriggers).toHaveBeenCalledWith("conn", "store", "public", "items");
    expect(onReadError).toHaveBeenCalledExactlyOnceWith("store.private", expect.any(Error), "routines");
    expect(showRoutineCount).toBe(false);
    expect(showTriggerCount).toBe(true);
    expect(catalog).toEqual([
      { kind: "FUNCTION", name: "store.public.find_item(text)", note: undefined },
      { kind: "TRIGGER", name: "store.public.items / audit", note: undefined, details: "AFTER UPDATE ROW" },
    ]);
  });

  it("groups PostgreSQL trigger events per relation without merging same-named triggers on other tables", async () => {
    const trigger = { name: "audit", timing: "AFTER", event: "INSERT", level: "ROW", comment: "Log changes" };
    vi.mocked(api.listTriggers)
      .mockResolvedValueOnce([trigger, { ...trigger, event: "UPDATE" }])
      .mockResolvedValueOnce([trigger]);
    const { catalog } = await collectDictionaryHtmlCatalog("conn", { db_type: "postgres" }, [relation, { ...relation, name: "orders" }], [], vi.fn());
    expect(catalog).toEqual([
      { kind: "TRIGGER", name: "store.public.items / audit", details: "AFTER INSERT OR UPDATE ROW", note: "Log changes" },
      { kind: "TRIGGER", name: "store.public.orders / audit", details: "AFTER INSERT ROW", note: "Log changes" },
    ]);
  });

  it("does not duplicate the database name returned as a MySQL routine schema", async () => {
    vi.mocked(api.listObjects).mockResolvedValue([{ name: "find_item", object_type: "FUNCTION", schema: "store", signature: "text" }]);
    const { catalog } = await collectDictionaryHtmlCatalog("conn", { db_type: "mysql" }, [], [{ database: "store", schema: "" }], vi.fn());
    expect(catalog.map(({ name }) => name)).toEqual(["store.find_item(text)"]);
  });

  it("keeps selected GBase 8a schemas in routine reads and qualified names", async () => {
    vi.mocked(api.listObjects).mockImplementation(async (_id, _database, schema) => [{ name: "find_item", object_type: "FUNCTION", schema }]);
    const { catalog } = await collectDictionaryHtmlCatalog(
      "conn",
      { db_type: "gbase", driver_profile: "gbase8a" },
      [],
      [
        { database: "store", schema: "sales" },
        { database: "store", schema: "archive" },
      ],
      vi.fn(),
    );
    expect(catalog.map(({ name }) => name)).toEqual(["store.sales.find_item", "store.archive.find_item"]);
    expect(vi.mocked(api.listObjects).mock.calls.map(([, , schema]) => schema)).toEqual(["sales", "archive"]);
  });

  it("uses the selected PostgreSQL JDBC schema and sends exact trigger reads for Oracle JDBC", async () => {
    await collectDictionaryHtmlCatalog("conn", { db_type: "jdbc", connection_string: "jdbc:postgresql://localhost/store" }, [], [{ database: "store", schema: "public" }], vi.fn());
    expect(api.listObjects).toHaveBeenCalledExactlyOnceWith("conn", "store", "public", ["PROCEDURE", "FUNCTION"]);

    vi.mocked(api.listTriggers).mockResolvedValue([{ name: "audit", event: "UPDATE", timing: "AFTER" }]);
    const { catalog, showTriggerCount } = await collectDictionaryHtmlCatalog("conn", { db_type: "jdbc", connection_string: "jdbc:oracle:thin:@localhost:1521/store" }, [{ ...relation, schema: "Sales.Owner" }], [{ database: "store", schema: "Sales.Owner" }], vi.fn());
    expect(showTriggerCount).toBe(true);
    expect(catalog[0]?.name).toContain("items / audit");
    expect(api.listObjects).toHaveBeenLastCalledWith("conn", "store", "Sales.Owner", ["PROCEDURE", "FUNCTION"]);
    expect(api.listTriggers).toHaveBeenCalledExactlyOnceWith("conn", "store", "Sales.Owner", "items", undefined, { identityMode: "exact" });
  });

  it("bounds metadata concurrency across routines and triggers without changing output order", async () => {
    const resumeRoutines = new Map<string, () => void>();
    const resumeTriggers = new Map<string, () => void>();
    vi.mocked(api.listObjects).mockImplementation(
      (_id, _database, schema) =>
        new Promise((resolve) => {
          resumeRoutines.set(schema, () => resolve([{ name: "find_item", object_type: "FUNCTION", schema }]));
        }),
    );
    vi.mocked(api.listTriggers).mockImplementation(
      (_id, _database, _schema, table) =>
        new Promise((resolve) => {
          resumeTriggers.set(table, () => resolve([{ name: "audit", event: "UPDATE", timing: "AFTER" }]));
        }),
    );
    const catalog = collectDictionaryHtmlCatalog(
      "conn",
      { db_type: "postgres" },
      ["a", "b", "c"].map((name) => ({ ...relation, name })),
      ["first", "second", "third"].map((schema) => ({ database: "store", schema })),
      vi.fn(),
    );
    expect([...resumeRoutines.keys()]).toEqual(["first", "second"]);
    resumeRoutines.get("second")!();
    await vi.waitFor(() => expect(resumeRoutines.has("third")).toBe(true));
    resumeRoutines.get("third")!();
    resumeRoutines.get("first")!();
    await vi.waitFor(() => expect([...resumeTriggers.keys()]).toEqual(["a", "b"]));
    resumeTriggers.get("b")!();
    await vi.waitFor(() => expect(resumeTriggers.has("c")).toBe(true));
    resumeTriggers.get("c")!();
    resumeTriggers.get("a")!();
    expect((await catalog).catalog.map(({ name }) => name)).toEqual(["store.first.find_item", "store.second.find_item", "store.third.find_item", "store.public.a / audit", "store.public.b / audit", "store.public.c / audit"]);
  });
});
