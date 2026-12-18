import { afterEach, describe, expect, it, vi } from "vitest";
import * as web from "@/lib/backend/http";
import * as desktop from "@/lib/backend/tauri";
import type { Draft, Confirmation } from "@/lib/table/mysqlPartition";
const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({ ...(await importOriginal<typeof import("@tauri-apps/api/core")>()), invoke }));
const target = { connectionId: "native", database: "sales/db", table: "Orders `2026", creating: false };
const draft: Draft = { contract: 1, target, revision: "s", change: { kind: "reorganize", sources: ["p0"], items: [{ name: "p1", comment: "", children: [], values: [[{ kind: "integer", value: "18446744073709551615" }, { kind: "null" }]] }] } };
const request: Confirmation = { draft, planRevision: "revision", ticket: "once", confirmed: true, productionConfirmed: false };
async function exercise(api: Pick<typeof web, "getMysqlPartitionDesign" | "previewMysqlPartitionChange" | "applyMysqlPartitionChange">) {
  await api.getMysqlPartitionDesign(target);
  await api.previewMysqlPartitionChange(draft);
  await api.applyMysqlPartitionChange(request);
}
describe("mysqlPartition transports", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("sends the same structured values as direct JSON over Web, not client SQL", async () => {
    const fetch = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({}) });
    vi.stubGlobal("fetch", fetch);
    await exercise(web);
    expect(fetch.mock.calls.map(([url, init]) => [url, init.method, JSON.parse(init.body)])).toEqual([
      ["/api/schema/mysql-partition-design", "POST", target],
      ["/api/query/mysql-partition-preview", "POST", draft],
      ["/api/query/mysql-partition-apply", "POST", request],
    ]);
  });
  it("wraps native arguments by Tauri command name", async () => {
    await exercise(desktop);
    expect(invoke.mock.calls.map(([cmd, args]) => [cmd, args])).toEqual([
      ["get_mysql_partition_design", { target }],
      ["preview_mysql_partition_change", { draft }],
      ["apply_mysql_partition_change", { request }],
    ]);
  });
});
