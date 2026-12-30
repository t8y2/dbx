import { expect, it } from "vitest";
import { parseQueryTabGroup, serializeQueryTabGroup } from "../queryTabGroupFile";

it("round trips only the group name, query titles and exact SQL in order", () => {
  const rows = [
    { title: "同名", sql: "SELECT '中文';\r\n", connectionId: "local", externalSqlPath: "/demo.sql" },
    { title: "同名", sql: " -- 备注\nSELECT 2;" },
  ];
  const text = serializeQueryTabGroup("  报表  ", rows);
  expect(text).not.toContain("connectionId");
  expect(text).not.toContain("externalSqlPath");
  expect(parseQueryTabGroup(text)).toEqual({ name: "报表", tabs: rows.map(({ title, sql }) => ({ title, sql })) });
});

it("rejects invalid groups as a whole and drops untrusted routing fields", () => {
  const group = JSON.parse(serializeQueryTabGroup("周报", [{ title: "明细", sql: "SELECT 1" }]));
  group.tabs[0].savedSqlId = "other";
  expect(parseQueryTabGroup(JSON.stringify(group))?.tabs[0]).toEqual({ title: "明细", sql: "SELECT 1" });
  for (const input of [{}, { ...group, version: 99 }, { ...group, name: "" }, { ...group, tabs: [] }, { ...group, tabs: [...group.tabs, { title: "bad", sql: null }] }, { ...group, tabs: Array(101).fill(group.tabs[0]) }]) {
    expect(parseQueryTabGroup(JSON.stringify(input))).toBeNull();
  }
  expect(parseQueryTabGroup("{")).toBeNull();
});
