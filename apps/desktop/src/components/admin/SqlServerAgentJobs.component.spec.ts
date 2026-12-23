// @vitest-environment happy-dom
import { createApp, h, nextTick, reactive } from "vue";
import { createI18n } from "vue-i18n";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sqlServerAgentZhCN } from "@/i18n/locales/sqlServerAgentMessages";
import * as api from "@/lib/backend/api";
import type { SqlServerAgentInfo, SqlServerAgentJob, SqlServerAgentJobDetail } from "@/lib/sqlserver/sqlServerAgentJobs";
import { sqlServerAgentJobsRevision } from "@/stores/connection/sqlServerAgent";
import type { ConnectionConfig } from "@/types/database";
import SqlServerAgentJobs from "./SqlServerAgentJobs.vue";

vi.mock("@/lib/backend/api", () => ({ listSqlServerAgentJobs: vi.fn(), getSqlServerAgentJob: vi.fn() }));
vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => ({ ensureConnected: vi.fn().mockResolvedValue(undefined) }) }));

const info: SqlServerAgentInfo = { supported: true, engine_edition: 3, service_status: "running", access: "tables" };
const job = (id: string, patch: Partial<SqlServerAgentJob> = {}) => ({ job_id: id, name: `job ${id}`, enabled: true, running: false, last_run_status: "succeeded", last_run_at: "2026-12-21 23:00:00", ...patch }) as SqlServerAgentJob;
const detail = (id: string, patch: Partial<SqlServerAgentJobDetail> = {}): SqlServerAgentJobDetail => ({
  info,
  job: job(id),
  steps: [{ step_id: 1, name: "load", subsystem: "TSQL", command: "EXEC dbo.load", database_name: "sales", on_success_action: 1, on_fail_action: 2, retry_attempts: 0, last_run_status: null }] as unknown as SqlServerAgentJobDetail["steps"],
  schedules: [],
  runs: [
    {
      instance_id: 9,
      status: "failed",
      started_at: "2026-12-21 23:00:00",
      duration_seconds: 445530,
      message: "job failed",
      steps: [{ instance_id: 8, step_id: 1, step_name: "load", status: "failed", started_at: "2026-12-21 23:00:00", duration_seconds: 5, retries_attempted: 0, message: "Login timeout" }],
    },
  ],
  history_row_limit: 500,
  history_truncated: true,
  ...patch,
});

let cleanup: (() => void) | undefined;
const flush = async () => {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve));
  await nextTick();
};

async function mount(selection?: { jobId: string }) {
  const host = document.createElement("div");
  document.body.append(host);
  const state = reactive({ selection });
  const app = createApp({ render: () => h(SqlServerAgentJobs, { connection: { id: "c", name: "prod" } as ConnectionConfig, initialSelection: state.selection }) });
  app.use(createI18n({ legacy: false, locale: "zh-CN", messages: { "zh-CN": { sqlServerAgent: sqlServerAgentZhCN, contextMenu: { refreshChildren: "刷新" } } } }));
  app.mount(host);
  cleanup = () => {
    app.unmount();
    host.remove();
  };
  await flush();
  const openTab = async (label: string) => {
    const tab = [...host.querySelectorAll<HTMLElement>("[role=tab]")].find((element) => element.textContent?.trim() === label)!;
    tab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    tab.click();
    await flush();
  };
  return { host, state, openTab };
}

beforeEach(() => {
  vi.mocked(api.listSqlServerAgentJobs)
    .mockReset()
    .mockResolvedValue({ info, jobs: [job("A"), job("B", { enabled: false, last_run_status: "failed" })] });
  vi.mocked(api.getSqlServerAgentJob)
    .mockReset()
    .mockImplementation(async (_connection, id) => detail(id));
});
afterEach(() => cleanup?.());

it("lists jobs with their state and opens the requested one", async () => {
  const { host, state } = await mount({ jobId: "B" });
  const rows = [...host.querySelectorAll("[data-agent-job]")].map((row) => row.textContent);
  expect(rows[0]).toContain("已启用");
  expect(rows[1]).toContain("已禁用");
  expect(rows[1]).toContain("失败");
  expect(api.getSqlServerAgentJob).toHaveBeenLastCalledWith("c", "B", 500);
  state.selection = { jobId: "A" };
  await flush();
  expect(host.querySelector("h2")?.textContent).toBe("job A");
});

it("shows steps and the per-step history, and loads more rows on request", async () => {
  const { host, openTab } = await mount();
  await openTab("步骤");
  expect(host.querySelector("[data-agent-step]")?.textContent).toContain("EXEC dbo.load");
  await openTab("历史记录");
  expect(host.querySelector("[data-agent-run]")?.textContent).toContain("123:45:30");
  expect(host.querySelector("[data-agent-step-run]")?.textContent).toContain("Login timeout");
  [...host.querySelectorAll("button")].find((button) => button.textContent?.trim() === "加载更多")!.click();
  await flush();
  expect(api.getSqlServerAgentJob).toHaveBeenLastCalledWith("c", "A", 1000);
});

it.each([
  ["unsupported", { supported: false, access: "none" }],
  ["no-permission", { access: "none" }],
] as const)("explains the %s state without requesting details", async (notice, patch) => {
  vi.mocked(api.listSqlServerAgentJobs).mockResolvedValue({ info: { ...info, ...patch }, jobs: [] });
  const { host } = await mount({ jobId: "A" });
  expect(host.querySelector(`[data-agent-notice=${notice}]`)).not.toBeNull();
  expect(api.getSqlServerAgentJob).not.toHaveBeenCalled();
});

it("keeps jobs readable while the service is stopped or access is limited", async () => {
  vi.mocked(api.listSqlServerAgentJobs).mockResolvedValue({ info: { ...info, service_status: "stopped", access: "procedures" }, jobs: [job("A")] });
  const { host } = await mount();
  expect(host.querySelector("[data-agent-notice=service]")?.textContent).toContain("已停止");
  expect(host.querySelector("[data-agent-notice=limited]")).not.toBeNull();
  expect(host.querySelectorAll("[data-agent-job]")).toHaveLength(1);
});

it("ignores a slow response for a job that is no longer selected", async () => {
  let finishFirst!: (value: SqlServerAgentJobDetail) => void;
  vi.mocked(api.getSqlServerAgentJob).mockImplementationOnce(() => new Promise((resolve) => (finishFirst = resolve)));
  const { host } = await mount();
  host.querySelectorAll<HTMLButtonElement>("[data-agent-job]")[1]!.click();
  await flush();
  finishFirst(detail("A"));
  await flush();
  expect(host.querySelector("h2")?.textContent).toBe("job B");
});

it("can only add a job, not change one", async () => {
  const { host } = await mount();
  expect([...host.querySelectorAll("button:not([data-agent-job]):not([role=tab])")].map((button) => button.textContent?.trim())).toEqual(["刷新", "新建作业"]);
});

it("reloads after a job was created on the same connection", async () => {
  await mount();
  sqlServerAgentJobsRevision.other = 1;
  await flush();
  expect(api.listSqlServerAgentJobs).toHaveBeenCalledTimes(1);
  sqlServerAgentJobsRevision.c = 1;
  await flush();
  expect(api.listSqlServerAgentJobs).toHaveBeenCalledTimes(2);
});
