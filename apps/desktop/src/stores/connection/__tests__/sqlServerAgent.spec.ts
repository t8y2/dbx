import { beforeEach, expect, it, vi } from "vitest";
import * as api from "@/lib/backend/api";
import type { SqlServerAgentInfo, SqlServerAgentJob } from "@/lib/sqlserver/sqlServerAgentJobs";
import type { ConnectionConfig, TreeNode } from "@/types/database";
import { createSqlServerAgentTree, sqlServerAgentJobsRevision } from "../sqlServerAgent";

vi.mock("@/lib/backend/api", () => ({ getSqlServerAgentInfo: vi.fn(), listSqlServerAgentJobs: vi.fn() }));

const info: SqlServerAgentInfo = { supported: true, engine_edition: 3, service_status: "running", access: "tables" };
const job = { job_id: "A", name: "nightly", enabled: true, running: false, last_run_status: "succeeded" } as SqlServerAgentJob;

function fixture(patch: Partial<ConnectionConfig> = {}, objectDisplay: "grouped" | "simple" = "grouped") {
  const state = { connected: true, config: { id: "c", name: "c", db_type: "sqlserver", host: "h", port: 1433, ...patch } as ConnectionConfig };
  const connection: TreeNode = { id: "c", type: "connection", label: "c", connectionId: "c", children: [] };
  const find = (id: string, nodes = [connection]): TreeNode | undefined => {
    for (const node of nodes) {
      const found = node.id === id ? node : find(id, node.children ?? []);
      if (found) return found;
    }
  };
  const tree = createSqlServerAgentTree<TreeNode>({
    getConfig: () => state.config,
    objectDisplay: () => objectDisplay,
    isConnected: () => state.connected,
    findNode: find,
    rebuildUtilityNodes: () => {
      const node = tree.buildNode("c", connection);
      connection.children = node ? [node] : [];
    },
    runLoad: (_id, node, work) => work(node),
    useCachedChildren: (node, options) => !options?.force && !!node.children?.length,
    loadTarget: (node) => node,
    setChildren: (node, children) => {
      node.children = children;
    },
  });
  return { tree, connection, state, root: () => find("c:__sqlserver_agent"), folder: () => find("c:__sqlserver_agent:jobs") };
}

beforeEach(() => {
  vi.mocked(api.getSqlServerAgentInfo).mockReset().mockResolvedValue(info);
  vi.mocked(api.listSqlServerAgentJobs)
    .mockReset()
    .mockResolvedValue({ info, jobs: [job] });
});

it("appears only after the server reported an edition with an Agent", async () => {
  const { tree, root, folder } = fixture();
  expect(tree.buildNode("c")).toBeUndefined();
  await tree.probe("c");
  expect(root()?.type).toBe("sqlserver-agent");
  expect(folder()?.type).toBe("sqlserver-agent-jobs");
  expect(api.listSqlServerAgentJobs).not.toHaveBeenCalled();
});

it("stays hidden on unsupported editions and when the probe fails", async () => {
  const { tree, connection } = fixture();
  vi.mocked(api.getSqlServerAgentInfo).mockResolvedValueOnce({ ...info, supported: false, engine_edition: 4, access: "none" });
  await tree.probe("c");
  expect(connection.children).toEqual([]);
  vi.mocked(api.getSqlServerAgentInfo).mockRejectedValueOnce(new Error("timeout"));
  await tree.probe("c");
  expect(connection.children).toEqual([]);
});

it.each([
  ["legacy driver", { driver_profile: "sqlserver-legacy" }, "grouped"],
  ["simple mode", {}, "simple"],
  ["other databases", { db_type: "mysql" }, "grouped"],
] as const)("does not query the server for %s", async (_name, patch, display) => {
  const { tree, connection } = fixture(patch as Partial<ConnectionConfig>, display);
  await tree.probe("c");
  expect(api.getSqlServerAgentInfo).not.toHaveBeenCalled();
  expect(connection.children).toEqual([]);
});

it("ignores a probe that finishes after the connection changed or closed", async () => {
  for (const change of [(state: { config: ConnectionConfig }) => (state.config = { ...state.config, host: "other" }), (state: { connected: boolean }) => (state.connected = false)]) {
    const { tree, connection, state } = fixture();
    const pending = tree.probe("c");
    change(state);
    await pending;
    expect(connection.children).toEqual([]);
  }
});

it("loads jobs once and reloads them on refresh", async () => {
  const { tree, folder } = fixture();
  await tree.probe("c");
  const before = folder()!;
  await tree.loadChildren(before);
  await tree.loadChildren(before);
  expect(api.listSqlServerAgentJobs).toHaveBeenCalledTimes(1);
  expect(folder()).toBe(before);
  expect(before).toMatchObject({ isExpanded: true, children: [{ label: "nightly", type: "sqlserver-agent-job", sqlServerAgent: { jobId: "A" } }] });
  await tree.loadChildren(before, { force: true });
  expect(api.listSqlServerAgentJobs).toHaveBeenCalledTimes(2);
});

it("marks the folder when msdb is not readable", async () => {
  const { tree, folder } = fixture();
  await tree.probe("c");
  vi.mocked(api.listSqlServerAgentJobs).mockResolvedValueOnce({ info: { ...info, access: "none" }, jobs: [] });
  await tree.loadChildren(folder()!);
  expect(folder()).toMatchObject({ children: [], sqlServerAgent: { accessDenied: true } });
});

it.each(["succeeds", "fails"])("puts the jobs folder back after a refresh whose probe %s", async (outcome) => {
  const { tree, root, folder } = fixture();
  await tree.probe("c");
  const node = root()!;
  node.children = []; // refreshTreeNode clears the children first
  if (outcome === "fails") vi.mocked(api.getSqlServerAgentInfo).mockRejectedValueOnce(new Error("timeout"));
  else vi.mocked(api.getSqlServerAgentInfo).mockResolvedValueOnce({ ...info, service_status: "stopped" });
  await tree.loadChildren(node, { force: true });
  expect(root()).toBe(node);
  expect(folder()).toBeDefined();
  expect(node.sqlServerAgent?.serviceStatus).toBe(outcome === "fails" ? "running" : "stopped");
});

it("reloads the jobs after one was created and keeps the folder open or closed", async () => {
  const { tree, folder } = fixture();
  await tree.probe("c");
  for (const expanded of [false, true]) {
    folder()!.isExpanded = expanded;
    const before = sqlServerAgentJobsRevision.c ?? 0;
    await tree.refreshJobs("c");
    expect(sqlServerAgentJobsRevision.c).toBe(before + 1);
    expect(folder()).toMatchObject({ isExpanded: expanded, children: [{ label: "nightly" }] });
  }
  vi.mocked(api.listSqlServerAgentJobs).mockRejectedValueOnce(new Error("timeout"));
  await expect(tree.refreshJobs("c")).resolves.toBeUndefined();
});

it("shows the state of a followed job on its node", async () => {
  const { tree, folder } = fixture();
  await tree.probe("c");
  tree.updateJob("c", { ...job, running: true }); // the list is not loaded yet
  expect(folder()!.children ?? []).toEqual([]);
  await tree.refreshJobs("c");
  const node = folder()!.children![0]!;
  tree.updateJob("c", { ...job, running: true });
  expect(folder()!.children![0]).toBe(node);
  expect(node.sqlServerAgent).toMatchObject({ jobId: "A", running: true });
  tree.updateJob("c", { ...job, job_id: "B", running: false });
  expect(node.sqlServerAgent?.running).toBe(true);
});
