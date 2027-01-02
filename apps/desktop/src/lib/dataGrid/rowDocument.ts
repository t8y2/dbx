import { parseDocument } from "yaml";
import { buildStaticHtmlPreview } from "@/lib/common/safeHtmlPreview";
import { applyColumnFormatter } from "./columnFormatter";

import { maxDocumentRows, type RowDocumentSource } from "./rowDocumentSelection";

export const maxTemplateLength = 64 * 1024;
const maxDocumentLength = 512 * 1024;
const allowedElements = new Set("article section main header footer h1 h2 h3 h4 h5 h6 div span p b i strong em small br hr pre code blockquote ul ol li dl dt dd table thead tbody tfoot tr th td caption style".split(" "));
const allowedAttributes = new Set(["class", "style", "colspan", "rowspan"]);
const variable = /\{\{\s*([\p{L}\p{N}_]+)\s*\}\}/gu;

export function defaultRowTemplate(columns: string[]) {
  const fields: Record<string, { column: string }> = {};
  const parts = columns.slice(0, 8).map((column, index) => {
    const key = "v" + (index + 1);
    fields[key] = { column };
    return `<p>{{${key}}}</p>`;
  });
  return JSON.stringify({ fields, html: `<style>article{margin:1rem;padding:1rem;border:1px solid #ddd;border-radius:8px}p{margin:.4rem 0}</style><article>${parts.join("")}</article>` }, null, 2);
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function fieldText(value: unknown, key: "default" | "replace") {
  if (typeof value === "string" || typeof value === "boolean" || typeof value === "bigint" || (typeof value === "number" && Number.isFinite(value))) return String(value);
  throw new Error(key);
}

function bindField(config: unknown, columns: string[]) {
  if (!record(config) || typeof config.column !== "string") throw new Error("fields");
  const index = columns.indexOf(config.column);
  if (index < 0 || columns.lastIndexOf(config.column) !== index) throw new Error("column");
  const { format, replace } = config;
  const fallback = config.default === undefined ? "" : fieldText(config.default, "default");
  if (format !== undefined && format !== "date" && format !== "number") throw new Error("format");
  if (replace !== undefined && (!Array.isArray(replace) || replace.length !== 2)) throw new Error("replace");
  const from = replace === undefined ? undefined : fieldText(replace[0], "replace");
  const to = replace === undefined ? "" : fieldText(replace[1], "replace");
  if (from === "") throw new Error("replace");
  return (row: RowDocumentSource["rows"][number]) => {
    const value = row[index];
    if (value === undefined) throw new Error("column");
    if (value === null) return fallback;
    if (value.length > maxDocumentLength) throw new Error("size");
    let text = value;
    if (format === "date") text = applyColumnFormatter(text, { kind: "datetime", unit: "auto", pattern: "YYYY-MM-DD", timezone: undefined });
    if (format === "number") text = applyColumnFormatter(text, { kind: "number", useGrouping: true });
    if (from && text.includes(from)) {
      const parts = text.split(from);
      if (text.length + (parts.length - 1) * (to.length - from.length) > maxDocumentLength) throw new Error("size");
      text = parts.join(to);
    }
    return text;
  };
}

export function buildRowDocument(source: string, data: RowDocumentSource): string {
  if (!source.trim() || source.length > maxTemplateLength || !data.rows.length || data.rows.length > maxDocumentRows) throw new Error("size");
  // 模板中的整数可能是超出安全整数范围的编号，转换为展示文本前保留原精度。
  const doc = parseDocument(source, { intAsBigInt: true });
  if (doc.errors.length || doc.warnings.length) throw new Error("template");
  const spec: unknown = doc.toJS({ maxAliasCount: 0 });
  if (!record(spec) || !record(spec.fields) || typeof spec.html !== "string" || !spec.html.trim()) throw new Error("template");
  const fields = new Map(Object.entries(spec.fields).map(([name, config]) => [name, bindField(config, data.columns)]));
  // 只替换静态模板的文本节点，数据库值不参与标签、属性、样式或二次模板解析。
  const template = document.createElement("template");
  template.innerHTML = spec.html;
  for (const node of template.content.querySelectorAll("*")) {
    if (!allowedElements.has(node.localName)) throw new Error("HTML");
    if (node.localName === "style" && node.textContent?.includes("{{")) throw new Error("CSS");
    for (const attr of node.attributes) if (!allowedAttributes.has(attr.name) || attr.value.includes("{{")) throw new Error("HTML");
  }
  const walker = document.createTreeWalker(template.content, NodeFilter.SHOW_TEXT);
  const slots: { node: Node; text: string }[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.textContent ?? "";
    if (!text.includes("{{")) continue;
    if (text.replace(variable, "").includes("{{")) throw new Error("field");
    slots.push({ node, text });
  }
  if (!slots.length) throw new Error("field");
  let html = "";
  for (const row of data.rows) {
    let remaining = maxDocumentLength - html.length;
    for (const { node, text } of slots) {
      node.textContent = text.replace(variable, (_, key: string) => {
        const field = fields.get(key);
        if (!field) throw new Error("field");
        const value = field(row);
        remaining -= value.length;
        if (remaining < 0) throw new Error("size");
        return value;
      });
    }
    html += template.innerHTML;
    if (html.length > maxDocumentLength) throw new Error("size");
  }
  return buildStaticHtmlPreview(html);
}
