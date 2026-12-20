// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import * as api from "@/lib/backend/api";
import { appendTimestampToFileName, type DictionaryTable } from "../dataDictionary";
import { collectDictionaryHtmlCatalog } from "../dataDictionaryHtmlCatalog";
import { renderDataDictionaryTabular, type DictionaryTabularLabels } from "../renderDataDictionaryTabular";

vi.mock("@/lib/backend/api", () => ({ listObjects: vi.fn(), listTriggers: vi.fn() }));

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
      html: { lang: "en", backToContents: "Contents", catalogLabels: { PROCEDURE: "Procedures", FUNCTION: "Functions", TRIGGER: "Triggers" }, catalog: [{ kind: "TRIGGER", name: "store.public.items / audit" }] },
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
    const catalog = await collectDictionaryHtmlCatalog(
      "conn",
      "postgres",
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
    expect(onReadError).toHaveBeenCalledExactlyOnceWith("store.private", expect.any(Error));
    expect(catalog).toEqual([
      { kind: "FUNCTION", name: "store.public.find_item(text)", note: undefined },
      { kind: "TRIGGER", name: "store.public.items / audit", note: undefined, details: "AFTER UPDATE ROW" },
    ]);
  });
});
