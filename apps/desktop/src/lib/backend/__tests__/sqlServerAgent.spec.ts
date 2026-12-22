import { afterEach, expect, it, vi } from "vitest";
import * as http from "@/lib/backend/http";
import * as tauri from "@/lib/backend/tauri";

const invoke = vi.hoisted(() => vi.fn(async () => ({})));
vi.mock("@tauri-apps/api/core", async (original) => ({ ...(await original<object>()), invoke }));

afterEach(() => vi.unstubAllGlobals());

it("sends the same SQL Server Agent requests over HTTP and Tauri", async () => {
  const urls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      urls.push(String(url));
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }),
  );
  await http.getSqlServerAgentInfo("c 1");
  await http.listSqlServerAgentJobs("c 1");
  await http.getSqlServerAgentJob("c 1", "A-B", 500);
  // Parameter names must match the query structs in crates/dbx-web/src/routes/sqlserver_agent.rs.
  expect(urls.map((url) => url.slice(url.indexOf("/api/")))).toEqual(["/api/schema/sqlserver/agent-info?connection_id=c+1", "/api/schema/sqlserver/agent-jobs?connection_id=c+1", "/api/schema/sqlserver/agent-job?connection_id=c+1&job_id=A-B&history_limit=500"]);

  await tauri.getSqlServerAgentInfo("c 1");
  await tauri.listSqlServerAgentJobs("c 1");
  await tauri.getSqlServerAgentJob("c 1", "A-B", 500);
  expect(invoke.mock.calls.map((call: unknown[]) => call.slice(0, 2))).toEqual([
    ["get_sqlserver_agent_info", { connectionId: "c 1" }],
    ["list_sqlserver_agent_jobs", { connectionId: "c 1" }],
    ["get_sqlserver_agent_job", { connectionId: "c 1", jobId: "A-B", historyLimit: 500 }],
  ]);
});
