// What the web client makes of a document as its user writes it: the fields of the field
// editor and the JSON of the dialogs, for mongo_script.rs. See build-mongo.mjs.
import type { DocumentStoreKind } from "@/lib/app/documentStoreProvider";
import { isDocumentStoreIdentityField, parseDocumentStoreInputValue, parseDocumentStoreJsonDocument, stringifyDocumentStoreValue } from "@/lib/app/documentJsonValues";
import { isLosslessJsonNumber } from "@/lib/common/safeJsonFormat";
import { formatInsertJson, parseInsertJsonDocuments } from "@/lib/dataGrid/insertJsonDocument";
import { formatMongoPageJson, mongoDocumentDisplayValue, mongoDocumentRelaxedExtendedJson } from "@/lib/mongo/mongoDocumentValues";
import { complaint } from "./mongo-complaints";

type Kind = DocumentStoreKind;

/** A field as it is edited. The name of one that is fixed stays. */
interface Field {
  name: string;
  kind: "value" | "object" | "array";
  text: string;
  fixed: boolean;
  fields: Field[];
}

function field(name: string, value: unknown, fixed: boolean, kind: Kind): Field {
  const made: Field = { name, kind: "value", text: "", fixed, fields: [] };
  if (isLosslessJsonNumber(value)) return { ...made, text: value.raw };
  if (Array.isArray(value)) return { ...made, kind: "array", fields: value.map((item, index) => field(String(index), item, true, kind)) };
  if (value && typeof value === "object") return { ...made, kind: "object", fields: Object.entries(value).map(([name, item]) => field(name, item, false, kind)) };
  return { ...made, text: written(value, kind) };
}

function written(value: unknown, kind: Kind): string {
  const shown = mongoDocumentDisplayValue(value);
  if (shown === undefined) return "";
  if (typeof shown === "string") return JSON.stringify(shown);
  return typeof shown === "object" ? stringifyDocumentStoreValue(shown, kind, 2) : String(shown);
}

/** The fields of a document that is JSON. */
export function documentFields({ text, kind }: { text: string; kind: Kind }): Field[] {
  const parsed = parseDocumentStoreJsonDocument(text, kind);
  if (!parsed.ok) throw new Error(complaint(parsed));
  return Object.entries(parsed.document).map(([name, value]) => field(name, value, isDocumentStoreIdentityField(kind, name), kind));
}

/** The JSON of fields. One without a name is left out. */
export function fieldsDocument({ fields, kind }: { fields: Field[]; kind: Kind }): string {
  return stringifyDocumentStoreValue(object(fields, kind), kind, 2);
}

function object(fields: Field[], kind: Kind): Record<string, unknown> {
  const document: Record<string, unknown> = {};
  for (const one of fields) {
    const name = one.name.trim();
    if (!name) continue;
    if (Object.hasOwn(document, name)) throw new Error(`Duplicate field name: ${name}`);
    document[name] = value(one, kind);
  }
  return document;
}

function value(one: Field, kind: Kind): unknown {
  if (one.kind === "array") return one.fields.map((item) => value(item, kind));
  return one.kind === "object" ? object(one.fields, kind) : parseDocumentStoreInputValue(one.text, kind);
}

/** How many documents a text has, or why it has none. */
export function checkDocuments({ text }: { text: string }) {
  const read = parseInsertJsonDocuments(text);
  return read.ok ? { count: read.documents.length, list: text.trim().startsWith("[") } : { error: read.error };
}

/** The text laid out, or null when it is no JSON. */
export const layDocuments = ({ text }: { text: string }) => formatInsertJson(text);

/** Documents as JSON that says what type a value has where JSON has none for it. */
export function relaxedDocuments({ documents, page }: { documents: Record<string, unknown>[]; page: boolean }): string {
  const relaxed = documents.map((document) => mongoDocumentRelaxedExtendedJson(document));
  return page ? formatMongoPageJson(relaxed) : JSON.stringify(relaxed[0], null, 2);
}
