// @vitest-environment happy-dom
import { createApp, h, nextTick, reactive } from "vue";
import { createI18n } from "vue-i18n";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sqlServerAgentZhCN } from "@/i18n/locales/sqlServerAgentMessages";
import * as api from "@/lib/backend/api";
import type { SqlServerAgentHistoryRun, SqlServerAgentInfo, SqlServerAgentJob, SqlServerAgentJobDetail, SqlServerAgentPageTarget } from "@/lib/sqlserver/sqlServerAgentJobs";
import { executeSqlServerCreate } from "@/lib/sqlserver/executeSqlServerCreate";
import { noteSqlServerAgentJobStarted, sqlServerAgentJobsRevision } from "@/stores/connection/sqlServerAgent";
import { provideTabUiState } from "@/lib/tabs/tabUiState";
import type { ConnectionConfig, TabPageUiState } from "@/types/database";
// Loaded on demand by the page; imported here so the first use does not have to wait for it.
import "@/components/sqlserver/SqlServerAgentJobActionDialog.vue";
import SqlServerAgentJobs from "./SqlServerAgentJobs.vue";

vi.mock("@/lib/backend/api", () => ({ listSqlServerAgentJobs: vi.fn(), getSqlServerAgentJob: vi.fn(), listSqlServerAgentHistory: vi.fn(), getSqlServerAgentRunSteps: vi.fn() }));
const mocks = vi.hoisted(() => ({ refresh: vi.fn(), update: vi.fn(), toast: vi.fn(), createTab: vi.fn() }));
vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => ({ ensureConnected: vi.fn().mockResolvedValue(undefined), refreshSqlServerAgentJobs: mocks.refresh, updateSqlServerAgentJob: mocks.update }) }));
vi.mock("@/stores/queryStore", () => ({ useQueryStore: () => ({ createTab: mocks.createTab }) }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock("@/lib/sqlserver/executeSqlServerCreate", () => ({ executeSqlServerCreate: vi.fn() }));
vi.mock("@/components/ui/dialog", async () => {
  const { h: render } = await import("vue");
  const passthrough = (_props: unknown, { slots }: { slots: { default?: () => unknown } }) => render("div", { "data-dialog": "" }, slots.default?.() as never);
  return { Dialog: passthrough, DialogContent: passthrough, DialogFooter: passthrough, DialogHeader: passthrough, DialogTitle: passthrough };
});

const info: SqlServerAgentInfo = { supported: true, engine_edition: 3, service_status: "running", access: "tables" };
const job = (id: string, patch: Partial<SqlServerAgentJob> = {}) =>
  ({ job_id: id, name: `job ${id}`, enabled: true, running: false, last_run_status: "succeeded", last_run_at: "2026-12-21 23:00:00", start_step_id: 1, can_edit: true, can_operate: true, from_master_server: false, ...patch }) as SqlServerAgentJob;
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
  app.use(createI18n({ legacy: false, locale: "zh-CN", messages: { "zh-CN": { sqlServerAgent: sqlServerAgentZhCN, contextMenu: { refreshChildren: "刷新" }, common: { cancel: "取消", confirm: "确定", loading: "加载中" }, sqlServerCreate: { script: "脚本" } } } }));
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
  for (const mock of Object.values(mocks)) mock.mockReset();
  // Like the store: an open page reloads after every change.
  mocks.refresh.mockImplementation(async (id: string) => void (sqlServerAgentJobsRevision[id] = (sqlServerAgentJobsRevision[id] ?? 0) + 1));
  vi.mocked(executeSqlServerCreate).mockReset().mockResolvedValue(true);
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
afterEach(() => {
  vi.useRealTimers();
  cleanup?.();
});
const actionButton = (host: Element, id: string) => host.querySelector<HTMLButtonElement>(`[data-agent-action=${id}]`)!;
const executed = () => vi.mocked(executeSqlServerCreate).mock.calls.map(([request]) => request.buildScript(false).statements[0]);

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

it("offers no changes in the overview except a new job", async () => {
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

it("removes the runs of a deleted job from the kept history", async () => {
  vi.mocked(api.listSqlServerAgentHistory).mockResolvedValue({ info, runs: [run(9), run(8, { job_id: "B", job_name: "job B" })], next_before: 8, depth_limited: false });
  const { host, open } = await mount({ view: "history" });
  await open({ jobId: "A" });
  vi.mocked(api.listSqlServerAgentJobs).mockResolvedValue({ info, jobs: [job("B")] });
  mocks.refresh("c");
  await flush();
  const runs = [...host.querySelectorAll("[data-agent-history-run]")];
  expect(visible(host.querySelector("[data-agent-history]"))).toBe(true);
  expect(runs).toHaveLength(1);
  expect(runs[0]!.textContent).toContain("job B");
  // The other loaded pages stay.
  expect(api.listSqlServerAgentHistory).toHaveBeenCalledTimes(1);
});

it("reads the history again when a job is deleted while a page is loading", async () => {
  let finish!: (page: Awaited<ReturnType<typeof api.listSqlServerAgentHistory>>) => void;
  vi.mocked(api.listSqlServerAgentHistory).mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
  const { host } = await mount({ view: "history" });
  vi.mocked(api.listSqlServerAgentHistory).mockResolvedValue({ info, runs: [run(8, { job_id: "B", job_name: "job B" })], next_before: null, depth_limited: false });
  vi.mocked(api.listSqlServerAgentJobs).mockResolvedValue({ info, jobs: [job("B")] });
  mocks.refresh("c");
  await flush();
  finish({ info, runs: [run(9)], next_before: null, depth_limited: false });
  await flush();
  const runs = [...host.querySelectorAll("[data-agent-history-run]")];
  expect(runs.map((item) => item.textContent)).toEqual([expect.stringContaining("job B")]);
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

it("offers the commands that fit the state of the job", async () => {
  const states = (host: Element) => Object.fromEntries([...host.querySelectorAll<HTMLButtonElement>("[data-agent-action]")].map((button) => [button.dataset.agentAction, !button.disabled]));
  const { host, open } = await mount({ jobId: "A" });
  expect(states(host)).toEqual({ properties: true, start: true, stop: false, disable: true, delete: true });

  vi.mocked(api.getSqlServerAgentJob).mockImplementation(async (_connection, id) => detail(id, { job: job(id, { enabled: false, can_edit: false, can_operate: false }) }));
  await open({ jobId: "B" });
  expect(states(host)).toEqual({ properties: true, start: false, stop: false, enable: false, delete: false });
  expect(host.querySelector("[data-agent-notice=read-only]")?.textContent).toBe(sqlServerAgentZhCN.manage.noPermission);
});

it("cannot start a job while the Agent is stopped", async () => {
  vi.mocked(api.listSqlServerAgentJobs).mockResolvedValue({ info: { ...info, service_status: "stopped" }, jobs: [job("A")] });
  const { host } = await mount({ jobId: "A" });
  expect(actionButton(host, "start").disabled).toBe(true);
  expect(actionButton(host, "start").parentElement!.title).toBe(sqlServerAgentZhCN.manage.agentStopped);
  expect(actionButton(host, "disable").disabled).toBe(false);
});

it("disables a job at once and reloads, but not after the confirmation was declined", async () => {
  const { host } = await mount({ jobId: "A" });
  vi.mocked(executeSqlServerCreate).mockResolvedValueOnce(false);
  actionButton(host, "disable").click();
  await flush();
  expect(mocks.refresh).not.toHaveBeenCalled();
  actionButton(host, "disable").click();
  await flush();
  expect(executed()[1]).toBe("EXEC msdb.dbo.sp_update_job @job_id = N'A', @enabled = 0;");
  expect(mocks.refresh).toHaveBeenCalledExactlyOnceWith("c");
  vi.mocked(executeSqlServerCreate).mockRejectedValueOnce(new Error("denied by server"));
  actionButton(host, "disable").click();
  await flush();
  expect(mocks.toast).toHaveBeenLastCalledWith("denied by server", 5000);
});

it("returns to the overview after the job was deleted", async () => {
  const { host } = await mount({ jobId: "A" });
  actionButton(host, "delete").click();
  await flush();
  expect(executeSqlServerCreate).not.toHaveBeenCalled();
  expect(host.querySelector("[data-dialog]")!.textContent).toContain("历史记录");
  vi.mocked(api.listSqlServerAgentJobs).mockResolvedValue({ info, jobs: [job("B")] });
  host.querySelector<HTMLElement>("[data-dialog] [data-action=submit]")!.click();
  await flush();
  expect(executed()).toEqual(["EXEC msdb.dbo.sp_delete_job @job_id = N'A', @delete_history = 1, @delete_unused_schedule = 1;"]);
  expect(host.querySelector("[data-dialog]")).toBeNull();
  expect(host.querySelector("h2")?.textContent).toBe(sqlServerAgentZhCN.activity.title);
  expect(host.querySelector("[role=alert]")).toBeNull();
});

/** Mounts with real timers, then takes over the clock. */
async function followed(states: (Partial<SqlServerAgentJob> & { runs?: SqlServerAgentJobDetail["runs"] })[], first?: SqlServerAgentJobDetail) {
  if (first) vi.mocked(api.getSqlServerAgentJob).mockResolvedValue(first);
  noteSqlServerAgentJobStarted("c", "A", "2026-12-21 23:00:00");
  vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout", "Date"] });
  const page = await mount({ jobId: "A" });
  let index = 0;
  vi.mocked(api.getSqlServerAgentJob)
    .mockClear()
    .mockImplementation(async (_connection, id) => {
      const { runs = detail(id).runs, ...state } = states[Math.min(index++, states.length - 1)]!;
      return detail(id, { job: job(id, state), runs });
    });
  const tick = async (ms = 2_000) => {
    await vi.advanceTimersByTimeAsync(ms);
    await nextTick();
  };
  const polls = () => vi.mocked(api.getSqlServerAgentJob).mock.calls.filter((call) => call[2] === 1).length;
  return { ...page, tick, polls };
}

/** The newest run in the history after the followed one has ended. */
const ended = (status: SqlServerAgentJobDetail["runs"][number]["status"] = "failed") => ({ last_run_at: "2026-12-23 10:00:00", runs: [{ ...detail("A").runs[0]!, instance_id: 99, status, started_at: "2026-12-23 10:00:00" }] });

it("follows a started job until it ends", async () => {
  // The Agent needs a moment before it reports the job as running.
  const { host, tick, polls } = await followed([{}, { running: true }, { running: true }, { last_run_status: "failed", ...ended() }]);
  await tick();
  expect(polls()).toBe(1);
  await tick();
  expect(host.querySelector("h2")!.parentElement!.textContent).toContain("正在运行");
  expect(actionButton(host, "stop").disabled).toBe(false);
  expect(mocks.update).toHaveBeenLastCalledWith("c", expect.objectContaining({ job_id: "A", running: true }));
  await tick();
  expect(mocks.refresh).not.toHaveBeenCalled();
  await tick();
  expect(mocks.refresh).toHaveBeenCalledExactlyOnceWith("c");
  const before = polls();
  await tick(60_000);
  expect(polls()).toBe(before);
});

it("shows the finished steps of the current run while the history is open", async () => {
  const { host, openTab, tick } = await followed([{ running: true }]);
  await openTab("历史记录");
  const past = detail("A").runs[0]!;
  const step = (id: number, name: string) => ({ ...past.steps[0]!, instance_id: id, step_id: id - 9, step_name: name, status: "succeeded" as const });
  const current = (...steps: ReturnType<typeof step>[]) => ({ instance_id: steps[steps.length - 1]!.instance_id, status: "in_progress" as const, started_at: "2026-12-23 10:00:00", duration_seconds: null, message: null, steps });
  const answer = (runs: SqlServerAgentJobDetail["runs"], running = true) =>
    vi.mocked(api.getSqlServerAgentJob).mockImplementation(async (_connection, id, rows) => detail(id, { job: job(id, { running, last_run_at: running ? "2026-12-21 23:00:00" : "2026-12-23 10:00:00" }), runs, history_row_limit: rows }));
  const shown = () => [...host.querySelectorAll("[data-agent-run]")].map((element) => element.textContent!);

  answer([current(step(10, "extract")), past]);
  await tick();
  expect(shown()).toHaveLength(2);
  expect(shown()[0]).toContain("正在运行");
  host.querySelector<HTMLElement>("[data-agent-run] button")!.click();
  await nextTick();
  expect(shown()[0]).toContain("extract");

  // It stays open although its id changes, also when it ends.
  answer([current(step(10, "extract"), step(11, "transform")), past]);
  await tick();
  expect(shown()[0]).toContain("transform");
  // The Agent reports the job as stopped before it writes the outcome.
  answer([{ ...current(step(10, "extract"), step(11, "transform")), status: "unknown" }, past], false);
  await tick();
  expect(shown()[0]).toContain("未知");
  expect(mocks.refresh).not.toHaveBeenCalled();
  answer([{ ...current(step(10, "extract"), step(11, "transform")), instance_id: 12, status: "succeeded" }, past], false);
  await tick();
  expect(mocks.refresh).toHaveBeenCalledOnce();
  expect(shown()).toHaveLength(2);
  expect(shown()[0]).toContain("transform");
  expect(shown()[0]).toContain("成功");
});

it("notices a run that was over before the first look", async () => {
  const { tick, polls } = await followed([ended()]);
  await tick();
  expect(mocks.refresh).toHaveBeenCalledOnce();
  expect(polls()).toBe(1);
});

it.each([
  ["the run has only finished steps", ended("unknown")],
  ["the history still ends with the previous run", { last_run_at: "2026-12-23 10:00:00" }],
  ["the history is empty", { last_run_at: "2026-12-23 10:00:00", runs: [] }],
])("waits for a late outcome while %s", async (_case, late) => {
  const { tick, polls } = await followed([{ running: true }, late, late, ended()]);
  await tick();
  await tick();
  await tick();
  expect(mocks.refresh).not.toHaveBeenCalled();
  await tick();
  expect(mocks.refresh).toHaveBeenCalledOnce();
  await tick(60_000);
  expect(polls()).toBe(4);
});

it("waits for a late outcome of a run that was over when the page read it first", async () => {
  // The history still ends with the previous run, which has an outcome of its own.
  const late = { last_run_at: "2026-12-23 10:00:00" };
  const { tick, polls } = await followed([late, ended()], detail("A", { job: job("A", late) }));
  await tick();
  expect(mocks.refresh).not.toHaveBeenCalled();
  await tick();
  expect(mocks.refresh).toHaveBeenCalledOnce();
  await tick(60_000);
  expect(polls()).toBe(2);
});

it("accepts an outcome that was there when the page read it first", async () => {
  const over = ended();
  const { tick, polls } = await followed([over], detail("A", { job: job("A", { last_run_at: over.last_run_at }), runs: over.runs }));
  await tick();
  expect(mocks.refresh).toHaveBeenCalledOnce();
  expect(polls()).toBe(1);
});

it("looks for the outcome soon after a long run, and gives up on an interrupted one", async () => {
  const { tick, polls } = await followed([{ running: true }]);
  await tick(660_000);
  const before = polls();
  vi.mocked(api.getSqlServerAgentJob).mockImplementation(async (_connection, id) => detail(id, { job: job(id), runs: ended("unknown").runs }));
  await tick(15_000 + 10_000);
  expect(polls()).toBe(before + 6);
  expect(mocks.refresh).toHaveBeenCalledOnce();
  await tick(60_000);
  expect(polls()).toBe(before + 6);
});

it("keeps following a job that starts again before the outcome was found", async () => {
  const { tick, polls } = await followed([{ running: true }, ended("unknown"), { running: true, runs: ended("unknown").runs }, { running: true }, ended("unknown"), ended("succeeded")]);
  await tick(8_000);
  expect(mocks.refresh).not.toHaveBeenCalled();
  await tick(60_000);
  expect(mocks.refresh).toHaveBeenCalledOnce();
  expect(polls()).toBeGreaterThan(5);
});

it("stops looking for the outcome when the page is closed", async () => {
  const { tick, polls } = await followed([{ running: true }, ended("unknown")]);
  await tick();
  await tick();
  expect(polls()).toBe(2);
  cleanup?.();
  cleanup = undefined;
  await tick(60_000);
  expect(polls()).toBe(2);
  expect(mocks.refresh).not.toHaveBeenCalled();
});

it("gives up on a job that never starts running", async () => {
  const { tick, polls } = await followed([{}]);
  await tick(60_000);
  expect(polls()).toBeLessThan(15);
  expect(mocks.refresh).toHaveBeenCalledOnce();
});

it("stops reading the state when the page is closed", async () => {
  const { tick, polls } = await followed([{ running: true }]);
  await tick();
  expect(polls()).toBe(1);
  cleanup?.();
  cleanup = undefined;
  await tick(60_000);
  expect(polls()).toBe(1);
});

it("survives a short interruption, but reports a lasting one", async () => {
  const { host, tick, polls } = await followed([{ running: true }]);
  vi.mocked(api.getSqlServerAgentJob).mockRejectedValueOnce(new Error("connection lost"));
  await tick();
  await tick();
  expect(host.querySelector("[role=alert]")).toBeNull();
  vi.mocked(api.getSqlServerAgentJob).mockRejectedValue(new Error("connection lost"));
  await tick(60_000);
  expect(host.querySelector("[role=alert]")?.textContent).toBe("connection lost");
  expect(polls()).toBe(5);
});
