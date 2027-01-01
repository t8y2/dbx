import { computed, shallowRef } from "vue";
import type { TreeNode } from "@/types/database";

const storageKey = "dbx-sidebar-database-aliases";
const aliases = shallowRef<Record<string, string>>();

// A table index has no column nodes. Group saved notes once per alias
// change so searching unloaded tables does not walk every note per row.
const tableNotes = computed(() => {
  const notes = new Map<string, string[]>();
  for (const [key, note] of Object.entries(aliases.value ?? {})) {
    let parts;
    try {
      parts = JSON.parse(key);
    } catch {
      continue;
    }
    if (!Array.isArray(parts) || parts.length !== 8 || (parts[5] !== "table" && parts[5] !== "column")) continue;
    const id = JSON.stringify([...parts.slice(0, 5), parts[6]]);
    const saved = notes.get(id);
    if (saved) saved.push(note);
    else notes.set(id, [note]);
  }
  return notes;
});

export function sidebarTableNotes(scope: Pick<TreeNode, "connectionId" | "catalog" | "database" | "schema" | "linkedServer"> & { path?: readonly Pick<TreeNode, "linkedServer">[] }, table: string, schema?: string | null): string[] | undefined {
  if (!tableNotes.value.size || !scope.connectionId || scope.database == null) return;
  return tableNotes.value.get(JSON.stringify([scope.connectionId, scope.catalog ?? "", scope.database, schema ?? scope.schema ?? "", scope.linkedServer ?? scope.path?.find((entry) => entry.linkedServer)?.linkedServer ?? "", table]));
}

export function sidebarDatabaseAliasKey(node: TreeNode): string | undefined {
  if (!node.connectionId) return;
  if (node.type === "table" || node.type === "column") {
    const table = node.tableName ?? (node.type === "table" ? node.label : undefined);
    const column = node.type === "column" && node.meta && "name" in node.meta ? node.meta.name : undefined;
    if (node.database == null || !table || (node.type === "column" && !column)) return;
    // Keep the original database/schema keys intact. Use real identifiers
    // rather than mutable labels (e.g. a column label includes its type).
    return JSON.stringify([node.connectionId, node.catalog ?? "", node.database, node.schema ?? "", node.linkedServer ?? "", node.type, table, column]);
  }
  if (node.type !== "database" && node.type !== "schema") return;
  if (node.type === "database" ? !node.database : !node.schema) return;
  return JSON.stringify([node.connectionId, node.catalog ?? "", node.database ?? "", node.type === "schema" ? node.schema : null]);
}

function readAliases(): Record<string, string> {
  const saved = JSON.parse(localStorage.getItem(storageKey) || "{}");
  if (!saved || typeof saved !== "object" || Array.isArray(saved)) return {};
  return Object.fromEntries(Object.entries(saved).filter((entry): entry is [string, string] => typeof entry[1] === "string" && !!entry[1].trim()));
}

export function refreshSidebarDatabaseAliases(event?: StorageEvent) {
  if (event?.key && event.key !== storageKey) return;
  try {
    const saved = readAliases();
    aliases.value = Object.keys(saved).length ? saved : undefined;
  } catch {
    aliases.value = undefined;
  }
}

export function sidebarDatabaseAlias(node: TreeNode): string | undefined {
  const current = aliases.value;
  if (!current) return;
  const key = sidebarDatabaseAliasKey(node);
  return key ? current[key] : undefined;
}

export function saveSidebarDatabaseAlias(key: string, value: string) {
  // Re-read before updating so an edit in another window is not lost.
  const next = readAliases();
  const alias = value.trim();
  if (alias) next[key] = alias;
  else delete next[key];
  if (Object.keys(next).length) localStorage.setItem(storageKey, JSON.stringify(next));
  else localStorage.removeItem(storageKey);
  aliases.value = Object.keys(next).length ? next : undefined;
}
