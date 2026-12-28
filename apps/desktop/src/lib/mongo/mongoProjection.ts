export type MongoProjectionSelection = {
  /** "include" keeps only selected paths; "exclude" hides selected paths. */
  mode: "include" | "exclude";
  fields: string[];
  /** Whether `_id` stays in the result. Always true unless explicitly excluded. */
  includeId: boolean;
};

const PROJECTION_VALUE_TO_MODE = new Map<string, MongoProjectionSelection["mode"]>([
  ["1", "include"],
  ["0", "exclude"],
]);

export function parseMongoProjectionSelection(projection: Record<string, unknown>): MongoProjectionSelection | null {
  const fields: string[] = [];
  let mode: MongoProjectionSelection["mode"] | undefined;
  let includeId = true;
  for (const [field, rawValue] of Object.entries(projection)) {
    const nextMode = PROJECTION_VALUE_TO_MODE.get(String(rawValue));
    if (!nextMode) return null;
    if (field === "_id") {
      includeId = nextMode === "include";
      continue;
    }
    if (mode !== undefined && mode !== nextMode) return null;
    mode = nextMode;
    fields.push(field);
  }
  if (mode === undefined) {
    // `{ _id: 0 }` alone still keeps every other field; the next checked field
    // must be an include, not silently turn the projection into an exclusion.
    if (!includeId) return { mode: "include", fields: [], includeId: false };
    return null;
  }
  return { mode, fields, includeId };
}

function setProjectionField(projection: Record<string, 0 | 1>, field: string, value: 0 | 1) {
  // Plain assignment would drop a field literally named `__proto__`.
  Object.defineProperty(projection, field, { value, enumerable: true, writable: true, configurable: true });
}

export function buildMongoProjectionSelection(selection: MongoProjectionSelection): Record<string, 0 | 1> {
  const fields = [...new Set(selection.fields)].filter(Boolean);
  const projection: Record<string, 0 | 1> = {};
  if (selection.mode === "exclude") {
    for (const field of fields) setProjectionField(projection, field, 0);
    if (!selection.includeId) setProjectionField(projection, "_id", 0);
    return projection;
  }
  for (const field of fields) setProjectionField(projection, field, 1);
  if (!selection.includeId) setProjectionField(projection, "_id", 0);
  return projection;
}

export function toggleMongoProjectionField(selection: MongoProjectionSelection | null, field: string, checked: boolean): MongoProjectionSelection {
  const current = selection ?? { mode: "include", fields: [], includeId: true };
  if (field === "_id") return { ...current, includeId: checked };
  const fields = new Set(current.fields);
  if (checked) fields.add(field);
  else fields.delete(field);
  return { ...current, fields: [...fields] };
}

export function setMongoProjectionMode(selection: MongoProjectionSelection | null, mode: MongoProjectionSelection["mode"]): MongoProjectionSelection {
  return { ...(selection ?? { fields: [], includeId: true }), mode };
}
