const dataKeys = new Set(["transfer", "schema-diff", "data-compare"]);
const toolKeys = new Set(["database-backups", "mcp-settings", "driver-store", "plugin-center", "right-theme", "right-github"]);
/** Partition existing action objects so the dropdown shares permissions,
 * badges, callbacks and the user's relative order with the regular toolbar. */
export function groupedToolbarMenus<T extends { value: string }>(items: readonly T[]) {
  const data: T[] = [];
  const tools: T[] = [];
  const more: T[] = [];
  for (const item of items) {
    if (dataKeys.has(item.value)) data.push(item);
    else if (toolKeys.has(item.value)) tools.push(item);
    else more.push(item);
  }
  return { data, tools, more };
}
