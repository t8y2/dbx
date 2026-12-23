// @vitest-environment happy-dom
import { createApp, h, nextTick, reactive } from "vue";
import { createI18n } from "vue-i18n";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sqlServerAgentZhCN } from "@/i18n/locales/sqlServerAgentMessages";
import * as api from "@/lib/backend/api";
import type { SqlServerAgentHistoryRun, SqlServerAgentInfo, SqlServerAgentJob, SqlServerAgentJobDetail, SqlServerAgentPageTarget } from "@/lib/sqlserver/sqlServerAgentJobs";
import { sqlServerAgentJobsRevision } from "@/stores/connection/sqlServerAgent";
import { provideTabUiState } from "@/lib/tabs/tabUiState";
import type { ConnectionConfig, TabPageUiState } from "@/types/database";
import SqlServerAgentJobs from "./SqlServerAgentJobs.vue";

vi.mock("@/lib/backend/api", () => ({ listSqlServerAgentJobs: vi.fn(), getSqlServerAgentJob: vi.fn(), listSqlServerAgentHistory: vi.fn(), getSqlServerAgentRunSteps: vi.fn() }));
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

const run = (id: number, patch: Partial<SqlServerAgentHistoryRun> = {}): SqlServerAgentHistoryRun => ({ instance_id: id, job_id: "A", job_name: "job A", status: "failed", started_at: "2026-12-21 23:00:00", duration_seconds: 5, message: `message ${id}`, ...patch });
const visible = (element: Element | null) => !!element && !element.closest('[style*="display: none"]');

let cleanup: (() => void) | undefined;
const flush = async () => {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve));
  await nextTick();
};

let navigation = 0;
async function mount(target?: SqlServerAgentPageTarget, snapshot: TabPageUiState = {}) {
  const host = document.createElement("div");
  document.body.append(host);
  const navigate = (next: SqlServerAgentPageTarget) => ({ ...next, id: String(++navigation) });
  const state = reactive({ target: target && navigate(target) });
  const app = createApp({
    setup() {
      provideTabUiState(() => ({ snapshot, update: (patch) => Object.assign(snapshot, patch) }));
      return () => h(SqlServerAgentJobs, { connection: { id: "c", name: "prod" } as ConnectionConfig, target: state.target });
    },
  });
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
  const open = async (next: SqlServerAgentPageTarget) => {
    state.target = navigate(next);
    await flush();
  };
  return { host, open, openTab, snapshot };
}

beforeEach(() => {
  vi.mocked(api.listSqlServerAgentJobs)
    .mockReset()
    .mockResolvedValue({ info, jobs: [job("A"), job("B", { enabled: false, last_run_status: "failed" })] });
  vi.mocked(api.getSqlServerAgentJob)
    .mockReset()
    .mockImplementation(async (_connection, id) => detail(id));
  vi.mocked(api.listSqlServerAgentHistory)
    .mockReset()
    .mockResolvedValue({ info, runs: [run(9), run(8, { status: "succeeded" })], next_before: 8, depth_limited: false });
  vi.mocked(api.getSqlServerAgentRunSteps)
    .mockReset()
    .mockResolvedValue({ steps: detail("A").runs[0]!.steps, truncated: false });
});
afterEach(() => cleanup?.());

it("lists jobs with their state and opens the requested one", async () => {
  const { host, open } = await mount({ jobId: "B" });
  const rows = [...host.querySelectorAll("[data-agent-job]")].map((row) => row.textContent);
  expect(rows[0]).toContain("已启用");
  expect(rows[1]).toContain("已禁用");
  expect(rows[1]).toContain("失败");
  expect(api.getSqlServerAgentJob).toHaveBeenLastCalledWith("c", "B", 500);
  await open({ jobId: "A" });
  expect(host.querySelector("h2")?.textContent).toBe("job A");
});

it("reloads the list when a job created since then is opened from the tree", async () => {
  const { host, open } = await mount();
  vi.mocked(api.listSqlServerAgentJobs).mockResolvedValue({ info, jobs: [job("A"), job("B"), job("C")] });
  await open({ jobId: "A" });
  expect(api.listSqlServerAgentJobs).toHaveBeenCalledOnce();
  await open({ jobId: "C" });
  expect(host.querySelector("[data-agent-job][aria-current=true]")?.textContent).toContain("job C");
  expect(host.querySelector("h2")?.textContent).toBe("job C");
});

it("shows steps and the per-step history, and loads more rows on request", async () => {
  const { host, openTab } = await mount({ jobId: "A" });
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
  const { host } = await mount({ jobId: "A" });
  host.querySelectorAll<HTMLButtonElement>("[data-agent-job]")[1]!.click();
  await flush();
  finishFirst(detail("A"));
  await flush();
  expect(host.querySelector("h2")?.textContent).toBe("job B");
});

it("can only add a job, not change one", async () => {
  const { host } = await mount();
  expect([...host.querySelectorAll("button:not([data-agent-job]):not([data-sort]):not([role=combobox])")].filter((button) => !button.closest("[data-agent-activity-row]")).map((button) => button.textContent?.trim())).toEqual(["刷新", "新建作业", "作业活动监视器", "作业历史记录"]);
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

it("shows all jobs first, opens one and returns to the table", async () => {
  const { host } = await mount();
  const rows = () => [...host.querySelectorAll<HTMLElement>("[data-agent-activity-row]")];
  expect(rows()).toHaveLength(2);
  expect(rows()[0]!.textContent).toContain("空闲");
  expect(api.getSqlServerAgentJob).not.toHaveBeenCalled();
  rows()[1]!.click();
  await flush();
  expect(host.querySelector("h2")?.textContent).toBe("job B");
  expect(rows()).toHaveLength(0);
  host.querySelector<HTMLElement>("[data-agent-back]")!.click();
  await flush();
  expect(rows()).toHaveLength(2);
  expect(api.listSqlServerAgentJobs).toHaveBeenCalledTimes(1);
});

it("sorts the table by a column in both directions", async () => {
  const { host } = await mount();
  const names = () => [...host.querySelectorAll("[data-agent-activity-row] button")].map((button) => button.textContent);
  const header = host.querySelector<HTMLElement>("[data-sort=name]")!;
  expect(names()).toEqual(["job A", "job B"]);
  header.click();
  await nextTick();
  expect(names()).toEqual(["job B", "job A"]);
  expect(header.closest("th")?.getAttribute("aria-sort")).toBe("descending");
});

it("reads the history of all jobs page by page and the steps on demand", async () => {
  const { host } = await mount({ view: "history" });
  const runs = () => [...host.querySelectorAll<HTMLElement>("[data-agent-history-run]")];
  expect(runs()).toHaveLength(2);
  expect(api.getSqlServerAgentRunSteps).not.toHaveBeenCalled();
  runs()[0]!.querySelector("button")!.click();
  await flush();
  expect(api.getSqlServerAgentRunSteps).toHaveBeenCalledWith("c", { job_id: "A", instance_id: 9, started_at: "2026-12-21 23:00:00", duration_seconds: 5 });
  expect(runs()[0]!.querySelector("[data-agent-step-run]")?.textContent).toContain("Login timeout");

  vi.mocked(api.listSqlServerAgentHistory).mockResolvedValueOnce({ info, runs: [run(5)], next_before: null, depth_limited: true });
  host.querySelector<HTMLElement>("[data-agent-more]")!.click();
  await flush();
  expect(vi.mocked(api.listSqlServerAgentHistory).mock.lastCall?.[1]).toMatchObject({ before: 8 });
  expect(runs()).toHaveLength(3);
  expect(host.querySelector("[data-agent-more]")).toBeNull();
  expect(host.querySelector("[data-agent-notice=depth]")?.textContent).toContain("5000");
});

it("starts at the newest run again when a filter changes", async () => {
  const { host } = await mount({ view: "history" });
  const from = host.querySelector<HTMLInputElement>("[data-field=from]")!;
  from.value = "2026-12-01";
  from.dispatchEvent(new Event("input", { bubbles: true }));
  await new Promise((resolve) => setTimeout(resolve, 350));
  await flush();
  expect(vi.mocked(api.listSqlServerAgentHistory).mock.lastCall?.[1]).toEqual({ job_id: undefined, status: undefined, from_date: "2026-12-01", to_date: undefined, before: undefined });
  expect(host.querySelectorAll("[data-agent-history-run]")).toHaveLength(2);
});

it("keeps the loaded history while a job is open", async () => {
  const { host, open } = await mount({ view: "history" });
  await open({ jobId: "B" });
  expect(visible(host.querySelector("[data-agent-history]"))).toBe(false);
  host.querySelector<HTMLElement>("[data-agent-back]")!.click();
  await flush();
  expect(visible(host.querySelector("[data-agent-history]"))).toBe(true);
  expect(api.listSqlServerAgentHistory).toHaveBeenCalledTimes(1);
});

it("explains that a purged run has no steps", async () => {
  vi.mocked(api.getSqlServerAgentRunSteps).mockRejectedValue(new Error("The SQL Server Agent run is no longer in the history"));
  const { host } = await mount({ view: "history" });
  host.querySelector<HTMLElement>("[data-agent-history-run] button")!.click();
  await flush();
  expect(host.querySelector("[data-agent-history-run] [role=alert]")?.textContent).toBe(sqlServerAgentZhCN.allHistory.runMissing);
});

it("opens the history tab of one job", async () => {
  const { host } = await mount({ jobId: "B", view: "history" });
  expect(host.querySelector("[role=tab][aria-selected=true]")?.textContent?.trim()).toBe("历史记录");
  expect(host.querySelector("[data-agent-run]")).not.toBeNull();
  expect(api.listSqlServerAgentHistory).not.toHaveBeenCalled();
});

it("prefers a new request over the restored state, and the restored state over an old request", async () => {
  const first = await mount({ jobId: "A" });
  first.host.querySelectorAll<HTMLElement>("[data-agent-job]")[1]!.click();
  await flush();
  cleanup?.();
  // Asked for A before, but B was selected afterwards.
  navigation--;
  const second = await mount({ jobId: "A" }, first.snapshot);
  expect(second.host.querySelector("h2")?.textContent).toBe("job B");
  cleanup?.();
  const third = await mount({ jobId: "A" }, second.snapshot);
  expect(third.host.querySelector("h2")?.textContent).toBe("job A");
});
