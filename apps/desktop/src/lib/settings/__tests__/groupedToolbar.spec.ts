import { expect, it, vi } from "vitest";
import { groupedToolbarMenus } from "../groupedToolbar";
import { toolbarGroupLabels } from "@/i18n/locales/toolbarGroups";
it("assigns existing actions once without changing order, disabled state, or callbacks", () => {
  const source = ["new-query", "data-compare", "driver-store", "schema-diff", "right-theme", "right-github", "transfer", "open-sql-editor-file", "mcp-settings", "plugin-center", "database-backups", "right-ai"].map((value) => ({ value, disabled: value === "transfer", action: vi.fn() }));
  const { data, tools, more } = groupedToolbarMenus(source);
  expect(data.map((i) => i.value)).toEqual(["data-compare", "schema-diff", "transfer"]);
  expect(data.at(-1)?.disabled).toBe(true);
  expect(tools.map((i) => i.value)).toEqual(["driver-store", "right-theme", "right-github", "mcp-settings", "plugin-center", "database-backups"]);
  expect(more.map((i) => i.value)).toEqual(["new-query", "open-sql-editor-file", "right-ai"]);
  expect(new Set([...data, ...tools, ...more])).toEqual(new Set(source));
  tools[0].action();
  expect(source[2].action).toHaveBeenCalledOnce();
});
it("does not synthesize unavailable commands", () => {
  expect(groupedToolbarMenus([])).toEqual({ data: [], tools: [], more: [] });
});
it("labels grouping and restoration separately", () => {
  expect(toolbarGroupLabels("zh-CN").restore).toContain("恢复");
  expect(toolbarGroupLabels("unknown")).toEqual(toolbarGroupLabels("en"));
});
