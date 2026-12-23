import { strToU8, zipSync } from "fflate";

export interface DictionarySection {
  title: string;
  columns: string[];
  rows: string[][];
}

export interface DictionaryDocumentObject {
  name: string;
  kind: string;
  note: string;
  sections: DictionarySection[];
}

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const CONTENT_TYPES =
  '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>';
const RELATIONSHIPS = '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>';

function paragraph(text: string, heading?: { size: number; level: number }, bold = false): string {
  // Escape metadata as text and remove code points that XML 1.0 cannot store.
  const escaped = text
    .replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  const lines = escaped.split(/\r\n?|\n/).map((line) => `<w:t xml:space="preserve">${line}</w:t>`);
  const properties = heading ? `<w:pPr><w:keepNext/><w:outlineLvl w:val="${heading.level}"/></w:pPr>` : "";
  const runProperties = heading ? `<w:rPr><w:b/><w:sz w:val="${heading.size}"/></w:rPr>` : bold ? "<w:rPr><w:b/></w:rPr>" : "";
  return `<w:p>${properties}<w:r>${runProperties}${lines.join("<w:br/>")}</w:r></w:p>`;
}

function table(section: DictionarySection): string {
  const heading = section.columns.map((value) => `<w:tc>${paragraph(value, undefined, true)}</w:tc>`).join("");
  const rows = section.rows.map((row) => `<w:tr>${row.map((value) => `<w:tc>${paragraph(value)}</w:tc>`).join("")}</w:tr>`).join("");
  const borders = ["top", "left", "bottom", "right", "insideH", "insideV"].map((edge) => `<w:${edge} w:val="single" w:sz="4" w:color="BFBFBF"/>`).join("");
  const grid = section.columns.map(() => "<w:gridCol/>").join("");
  return `<w:tbl><w:tblPr><w:tblW w:w="5000" w:type="pct"/><w:tblBorders>${borders}</w:tblBorders></w:tblPr><w:tblGrid>${grid}</w:tblGrid><w:tr><w:trPr><w:tblHeader/></w:trPr>${heading}</w:tr>${rows}</w:tbl>`;
}

export function renderDataDictionaryWord(objects: DictionaryDocumentObject[], title: string, warningsLabel: string, warnings: string[]): Uint8Array {
  const body = [paragraph(title, { size: 36, level: 0 })];
  if (warnings.length) {
    body.push(paragraph(warningsLabel, { size: 28, level: 1 }));
    for (const warning of warnings) body.push(paragraph(warning));
  }
  for (const object of objects) {
    body.push(paragraph(`${object.kind}: ${object.name}`, { size: 28, level: 1 }));
    if (object.note) body.push(paragraph(object.note));
    for (const section of object.sections) {
      if (section.rows.length) body.push(paragraph(section.title, { size: 24, level: 2 }), table(section));
    }
  }
  const document = `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body.join("")}</w:body></w:document>`;
  return zipSync({
    "[Content_Types].xml": strToU8(XML + CONTENT_TYPES),
    "_rels/.rels": strToU8(XML + RELATIONSHIPS),
    "word/document.xml": strToU8(XML + document),
  });
}
