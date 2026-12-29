import type { ConnectionConfig, TreeNode } from "@/types/database";
import { iotdbSqlDialect } from "@/lib/database/iotdbDialect";
type Config = Pick<ConnectionConfig, "db_type" | "url_params" | "connection_string">;

export function iotdbDevicePath(name: string): string[] {
  const parts: string[] = [];
  let from = 0,
    quoted = false;
  for (let i = 0; i < name.length; i++) {
    if (name[i] === "`") {
      if (quoted && name[i + 1] === "`") i++;
      else quoted = !quoted;
    } else if (name[i] === "." && !quoted) {
      if (i === from) return [name];
      parts.push(name.slice(from, i));
      from = i + 1;
    }
  }
  if (quoted || from === name.length) return [name];
  parts.push(name.slice(from));
  return parts;
}
function displayPart(part: string) {
  return part.startsWith("`") && part.endsWith("`") && part.length > 2 ? part.slice(1, -1).replaceAll("``", "`") : part;
}
function folderId(parent: string, path: string) {
  return "iotdb-path:" + JSON.stringify([parent, path]);
}
export function iotdbFolderIds(parent: string, name: string): string[] {
  const parts = iotdbDevicePath(name);
  return parts.slice(0, -1).map((_, index) => folderId(parent, parts.slice(0, index + 1).join(".")));
}

// Only project loaded pages. Never rewrite the nodes used for SQL, DDL,
// clipboard, pagination or metadata caching. Build deeper folders on expansion.
export function createIoTDBProjection(getConfig: (id: string) => Config | undefined, expanded: ReadonlySet<string>, searches: Readonly<Record<string, string | undefined>>) {
  const labels = new WeakMap<TreeNode, string>();
  const children = (parent: TreeNode): TreeNode[] => {
    const source = parent.children ?? [];
    if (!parent.connectionId || !["database", "schema", "group-tables", "table-vgroup", "connection"].includes(parent.type) || searches[parent.id]?.trim()) return source;
    const config = getConfig(parent.connectionId);
    if (config?.db_type !== "iotdb" || iotdbSqlDialect(config.url_params, config.connection_string) === "table") return source;
    const result: TreeNode[] = [];
    const folders = new Map<string, TreeNode>();
    for (const node of source) {
      if (node.type !== "table") {
        result.push(node);
        continue;
      }
      const parts = iotdbDevicePath(node.label);
      if (parts.length === 1) {
        result.push(node);
        continue;
      }
      let items: TreeNode[] | undefined = result;
      let path = "";
      for (const part of parts.slice(0, -1)) {
        path = path ? path + "." + part : part;
        let folder = folders.get(path);
        if (!folder) {
          const id = folderId(parent.id, path);
          const isExpanded = expanded.has(id);
          folder = { id, type: "iotdb-path", label: displayPart(part), connectionId: parent.connectionId, database: parent.database, isExpanded, children: isExpanded ? [] : undefined };
          items.push(folder);
          folders.set(path, folder);
        }
        items = folder.children;
        if (!items) break;
      }
      if (items) {
        labels.set(node, displayPart(parts[parts.length - 1]));
        items.push(node);
      }
    }
    return result;
  };
  return { children, labels };
}
