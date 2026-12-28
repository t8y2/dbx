import { shallowRef } from "vue";
import type { TreeNode } from "@/types/database";

const storageKey = "dbx-sidebar-database-aliases";
const aliases = shallowRef<Record<string, string>>({});

export function sidebarDatabaseAliasKey(node: TreeNode): string | undefined {
  if (!node.connectionId || (node.type !== "database" && node.type !== "schema")) return;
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
    aliases.value = readAliases();
  } catch {
    aliases.value = {};
  }
}

export function sidebarDatabaseAlias(node: TreeNode): string | undefined {
  const key = sidebarDatabaseAliasKey(node);
  return key ? aliases.value[key] : undefined;
}

export function sidebarScopeAliasTargets(node: TreeNode): TreeNode[] {
  const selection = node.relationalNavigationSelection;
  if (node.type !== "relational-scope" || !selection || node.relationalNavigationContainer?.linkedServer) return [];
  return (node.relationalNavigationRanges ?? []).filter((range, index) => (selection.kind === "all" || node.relationalNavigationOptions?.[index] === selection.name) && sidebarDatabaseAliasKey(range));
}

export function sidebarScopeOptionLabel(name: string, range?: TreeNode): string {
  return [name, range && sidebarDatabaseAlias(range), range?.comment?.trim()].filter(Boolean).join(" · ");
}

export function saveSidebarDatabaseAlias(key: string, value: string) {
  // Re-read before updating so an edit in another window is not lost.
  const next = readAliases();
  const alias = value.trim();
  if (alias) next[key] = alias;
  else delete next[key];
  if (Object.keys(next).length) localStorage.setItem(storageKey, JSON.stringify(next));
  else localStorage.removeItem(storageKey);
  aliases.value = next;
}
