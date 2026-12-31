// How the grid shows a value of a document.
import { MONGO_DOCUMENT_GRID_NULL, mongoDocumentGridDisplayText, mongoDocumentGridEditorText, type MongoInputValue } from "@/lib/mongo/mongoDocumentValues";

/** A cell with the text its editor starts with, and what it shows when that is another. */
export type Cell = null | number | boolean | string | { text: string; shown?: string; json?: boolean };

/** The cell of a value as the web client's grid keeps it, and of the value it was made from. */
export function shownCell(value: MongoInputValue, raw: unknown): Cell {
  if (value === null || value === MONGO_DOCUMENT_GRID_NULL) return null;
  const text = mongoDocumentGridEditorText(value);
  // The web client's grid shows a date as it is written, too, until its column has a format.
  const shown = text?.startsWith("ISODate(") ? text : mongoDocumentGridDisplayText(value);
  if (text !== undefined || shown !== undefined) return { text: text ?? String(value), shown, json: text !== undefined && typeof raw === "object" };
  return value as Cell;
}
