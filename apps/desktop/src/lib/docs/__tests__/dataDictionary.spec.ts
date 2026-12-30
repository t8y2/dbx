import { describe, expect, it } from "vitest";
import type { ColumnInfo } from "@/docs/types";
import {
  applyTemplate,
  dataDictionaryFileName,
  dictionaryCatalogNames,
  displayDictionaryTables,
  exportBlockedBySkippedTables,
  moveOrderedKey,
  objectKey,
  orderDictionaryTables,
  resolveDictionaryExportPath,
  toggleOrderedKey,
  typeLabel,
  warningsForSelection,
  type DictionaryLayout,
  type DictionaryTable,
} from "@/lib/docs/dataDictionary";
import { buildDataDictionaryPdf, pdfUtf16Hex, rowTextFirstBaseline } from "@/lib/docs/dataDictionaryPdf";

const labels = {
  column: "Column",
  type: "Type",
  length: "Length",
  precision: "Precision",
  scale: "Scale",
  primaryKey: "Primary key",
  nullable: "Nullable",
  notNull: "Not null",
  unique: "Unique",
  defaultValue: "Default",
  extra: "Extra",
  comment: "Comment",
  indexName: "Index",
  indexColumns: "Index columns",
  indexType: "Index type",
  constraintName: "Constraint",
  refSchema: "Referenced schema",
  refTable: "Referenced table",
  refColumn: "Referenced column",
  onUpdate: "ON UPDATE",
  onDelete: "ON DELETE",
  yes: "Yes",
  no: "No",
  indexesHeading: "Indexes",
  foreignKeysHeading: "Foreign keys",
  contentsHeading: "Contents",
  kindTable: "Table",
  kindView: "View",
  kindMaterializedView: "Materialized view",
};

function column(partial: Partial<ColumnInfo> & Pick<ColumnInfo, "name" | "data_type">): ColumnInfo {
  return {
    is_nullable: true,
    column_default: null,
    is_primary_key: false,
    extra: null,
    comment: null,
    numeric_precision: null,
    numeric_scale: null,
    character_maximum_length: null,
    ...partial,
  };
}

function table(partial: Partial<DictionaryTable> & Pick<DictionaryTable, "name">): DictionaryTable {
  return {
    database: "shop",
    schema: "public",
    kind: "TABLE",
    columns: [column({ name: "id", data_type: "integer", is_primary_key: true, is_nullable: false })],
    indexes: [],
    foreignKeys: [],
    groupId: null,
    note: null,
    noteSource: "NONE",
    shadowedNote: null,
    columnNotes: {},
    estimatedRows: null,
    viewDefinition: null,
    ...partial,
  };
}

describe("dictionaryCatalogNames", () => {
  it("hides internal schemas unless that schema was explicitly opened", () => {
    const listed = ["shop", "information_schema", "performance_schema", "mysql", "sys", "public"];
    expect(dictionaryCatalogNames(listed, "mysql")).toEqual(["shop", "public"]);
    expect(dictionaryCatalogNames(listed, "mysql", "information_schema")).toEqual(["shop", "information_schema", "public"]);
    expect(dictionaryCatalogNames(["public", "pg_catalog", "information_schema"], "postgres")).toEqual(["public"]);
  });
});

describe("dictionary selection", () => {
  it("checks, unchecks, and reorders objects", () => {
    const orders = objectKey({ database: "shop", schema: "public", name: "orders" });
    const users = objectKey({ database: "shop", schema: "public", name: "users" });
    expect(toggleOrderedKey([], orders, true)).toEqual([orders]);
    expect(toggleOrderedKey([orders, users], orders, false)).toEqual([users]);
    expect(moveOrderedKey([orders, users], users, -1)).toEqual([users, orders]);
  });

  it("exports tables in the selected order", () => {
    const orders = table({ name: "orders" });
    const users = table({ name: "users" });
    const ordered = orderDictionaryTables([orders, users], [objectKey(users), objectKey(orders)]);
    expect(ordered.map((item) => item.name)).toEqual(["users", "orders"]);
  });
});

describe("dataDictionaryFileName", () => {
  it("appends a timestamp when requested, including on a path that was already chosen", () => {
    const now = new Date("2026-09-24T14:05:06");
    expect(dataDictionaryFileName("shop", false, now)).toBe("shop-data-dictionary.pdf");
    expect(dataDictionaryFileName("a/b", true, now)).toBe("a_b-data-dictionary_20260924140506.pdf");
    expect(resolveDictionaryExportPath("/tmp/shop.pdf", "shop-data-dictionary.pdf", true, now)).toBe("/tmp/shop_20260924140506.pdf");
    expect(resolveDictionaryExportPath("", "shop-data-dictionary.pdf", true, now)).toBe("shop-data-dictionary_20260924140506.pdf");
    expect(resolveDictionaryExportPath("/tmp/shop_20260924140506.pdf", "ignored.pdf", true, now)).toBe("/tmp/shop_20260924140506.pdf");
  });
});

describe("exportBlockedBySkippedTables", () => {
  it("stops export only when continue-on-error is off and a selected table was skipped", () => {
    const warnings = [{ kind: "tableSkipped", table: "secret", reason: "denied" }, { kind: "tableSkipped", table: "public.secret", reason: "denied" }, { kind: "commentsUnsupported" }];
    const selected = [{ schema: "public", name: "users" }];
    const relevant = warningsForSelection(warnings, selected);
    expect(exportBlockedBySkippedTables(relevant, false)).toBe(false);
    expect(exportBlockedBySkippedTables(relevant, true)).toBe(false);
    expect(relevant.some((warning) => warning.table?.includes("secret"))).toBe(false);
    expect(exportBlockedBySkippedTables(warningsForSelection([{ kind: "tableSkipped", table: "public.users", reason: "denied" }], selected), false)).toBe(true);
  });

  it("keeps the collector's empty-schema skip and drops schema-wide skips for other schemas", () => {
    const selected = [{ schema: "", name: "orders" }];
    const kept = warningsForSelection([{ kind: "tableSkipped", table: ".orders", reason: "denied" }], selected);
    const otherSchema = warningsForSelection([{ kind: "tableSkipped", table: "analytics.*", reason: "denied" }], selected);
    const ownSchema = warningsForSelection([{ kind: "tableSkipped", table: ".*", reason: "denied" }], selected);

    expect(exportBlockedBySkippedTables(kept, false)).toBe(true);
    expect(kept.map((warning) => warning.table)).toEqual([".orders"]);
    expect(exportBlockedBySkippedTables(otherSchema, false)).toBe(false);
    expect(otherSchema).toEqual([]);
    expect(ownSchema.map((warning) => warning.table)).toEqual([".*"]);
  });
});

describe("applyTemplate", () => {
  it("changes paper and sections with the template", () => {
    const standard = applyTemplate("standard", { title: "shop", introduction: "intro", detailedIntroduction: "detail", leftFooter: "shop" });
    const compact = applyTemplate("compact", { title: "shop", introduction: "intro", detailedIntroduction: "detail", leftFooter: "shop" });
    expect(standard.includeCover).toBe(true);
    expect(standard.includeIndexesAndForeignKeys).toBe(true);
    expect(compact.includeCover).toBe(false);
    expect(compact.includeIndexesAndForeignKeys).toBe(false);
    expect(compact.orientation).toBe("landscape");
  });
});

function pdfText(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

function textAt(pdf: string, text: string): number {
  const cjk = [...text].filter((char) => (char.codePointAt(0) ?? 0) >= 128).join("");
  if (cjk && [...text].every((char) => (char.codePointAt(0) ?? 0) >= 128)) return pdf.indexOf(pdfUtf16Hex(cjk));
  const literal = pdf.indexOf(`(${text.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)")})`);
  if (literal >= 0) return literal;
  const raw = pdf.indexOf(text);
  return raw >= 0 && pdf[raw - 1] !== "/" ? raw : -1;
}

describe("buildDataDictionaryPdf", () => {
  it("writes a PDF whose text includes only the chosen tables in order and omits indexes when that choice is off", () => {
    const users = table({ name: "users" });
    const orders = table({
      name: "orders",
      note: "订单",
      indexes: [{ name: "orders_pkey", columns: ["id"], is_unique: true, is_primary: true, filter: null, index_type: "btree", included_columns: null, comment: null }],
    });
    const guests = table({ name: "guests" });
    const chosen = orderDictionaryTables([users, orders, guests], [objectKey(orders), objectKey(users)]);
    const layout = applyTemplate("compact", { title: "shop", introduction: "intro", detailedIntroduction: "detail", leftFooter: "shop" });
    const pdf = pdfText(buildDataDictionaryPdf(chosen, labels, layout));

    expect(pdf.startsWith("%PDF-1.4")).toBe(true);
    const ordersAt = textAt(pdf, "orders");
    const usersAt = textAt(pdf, "users");
    expect(ordersAt).toBeGreaterThan(-1);
    expect(usersAt).toBeGreaterThan(ordersAt);
    expect(textAt(pdf, "订单")).toBeGreaterThan(-1);
    expect(textAt(pdf, "orders_pkey")).toBe(-1);
    expect(textAt(pdf, "guests")).toBe(-1);
  });

  it("changes the file when cover, contents, introduction, indexes, or paper changes", () => {
    const orders = table({
      name: "orders",
      indexes: [{ name: "orders_pkey", columns: ["id"], is_unique: true, is_primary: true, filter: null, index_type: "btree", included_columns: null, comment: null }],
    });
    const base: DictionaryLayout = {
      ...applyTemplate("standard", { title: "shop", introduction: "INTRO-ONLY-TEXT", detailedIntroduction: "detail", leftFooter: "shop" }),
      subtitle: "SUBTITLE-ONLY",
      includeIndexesAndForeignKeys: true,
    };
    const withChoices = pdfText(buildDataDictionaryPdf([orders], labels, base));
    const withoutCover = pdfText(buildDataDictionaryPdf([orders], labels, { ...base, includeCover: false }));
    const withoutContents = pdfText(buildDataDictionaryPdf([orders], labels, { ...base, includeToc: false }));
    const withoutIntro = pdfText(buildDataDictionaryPdf([orders], labels, { ...base, includeIntroduction: false }));
    const withoutIndexes = pdfText(buildDataDictionaryPdf([orders], labels, { ...base, includeIndexesAndForeignKeys: false }));
    const landscape = pdfText(buildDataDictionaryPdf([orders], labels, { ...base, orientation: "landscape" }));

    expect(textAt(withChoices, "SUBTITLE-ONLY")).toBeGreaterThan(-1);
    expect(textAt(withoutCover, "SUBTITLE-ONLY")).toBe(-1);
    expect(textAt(withChoices, labels.contentsHeading)).toBeGreaterThan(-1);
    expect(textAt(withoutContents, labels.contentsHeading)).toBe(-1);
    expect(textAt(withChoices, "INTRO-ONLY-TEXT")).toBeGreaterThan(-1);
    expect(textAt(withoutIntro, "INTRO-ONLY-TEXT")).toBe(-1);
    expect(textAt(withChoices, "orders_pkey")).toBeGreaterThan(-1);
    expect(textAt(withoutIndexes, "orders_pkey")).toBe(-1);
    expect(withChoices).toContain("/MediaBox [0 0 595.28 841.89]");
    expect(landscape).toContain("/MediaBox [0 0 841.89 595.28]");
  });

  it("numbers pages from the introduction so TOC entries match the printed footers", () => {
    const orders = table({ name: "orders" });
    const layout = applyTemplate("standard", {
      title: "shop",
      introduction: Array.from({ length: 160 }, (_, index) => `INTRO-LINE-${index}`).join("\n"),
      detailedIntroduction: "detail",
      leftFooter: "shop",
    });
    const streams = pdfText(buildDataDictionaryPdf([orders], labels, layout))
      .split("endstream")
      .filter((chunk) => chunk.includes("BT"));
    const introStreams = streams.filter((chunk) => chunk.includes("INTRO-LINE-"));
    expect(introStreams.length).toBeGreaterThanOrEqual(2);
    const lastIntroIndex = streams.lastIndexOf(introStreams[introStreams.length - 1]!);
    const bodyStream = streams.slice(lastIntroIndex + 1).find((chunk) => chunk.includes("orders"));
    expect(bodyStream).toBeDefined();
    const tocStream = streams.find((chunk) => chunk.includes("Contents"));
    expect(tocStream).toBeDefined();
    const introPages = introStreams.length;
    expect(introStreams[0]).toContain("(1) Tj");
    expect(introStreams[introPages - 1]).toContain(`(${introPages}) Tj`);
    expect(bodyStream).toContain(`(${introPages + 1}) Tj`);
    expect(tocStream).toContain(`(${introPages + 1}) Tj`);
  });

  it("does not abort or name an unselected skipped table when the snapshot warned about it", () => {
    const users = table({ name: "users", schema: "public" });
    const orders = table({ name: "orders", schema: "public" });
    const selected = orderDictionaryTables([users, orders], [objectKey(users)]);
    const warnings = warningsForSelection(
      [
        { kind: "tableSkipped", table: "secret", reason: "denied" },
        { kind: "tableSkipped", table: "public.secret", reason: "denied" },
      ],
      selected,
    );
    expect(exportBlockedBySkippedTables(warnings, false)).toBe(false);
    const pdf = pdfText(
      buildDataDictionaryPdf(
        selected,
        labels,
        applyTemplate("compact", { title: "shop", introduction: "intro", detailedIntroduction: "detail", leftFooter: "shop" }),
        warnings.map((warning) => `${warning.table}: ${warning.reason}`),
      ),
    );
    expect(textAt(pdf, "users")).toBeGreaterThan(-1);
    expect(textAt(pdf, "secret")).toBe(-1);
    expect(textAt(pdf, "orders")).toBe(-1);
  });

  it("names a selected empty-schema skip in the PDF and omits another schema's skip", () => {
    const orders = table({ name: "orders", schema: "" });
    const selected = [{ schema: "", name: "orders" }];
    const warnings = warningsForSelection(
      [
        { kind: "tableSkipped", table: ".orders", reason: "denied" },
        { kind: "tableSkipped", table: "analytics.*", reason: "denied" },
      ],
      selected,
    );
    const pdf = pdfText(
      buildDataDictionaryPdf(
        [orders],
        labels,
        applyTemplate("compact", { title: "shop", introduction: "intro", detailedIntroduction: "detail", leftFooter: "shop" }),
        warnings.map((warning) => `${warning.table}: ${warning.reason}`),
      ),
    );
    expect(textAt(pdf, ".orders")).toBeGreaterThan(-1);
    expect(textAt(pdf, "analytics.*")).toBe(-1);
  });

  it("marks only required columns under the non-null PDF heading", () => {
    const nullable = table({ name: "notes", columns: [column({ name: "note", data_type: "text" })] });
    const nonNull = table({ name: "orders", columns: [column({ name: "number", data_type: "integer", is_nullable: false })] });
    const layout = applyTemplate("compact", { title: "shop", introduction: "intro", detailedIntroduction: "detail", leftFooter: "shop" });
    const pdf = pdfText(buildDataDictionaryPdf([nonNull], labels, layout));
    expect(pdf).toContain("(Not null) Tj");
    expect(pdf).not.toContain("(Nullable) Tj");
    expect(pdf).toContain("1.15 w");
    expect(pdfText(buildDataDictionaryPdf([nullable], labels, layout))).not.toContain("1.15 w");
  });

  it.each([
    { count: 18, heading: labels.notNull, comment: "user information ".repeat(36) },
    { count: 16, heading: "Not null ".repeat(12), comment: "name" },
  ])("keeps the title with the header and first column after $count rows", ({ count, heading, comment }) => {
    const layout = applyTemplate("compact", { title: "shop", introduction: "", detailedIntroduction: "", leftFooter: "" });
    const first = table({ name: "orders", columns: Array.from({ length: count }, (_, i) => column({ name: "col" + i, data_type: "int" })) });
    const second = table({ name: "users", note: "profile", columns: [column({ name: "display_name", data_type: "text", comment })] });
    const pages = pdfText(buildDataDictionaryPdf([first, second], { ...labels, notNull: heading }, layout)).split("endstream");
    expect(pages[0]).toContain("(Table: orders)");
    expect(pages[0]).not.toContain("(Table: users)");
    expect(pages[1]).toContain("(Table: users)");
    expect(pages[1]).toContain("(display_name)");
    expect(pages[1]).toContain("(profile)");
  });

  it("uses localized non-null headings for Turkish and Azerbaijani", async () => {
    const { default: tr } = await import("@/i18n/locales/tr");
    const { default: az } = await import("@/i18n/locales/az");
    expect(tr.structureEditor.notNull).toBe("Boş olamaz");
    expect(az.structureEditor.notNull).toBe("NULL deyil");
  });

  it("uses matching section markers and leaves a blank line before the next table", () => {
    const orders = table({
      name: "orders",
      indexes: [{ name: "orders_pkey", columns: ["id"], is_unique: true, is_primary: true, filter: null, index_type: "btree", included_columns: null, comment: null }],
    });
    const layout = { ...applyTemplate("compact", { title: "shop", introduction: "", detailedIntroduction: "", leftFooter: "" }), includeIndexesAndForeignKeys: true };
    const pdf = pdfText(buildDataDictionaryPdf([orders, table({ name: "users" })], { ...labels, indexColumns: "Columns" }, layout));
    expect(pdf.match(/18 2 re f/g)).toHaveLength(3);
    const headingY = (title: string) =>
      Number(
        pdf
          .split(" Tm (" + title + ") Tj")[0]
          ?.split(" ")
          .at(-1),
      );
    const lastRow = [...pdf.split("(Table: users)")[0]!.matchAll(/0\.7 w [\d.]+ ([\d.]+) [\d.]+ [\d.]+ re S/g)].at(-1);
    expect(Number(lastRow?.[1]) - headingY("Table: users")).toBeGreaterThanOrEqual(layout.headingSize + layout.bodySize);
    expect(headingY("Table: orders") - headingY("Columns")).toBeLessThan(layout.headingSize + layout.bodySize);
  });
});

describe("rowTextFirstBaseline", () => {
  it("centers the wrapped ink block inside the row for single and multi-line cells", () => {
    const size = 9;
    const linePitch = size + 3;
    const boxBottom = 100;
    for (const lineCount of [1, 2, 3]) {
      const rowHeight = lineCount * linePitch + 8;
      const first = rowTextFirstBaseline(boxBottom, rowHeight, lineCount, linePitch, size);
      const inkTop = first + 0.78 * size;
      const inkBottom = first - (lineCount - 1) * linePitch - 0.22 * size;
      expect((inkTop + inkBottom) / 2).toBeCloseTo(boxBottom + rowHeight / 2, 6);
    }
  });
});

describe("drawTable cell baselines", () => {
  it("centers a short cell inside a row whose other cell wraps", () => {
    const layout = applyTemplate("compact", { title: "shop", introduction: "intro", detailedIntroduction: "detail", leftFooter: "shop" });
    const size = layout.bodySize;
    const linePitch = size + 3;
    // One column row where only the comment cell wraps: the name/type cells in
    // the same row must still be centered in the taller row (#15861).
    const mixed = table({
      name: "rowmix",
      columns: [column({ name: "id", data_type: "integer" }), column({ name: "note", data_type: "text", comment: "LONGTEXT ".repeat(30) })],
    });
    const pdf = pdfText(buildDataDictionaryPdf([mixed], labels, layout));

    const rects = [...pdf.matchAll(/0\.90 0\.50 0\.18 RG 0\.7 w (-?[\d.]+) (-?[\d.]+) (-?[\d.]+) (-?[\d.]+) re S/g)].map((match) => ({
      x: Number(match[1]),
      y: Number(match[2]),
      width: Number(match[3]),
      height: Number(match[4]),
    }));
    const note = /1 0 0 1 (-?[\d.]+) (-?[\d.]+) Tm \(note\) Tj/.exec(pdf);
    expect(note).not.toBeNull();
    const noteBaseline = Number(note![2]);
    const row = rects.find((rect) => rect.y <= noteBaseline && noteBaseline <= rect.y + rect.height);
    expect(row).toBeDefined();

    // The comment wraps, so the row is taller than a single line.
    const maxLines = Math.round((row!.height - 8) / linePitch);
    expect(maxLines).toBeGreaterThan(1);

    // The one-line cell is centered by its own line count, not glued to the
    // tall cell's first-line baseline.
    const own = rowTextFirstBaseline(row!.y, row!.height, 1, linePitch, size);
    const shared = rowTextFirstBaseline(row!.y, row!.height, maxLines, linePitch, size);
    expect(noteBaseline).toBeCloseTo(own, 1);
    expect((noteBaseline + 0.78 * size + (noteBaseline - 0.22 * size)) / 2).toBeCloseTo(row!.y + row!.height / 2, 1);
    expect(Math.abs(noteBaseline - shared)).toBeGreaterThan(linePitch / 2);

    // The wrapped cell still starts at the multi-line centered baseline.
    const tall = /1 0 0 1 (-?[\d.]+) (-?[\d.]+) Tm \(LONGTEXT /.exec(pdf);
    expect(tall).not.toBeNull();
    expect(Number(tall![2])).toBeCloseTo(shared, 1);
  });
});

it("omits MySQL storage limits without dropping declared lengths and decimal precision", () => {
  const items = table({
    name: "items",
    columns: [
      column({ name: "id", data_type: "int", numeric_precision: 10, numeric_scale: 0 }),
      column({ name: "count", data_type: "bigint", numeric_precision: 19, numeric_scale: 0 }),
      column({ name: "note", data_type: "text", character_maximum_length: 65535 }),
      column({ name: "label", data_type: "varchar", character_maximum_length: 64 }),
      column({ name: "price", data_type: "decimal", numeric_precision: 10, numeric_scale: 2 }),
    ],
  });
  const [display] = displayDictionaryTables([items], "mysql");
  expect(display!.columns.map(typeLabel)).toEqual(["int", "bigint", "text", "varchar(64)", "decimal(10,2)"]);
  expect(items.columns[0]!.numeric_precision).toBe(10);
});

it("omits MySQL floating-point storage precision but keeps explicit declarations", () => {
  const items = table({
    name: "items",
    columns: [
      column({ name: "ratio", data_type: "float", numeric_precision: 12 }),
      column({ name: "distance", data_type: "double", numeric_precision: 22 }),
      column({ name: "score", data_type: "float(7,2)", numeric_precision: 7, numeric_scale: 2 }),
      column({ name: "weight", data_type: "double(12,4)", numeric_precision: 12, numeric_scale: 4 }),
    ],
  });
  const [display] = displayDictionaryTables([items], "mysql");
  expect(display!.columns.map(typeLabel)).toEqual(["float", "double", "float(7,2)", "double(12,4)"]);
});

describe("mixed-script cell runs", () => {
  it("starts the CJK run after the true end of the preceding Helvetica run (#17053)", () => {
    const layout = applyTemplate("compact", { title: "shop", introduction: "intro", detailedIntroduction: "detail", leftFooter: "shop" });
    const size = layout.bodySize;
    const mixed = table({
      name: "rowmix",
      columns: [column({ name: "updated_at", data_type: "datetime", extra: "DEFAULT_GENERATED", comment: "创建时间" })],
    });
    const pdf = pdfText(buildDataDictionaryPdf([mixed], labels, layout));

    const ascii = /\/F2 [\d.]+ Tf 1 0 0 1 (-?[\d.]+) (-?[\d.]+) Tm \(DEFAULT_GENERATED \) Tj/.exec(pdf);
    expect(ascii).not.toBeNull();
    const cjk = new RegExp(`/F1 [\\d.]+ Tf 1 0 0 1 (-?[\\d.]+) (-?[\\d.]+) Tm <${pdfUtf16Hex("创建时间")}>`).exec(pdf);
    expect(cjk).not.toBeNull();

    // Helvetica AFM advances for "DEFAULT_GENERATED " (uppercase words are far
    // wider than the old 0.52em guess); the CJK run may not start before that.
    const width = 11613 * 0.001 * size;
    expect(Number(cjk![1])).toBeGreaterThanOrEqual(Number(ascii![1]) + width - 0.5);
  });
});

describe("PostgreSQL udt type labels", () => {
  it("maps format_type spellings for PostgreSQL without mutating the source tables", () => {
    const orders = table({
      name: "orders",
      columns: [column({ name: "id", data_type: "bigint" }), column({ name: "name", data_type: "character varying(64)", character_maximum_length: 64 })],
    });

    const [mapped] = displayDictionaryTables([orders], "postgres");
    expect(mapped!.columns.map((item) => item.data_type)).toEqual(["int8", "varchar(64)"]);
    expect(orders.columns[0]!.data_type).toBe("bigint");

    const [untouched] = displayDictionaryTables([orders], "mysql");
    expect(untouched).toBe(orders);
  });

  it("renders udt spellings in the PDF and drops the table-title rule", () => {
    const orders = table({ name: "orders", columns: [column({ name: "id", data_type: "bigint" })] });
    const layout = applyTemplate("compact", { title: "shop", introduction: "intro", detailedIntroduction: "detail", leftFooter: "shop" });
    const pdf = pdfText(buildDataDictionaryPdf(displayDictionaryTables([orders], "postgres"), labels, layout));

    expect(textAt(pdf, "int8")).toBeGreaterThan(-1);
    expect(textAt(pdf, "bigint")).toBe(-1);
    // `1.4 w` is the table-title rule stroke; the compact template has no
    // contents/introduction heading left to draw one.
    expect(pdf).not.toContain("1.4 w");
  });
});
