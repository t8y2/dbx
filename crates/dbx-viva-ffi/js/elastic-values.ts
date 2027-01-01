// The documents of the stores that send them as texts, with numbers of any length.
import { parseJsonPreservingLargeNumbers } from "@/lib/common/safeJsonFormat";
import type { MongoInputValue } from "@/lib/mongo/mongoDocumentValues";

export type Document = Record<string, unknown>;
/** A cell from the grid. `$null` is a field that is null, and null is no field. */
export type Input = MongoInputValue | { $null: true };

export function readDocument(text: string): Document {
  const value = parseJsonPreservingLargeNumbers(text);
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Document) : {};
}

export const plain = (value: Input): MongoInputValue => (value !== null && typeof value === "object" && "$null" in value ? null : (value as MongoInputValue));
