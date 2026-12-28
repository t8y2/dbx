import { isJsonTreeContainer, parseJsonPointer } from "@/lib/common/jsonTree";
import { mongoExtendedJsonValueType, parseMongoDocumentInputValue } from "@/lib/mongo/mongoDocumentValues";

export type MongoTreeEditErrorCode = "root-locked" | "empty-key" | "invalid-key" | "duplicate-key" | "id-key-locked" | "wrapper-key-locked" | "array-index-locked" | "container-value-locked" | "invalid-value";

export type MongoTreeEditResult = { ok: true; document: Record<string, unknown> } | { ok: false; code: MongoTreeEditErrorCode; field?: string };

export function getMongoValueAtPath(root: unknown, segments: readonly string[]): unknown {
  let current = root;
  for (const segment of segments) {
    if (Array.isArray(current)) {
      const index = Number(segment);
      if (!Number.isInteger(index) || index < 0 || index >= current.length) return undefined;
      current = current[index];
    } else if (current && typeof current === "object") {
      current = (current as Record<string, unknown>)[segment];
    } else {
      return undefined;
    }
  }
  return current;
}

export function canEditMongoTreeKey(document: unknown, path: string): boolean {
  const segments = parseJsonPointer(path);
  if (segments.length === 0) return false;
  const parent = getMongoValueAtPath(document, segments.slice(0, -1));
  if (!parent || typeof parent !== "object" || Array.isArray(parent)) return false;
  if (mongoExtendedJsonValueType(parent) !== undefined) return false;
  return !(segments.length === 1 && segments[0] === "_id");
}

export function canEditMongoTreeValue(document: unknown, path: string): boolean {
  const segments = parseJsonPointer(path);
  if (segments.length === 0) return false;
  if (segments.length === 1 && segments[0] === "_id") return false;
  const parent = getMongoValueAtPath(document, segments.slice(0, -1));
  if (parent && typeof parent === "object" && !Array.isArray(parent) && mongoExtendedJsonValueType(parent) !== undefined) return false;
  const key = segments[segments.length - 1] ?? "";
  const existing = Array.isArray(parent) ? parent[Number(key)] : parent && typeof parent === "object" ? (parent as Record<string, unknown>)[key] : undefined;
  // BSON wrappers such as {$date} and {$oid} edit as their Extended JSON text; plain containers stay collapsed.
  return existing !== undefined && (!isJsonTreeContainer(existing) || mongoExtendedJsonValueType(existing) !== undefined);
}

function setOwnField(object: Record<string, unknown>, key: string, value: unknown) {
  // Plain assignment would trigger the prototype setter for a field named `__proto__`.
  Object.defineProperty(object, key, { value, enumerable: true, writable: true, configurable: true });
}

function parseMongoTreeScalarInput(text: string, original: unknown): unknown {
  if (typeof original === "string") {
    const trimmed = text.trim();
    if (trimmed.startsWith('"')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (typeof parsed === "string") return parsed;
      } catch {
        // Fall through to the raw text; an unquoted string stays a string.
      }
    }
    return text;
  }
  return parseMongoDocumentInputValue(text);
}

export function applyMongoTreeEdit(document: Record<string, unknown>, path: string, part: "key" | "value", text: string): MongoTreeEditResult {
  const segments = parseJsonPointer(path);
  if (segments.length === 0) return { ok: false, code: "root-locked" };

  if (part === "value") {
    if (!canEditMongoTreeValue(document, path)) return { ok: false, code: "container-value-locked" };
    const parentSegments = segments.slice(0, -1);
    const parent = getMongoValueAtPath(document, parentSegments);
    const key = segments[segments.length - 1] ?? "";
    const original = Array.isArray(parent) ? parent[Number(key)] : parent && typeof parent === "object" ? (parent as Record<string, unknown>)[key] : undefined;
    const parsed = parseMongoTreeScalarInput(text, original);
    if (mongoExtendedJsonValueType(original) !== undefined && mongoExtendedJsonValueType(parsed) === undefined) {
      return { ok: false, code: "invalid-value" };
    }
    if (Array.isArray(parent)) {
      parent[Number(key)] = parsed;
    } else if (parent && typeof parent === "object") {
      setOwnField(parent as Record<string, unknown>, key, parsed);
    } else {
      return { ok: false, code: "root-locked" };
    }
    return { ok: true, document };
  }

  const parentSegments = segments.slice(0, -1);
  const parent = parentSegments.length === 0 ? document : getMongoValueAtPath(document, parentSegments);
  if (!parent || typeof parent !== "object" || Array.isArray(parent)) return { ok: false, code: "array-index-locked" };
  if (mongoExtendedJsonValueType(parent) !== undefined) return { ok: false, code: "wrapper-key-locked" };
  const oldKey = segments[segments.length - 1] ?? "";
  if (parentSegments.length === 0 && oldKey === "_id") return { ok: false, code: "id-key-locked" };

  const nextKey = text.trim();
  if (!nextKey) return { ok: false, code: "empty-key" };
  if (nextKey.includes(".") || nextKey.includes("\0")) return { ok: false, code: "invalid-key" };
  if (nextKey === oldKey) return { ok: true, document };

  const parentObject = parent as Record<string, unknown>;
  if (Object.prototype.hasOwnProperty.call(parentObject, nextKey)) return { ok: false, code: "duplicate-key", field: nextKey };

  const entries = Object.entries(parentObject);
  for (const key of Object.keys(parentObject)) delete parentObject[key];
  for (const [key, value] of entries) setOwnField(parentObject, key === oldKey ? nextKey : key, value);
  return { ok: true, document };
}
