import { shallowRef } from "vue";
import type { TreeNode } from "@/types/database";

const storageKey = "dbx-sidebar-database-aliases";
const aliases = shallowRef<Record<string, string>>();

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
