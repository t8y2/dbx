// What is wrong with the text of a document, in the words of the web client.
import type { ParseDocumentStoreJsonDocumentResult } from "@/lib/app/documentJsonValues";

const COMPLAINTS = {
  empty: "Invalid JSON",
  invalid: "Invalid JSON",
  "not-object": "Document JSON must be an object",
  "unsupported-number": "JSON contains a number outside MongoDB int64 range",
};

export const complaint = (result: Exclude<ParseDocumentStoreJsonDocumentResult, { ok: true }>) => (result.error === "duplicate-key" ? `Duplicate JSON key: ${result.field}` : COMPLAINTS[result.error]);
