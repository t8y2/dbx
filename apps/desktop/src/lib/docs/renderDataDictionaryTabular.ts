import { buildXlsxWorkbookMulti } from "@/lib/export/xlsxExport";
import { escapeTextContentHtml } from "@/lib/common/textContentSearch";
import { columnComment, qualifiedObjectName, typeLabel, type DataDictionaryLabels, type DictionaryTable } from "./dataDictionary";
import type { DictionaryCatalogKind, DictionaryCatalogObject } from "./dataDictionaryHtmlCatalog";
import { renderDataDictionaryWord, type DictionaryDocumentObject, type DictionarySection } from "./renderDataDictionaryWord";

export interface DictionaryTabularLabels extends DataDictionaryLabels {
  object: string;
  warnings: string;
}

export interface DictionaryHtmlOptions {
  lang: string;
  backToContents: string;
  catalogLabels: Record<DictionaryCatalogKind, string>;
  catalog: DictionaryCatalogObject[];
  showTriggerCount: boolean;
  showRoutineCount: boolean;
}

function objectType(table: DictionaryTable, labels: DataDictionaryLabels): string {
  if (table.kind === "VIEW") return labels.kindView;
  if (table.kind === "MATERIALIZED_VIEW") return labels.kindMaterializedView;
  return labels.kindTable;
}

function columnSection(table: DictionaryTable, labels: DataDictionaryLabels): DictionarySection {
  return {
    title: labels.column,
    columns: [labels.column, labels.type, labels.nullable, labels.primaryKey, labels.defaultValue, labels.extra, labels.comment],
    rows: table.columns.map((column) => [column.name, typeLabel(column), column.is_nullable ? labels.yes : labels.no, column.is_primary_key ? labels.yes : labels.no, column.column_default ?? "", column.extra ?? "", columnComment(table, column)]),
  };
}

function indexSection(table: DictionaryTable, labels: DataDictionaryLabels): DictionarySection {
  return {
    title: labels.indexesHeading,
    columns: [labels.indexName, labels.indexColumns, labels.indexType, labels.unique, labels.primaryKey, labels.comment],
    rows: table.indexes.map((index) => [index.name, index.columns.join(", "), index.index_type ?? "", index.is_unique ? labels.yes : labels.no, index.is_primary ? labels.yes : labels.no, index.comment ?? ""]),
  };
}

function foreignKeySection(table: DictionaryTable, labels: DataDictionaryLabels): DictionarySection {
  return {
    title: labels.foreignKeysHeading,
    columns: [labels.constraintName, labels.column, labels.refSchema, labels.refTable, labels.refColumn, labels.onUpdate, labels.onDelete],
    rows: table.foreignKeys.map((key) => [key.name, key.column, key.ref_schema ?? "", key.ref_table, key.ref_column, key.on_update ?? "", key.on_delete ?? ""]),
  };
}

function markdownText(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replace(/[\\`*_[\]()#!+|~-]/g, "\\$&")
    .replace(/\b(?:https?:|www\.)/gi, (prefix) => prefix.replace(":", "&#58;").replace(".", "&#46;"))
    .replace(/\r\n?|\n/g, "<br>");
}

function markdownTable({ columns, rows }: DictionarySection): string {
  const line = (values: string[]) => "| " + values.map(markdownText).join(" | ") + " |";
  return [line(columns), "| " + columns.map(() => "---").join(" | ") + " |", ...rows.map(line)].join("\n");
}

function htmlTable({ title, columns, rows }: DictionarySection): string {
  const row = (cells: string[], tag: "td" | "th") => `<tr>${cells.map((cell) => `<${tag}${tag === "th" ? ' scope="col"' : ""}>${escapeTextContentHtml(cell)}</${tag}>`).join("")}</tr>`;
  return `<div class="table-wrap"><table><caption>${escapeTextContentHtml(title)}</caption><thead>${row(columns, "th")}</thead><tbody>${rows.map((cells) => row(cells, "td")).join("")}</tbody></table></div>`;
}

function dictionaryHtml(objects: DictionaryDocumentObject[], labels: DictionaryTabularLabels, title: string, warnings: string[], options: DictionaryHtmlOptions): string {
  const text = escapeTextContentHtml;
  const entries = [...objects, ...options.catalog.map((item) => ({ name: item.name, kind: options.catalogLabels[item.kind], note: [item.details, item.note].filter(Boolean).join("\n"), sections: [] }))];
  const groups = new Map<string, number[]>();
  for (const label of [labels.kindTable, labels.kindView, labels.kindMaterializedView, ...Object.values(options.catalogLabels)]) groups.set(label, []);
  entries.forEach((entry, index) => {
    const group = groups.get(entry.kind) ?? [];
    if (!groups.has(entry.kind)) groups.set(entry.kind, group);
    group.push(index);
  });
  // Anchor IDs are generated rather than interpolated from schema or object names.
  const toc = Array.from(groups, ([label, indexes]) => {
    const isRoutine = label === options.catalogLabels.PROCEDURE || label === options.catalogLabels.FUNCTION;
    const showCount = label === options.catalogLabels.TRIGGER ? options.showTriggerCount : !isRoutine || options.showRoutineCount;
    if (!showCount && !indexes.length) return "";
    const count = showCount ? ` <span>${indexes.length}</span>` : "";
    const links = indexes.map((index) => `<li><a href="#object-${index}">${text(entries[index]!.name)}</a></li>`).join("");
    return `<section class="group"><h3>${text(label)}${count}</h3>${links ? `<ul>${links}</ul>` : ""}</section>`;
  }).join("");
  return `<!doctype html>
<html lang="${options.lang.replace(/[^a-zA-Z0-9-]/g, "") || "en"}">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>${text(title)}</title>
<style>
  :root{color-scheme:light dark;font-family:system-ui,sans-serif;line-height:1.5}
  body{max-width:76rem;margin:0 auto;padding:2rem 1.25rem;color:CanvasText;background:Canvas}
  h1,h2,h3,a,td,th{overflow-wrap:anywhere}
  h1{margin:0 0 1.5rem;font-size:1.9rem}h2{margin:0 0 .75rem;font-size:1.25rem}
  h3{margin:0;font-size:1rem}a{color:LinkText}
  .groups{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,15rem),1fr));gap:.75rem}
  .group{padding:.75rem 1rem;border:1px solid GrayText;border-radius:6px}
  .group span{margin-inline-start:.5rem;color:GrayText;font-weight:normal}
  .group ul{padding-inline-start:1.2rem;margin:.5rem 0 0}article{border-top:1px solid GrayText;margin-top:1.5rem;padding-top:1rem}
  article:target h2{color:LinkText}article header{display:flex;justify-content:space-between;align-items:baseline;flex-wrap:wrap;gap:.5rem}
  .note,td{white-space:pre-wrap}.table-wrap{overflow:auto;margin-block:.75rem}table{width:100%;border-collapse:collapse;font-size:.9rem}
  caption{text-align:start;font-weight:bold;padding-block:.25rem}th,td{padding:.4rem .65rem;border:1px solid GrayText;vertical-align:top;text-align:start}
  th{background:color-mix(in srgb, CanvasText 8%, Canvas)}.kind{display:block;font-size:.85rem;color:GrayText}
</style>
<body>
<main>
<h1>${text(title)}</h1>
<nav id="contents" aria-labelledby="contents-title"><h2 id="contents-title">${text(labels.contentsHeading)}</h2><div class="groups">${toc}</div></nav>
${warnings.length ? `<section><h2>${text(labels.warnings)}</h2><ul>${warnings.map((warning) => `<li>${text(warning)}</li>`).join("")}</ul></section>` : ""}
${entries
  .map(
    (entry, index) =>
      `<article id="object-${index}"><header><h2><span class="kind">${text(entry.kind)}</span>${text(entry.name)}</h2><a href="#contents">${text(options.backToContents)}</a></header>${entry.note ? `<p class="note">${text(entry.note)}</p>` : ""}${entry.sections
        .filter((section) => section.rows.length)
        .map(htmlTable)
        .join("")}</article>`,
  )
  .join("\n")}
</main>
</body>
</html>
`;
}

type DictionaryTabularOptions = { title: string; includeIndexesAndForeignKeys: boolean; warnings: string[] };

export function renderDataDictionaryTabular(
  ...args: [format: "docx" | "md" | "xlsx", tables: DictionaryTable[], labels: DictionaryTabularLabels, options: DictionaryTabularOptions] | [format: "html", tables: DictionaryTable[], labels: DictionaryTabularLabels, options: DictionaryTabularOptions & { html: DictionaryHtmlOptions }]
): Uint8Array {
  const [format, tables, labels, options] = args;
  const buildSections = options.includeIndexesAndForeignKeys ? [columnSection, indexSection, foreignKeySection] : [columnSection];
  const objects: DictionaryDocumentObject[] = tables.map((table) => ({
    name: qualifiedObjectName(table),
    kind: objectType(table, labels),
    note: table.note ?? "",
    sections: buildSections.map((build) => build(table, labels)),
  }));
  if (format === "html") return new TextEncoder().encode(dictionaryHtml(objects, labels, options.title, options.warnings, options.html));
  if (format === "docx") return renderDataDictionaryWord(objects, options.title, labels.warnings, options.warnings);
  if (format === "xlsx") {
    const sheets = [
      {
        sheetName: labels.object,
        columns: [labels.object, labels.type, labels.comment],
        rows: objects.map((object) => [object.name, object.kind, object.note]),
      },
    ];
    buildSections.forEach((_, index) => {
      const first = objects[0]?.sections[index];
      if (!first) return;
      const rows = objects.flatMap((object) => (object.sections[index]?.rows ?? []).map((row) => [object.name, ...row]));
      if (rows.length || index === 0) sheets.push({ sheetName: first.title, columns: [labels.object, ...first.columns], rows });
    });
    if (options.warnings.length) {
      sheets.push({ sheetName: labels.warnings, columns: [labels.warnings], rows: options.warnings.map((warning) => [warning]) });
    }
    return buildXlsxWorkbookMulti(sheets);
  }

  const documents = ["# " + markdownText(options.title)];
  if (options.warnings.length) {
    documents.push("## " + markdownText(labels.warnings), ...options.warnings.map((warning) => "- " + markdownText(warning)));
  }
  for (const object of objects) {
    documents.push("## " + markdownText(object.kind + ": " + object.name));
    if (object.note) documents.push(markdownText(object.note));
    for (const section of object.sections) {
      if (section.rows.length) documents.push("### " + markdownText(section.title), markdownTable(section));
    }
  }
  return new TextEncoder().encode(documents.join("\n\n") + "\n");
}
