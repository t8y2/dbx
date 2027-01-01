import { createI18n } from "vue-i18n";
import { describe, expect, it } from "vitest";
import { sqlServerAgentEn, sqlServerAgentZhCN } from "@/i18n/locales/sqlServerAgentMessages";
import { sidebarTreeDisplayLabel, sidebarTreeSecondaryValue } from "@/lib/sidebar/sidebarTreeLabel";
import { canTreeNodeExpand } from "@/lib/sidebar/sidebarTreeItemLayout";
import { treeNodeRowAction } from "@/lib/sidebar/treeNodeClick";
import {
  buildSqlServerAgentJobNodes,
  buildSqlServerAgentRootNode,
  describeSqlServerAgentSchedule,
  describeSqlServerAgentStepAction,
  formatSqlServerAgentDuration,
  filterSqlServerAgentJobs,
  sortSqlServerAgentJobs,
  sqlServerAgentTreeAvailable,
  type SqlServerAgentInfo,
  type SqlServerAgentJob,
  type SqlServerAgentJobSchedule,
} from "@/lib/sqlserver/sqlServerAgentJobs";

const i18n = createI18n({ legacy: false, locale: "en", messages: { en: { sqlServerAgent: sqlServerAgentEn }, "zh-CN": { sqlServerAgent: sqlServerAgentZhCN } } });
const translator = (locale: "en" | "zh-CN") => (key: string, values?: Record<string, string | number>) => i18n.global.t(key, values ?? {}, { locale });
const t = translator("en");

const info: SqlServerAgentInfo = { supported: true, engine_edition: 3, service_status: "running", access: "tables" };
const job = (patch: Partial<SqlServerAgentJob>): SqlServerAgentJob => ({
  job_id: "A",
  name: "nightly",
  enabled: true,
  description: null,
  category: null,
  owner: null,
  start_step_id: 1,
  created_at: null,
  modified_at: null,
  running: false,
  last_run_status: null,
  last_run_at: null,
  last_run_duration_seconds: null,
  next_run_at: null,
  ...patch,
});
const schedule = (patch: Partial<SqlServerAgentJobSchedule>): SqlServerAgentJobSchedule => ({
  schedule_id: 1,
  name: "s",
  enabled: true,
  freq_type: 4,
  freq_interval: 1,
  freq_subday_type: 1,
  freq_subday_interval: 0,
  freq_relative_interval: 0,
  freq_recurrence_factor: 0,
  active_start_date: "2026-12-22",
  active_end_date: null,
  active_start_time: "02:00:00",
  active_end_time: "23:59:59",
  next_run_at: null,
  ...patch,
});

describe("formatSqlServerAgentDuration", () => {
  it.each([
    [0, "0:00:00"],
    [90, "0:01:30"],
    [3723, "1:02:03"],
    [123 * 3600 + 45 * 60 + 30, "123:45:30"],
    [null, "—"],
    [-1, "—"],
  ])("formats %s seconds as %s", (seconds, text) => {
    expect(formatSqlServerAgentDuration(seconds)).toBe(text);
  });
});

describe("describeSqlServerAgentSchedule", () => {
  const cases: Array<[Partial<SqlServerAgentJobSchedule>, string]> = [
    [{ freq_type: 1 }, "Once, on 2026-12-22 at 02:00:00"],
    [{}, "Every day, at 02:00:00"],
    [{ freq_interval: 3 }, "Every 3 days, at 02:00:00"],
    [{ freq_type: 8, freq_interval: 1 | 2 | 64, freq_recurrence_factor: 1 }, "Every week on Sunday, Monday, Saturday, at 02:00:00"],
    [{ freq_type: 8, freq_interval: 32, freq_recurrence_factor: 2 }, "Every 2 weeks on Friday, at 02:00:00"],
    [{ freq_type: 16, freq_interval: 15, freq_recurrence_factor: 1 }, "Every month on day 15, at 02:00:00"],
    // freq_interval is 1..7 for weekdays here, not the weekly bit mask.
    [{ freq_type: 32, freq_interval: 2, freq_relative_interval: 1, freq_recurrence_factor: 1 }, "Every month: first Monday, at 02:00:00"],
    [{ freq_type: 32, freq_interval: 9, freq_relative_interval: 16, freq_recurrence_factor: 3 }, "Every 3 months: last weekday, at 02:00:00"],
    [{ freq_type: 32, freq_interval: 2, freq_relative_interval: 0 }, "Unknown schedule"],
    [{ freq_subday_type: 4, freq_subday_interval: 15, active_start_time: "08:00:00", active_end_time: "18:00:00" }, "Every day, every 15 min between 08:00:00 and 18:00:00"],
    [{ freq_subday_type: 8, freq_subday_interval: 2 }, "Every day, every 2 h between 02:00:00 and 23:59:59"],
    [{ freq_type: 64 }, "When SQL Server Agent starts"],
    [{ freq_type: 128 }, "When the CPU is idle"],
    [{ freq_type: 0 }, "Unknown schedule"],
  ];
  it.each(cases)("describes %o", (patch, text) => {
    expect(describeSqlServerAgentSchedule(schedule(patch), t, "en")).toBe(text);
  });

  it("uses the UI language for weekdays", () => {
    expect(describeSqlServerAgentSchedule(schedule({ freq_type: 8, freq_interval: 2 | 8, freq_recurrence_factor: 1 }), translator("zh-CN"), "zh-CN")).toBe("每周的星期一、星期三，02:00:00 执行");
    expect(describeSqlServerAgentSchedule(schedule({ freq_type: 32, freq_interval: 6, freq_relative_interval: 16, freq_recurrence_factor: 1 }), translator("zh-CN"), "zh-CN")).toBe("每月最后一个星期五，02:00:00 执行");
  });
});

it("describes step transitions", () => {
  expect(describeSqlServerAgentStepAction(3, 0, t)).toBe("Go to the next step");
  expect(describeSqlServerAgentStepAction(4, 7, t)).toBe("Go to step 7");
  expect(describeSqlServerAgentStepAction(null, null, t)).toBe("—");
});

describe("sidebar", () => {
  it("is limited to the native driver and the grouped layout", () => {
    expect(sqlServerAgentTreeAvailable({ db_type: "sqlserver" }, "grouped")).toBe(true);
    expect(sqlServerAgentTreeAvailable({ db_type: "sqlserver" }, "simple")).toBe(false);
    expect(sqlServerAgentTreeAvailable({ db_type: "sqlserver", driver_profile: "sqlserver-legacy" }, "grouped")).toBe(false);
    expect(sqlServerAgentTreeAvailable({ db_type: "mysql" }, "grouped")).toBe(false);
    expect(sqlServerAgentTreeAvailable(undefined, "grouped")).toBe(false);
  });

  it("labels folders and shows a stopped service or missing permission", () => {
    const root = buildSqlServerAgentRootNode("c", { ...info, service_status: "stopped", access: "none" });
    const folder = root.children![0]!;
    const label = translator("zh-CN");
    expect([sidebarTreeDisplayLabel(root, label), sidebarTreeSecondaryValue(root, label)]).toEqual(["SQL Server 代理", "已停止"]);
    expect([sidebarTreeDisplayLabel(folder, label), sidebarTreeSecondaryValue(folder, label)]).toEqual(["作业", "无权限"]);
    const healthy = buildSqlServerAgentRootNode("c", info);
    expect(sidebarTreeSecondaryValue(healthy, label)).toBeUndefined();
    expect(sidebarTreeSecondaryValue(healthy.children![0]!, label)).toBeUndefined();
  });

  it("shows disabled jobs and the last outcome, and opens a job on click", () => {
    const nodes = buildSqlServerAgentJobNodes("c", [job({ enabled: false, last_run_status: "failed" }), job({ job_id: "B", running: true, last_run_status: "failed" }), job({ job_id: "C" })]);
    expect(nodes.map((node) => sidebarTreeSecondaryValue(node, t))).toEqual(["Disabled · Failed", "Running", "Never run"]);
    expect(new Set(nodes.map((node) => node.id)).size).toBe(3);
    expect(canTreeNodeExpand("sqlserver-agent-job")).toBe(false);
    expect(treeNodeRowAction("sqlserver-agent-job", false)).toBe("toggle");
  });

  it("keeps loaded jobs when the connection children are rebuilt", () => {
    const root = buildSqlServerAgentRootNode("c", info);
    root.isExpanded = true;
    root.children![0]!.isExpanded = true;
    root.children![0]!.children = buildSqlServerAgentJobNodes("c", [job({})]);
    const rebuilt = buildSqlServerAgentRootNode("c", info, root);
    expect(rebuilt.isExpanded).toBe(true);
    expect(rebuilt.children![0]).toMatchObject({ isExpanded: true, children: [{ label: "nightly" }] });
  });
});

const localeNames = ["az", "en", "es", "fr", "id", "it", "ja", "ko", "pl", "pt-BR", "ru", "th", "tr", "zh-CN", "zh-TW"];
it.each(localeNames)("registers the messages in %s", async (name) => {
  const locale = (await import(`../../../i18n/locales/${name}.ts`)).default as { sqlServerAgent: Record<string, unknown> };
  expect(Object.keys(locale.sqlServerAgent)).toEqual(Object.keys(sqlServerAgentEn));
  if (name !== "en") expect(locale.sqlServerAgent.unsupported).not.toBe(sqlServerAgentEn.unsupported);
});

describe("job activity", () => {
  const jobs = [
    job({ job_id: "1", name: "b10", last_run_status: "failed", last_run_at: "2026-12-20 01:00:00" }),
    job({ job_id: "2", name: "b9", enabled: false, running: true, last_run_status: "succeeded", last_run_at: "2026-12-21 01:00:00" }),
    job({ job_id: "3", name: "a", last_run_status: null, last_run_at: null }),
  ];
  const names = (list: SqlServerAgentJob[]) => list.map((item) => item.name);

  it("sorts names naturally and keeps jobs without a value at the end", () => {
    expect(names(sortSqlServerAgentJobs(jobs, { key: "name", descending: false }, t, "en"))).toEqual(["a", "b9", "b10"]);
    expect(names(sortSqlServerAgentJobs(jobs, { key: "lastRun", descending: false }, t, "en"))).toEqual(["b10", "b9", "a"]);
    expect(names(sortSqlServerAgentJobs(jobs, { key: "lastRun", descending: true }, t, "en"))).toEqual(["b9", "b10", "a"]);
    expect(names(sortSqlServerAgentJobs(jobs, { key: "running", descending: false }, t, "en"))).toEqual(["b9", "a", "b10"]);
  });

  it("filters by state and last outcome", () => {
    expect(names(filterSqlServerAgentJobs(jobs, { enabled: "disabled", result: "all" }))).toEqual(["b9"]);
    expect(names(filterSqlServerAgentJobs(jobs, { enabled: "enabled", result: "failed" }))).toEqual(["b10"]);
    expect(names(filterSqlServerAgentJobs(jobs, { enabled: "all", result: "never" }))).toEqual(["a"]);
  });

  it("has its own node after the jobs, which opens on click", () => {
    const root = buildSqlServerAgentRootNode("c", info);
    expect(root.children!.map((node) => node.type)).toEqual(["sqlserver-agent-jobs", "sqlserver-agent-activity"]);
    expect(sidebarTreeDisplayLabel(root.children![1]!, translator("zh-CN"))).toBe("作业活动监视器");
    expect(canTreeNodeExpand("sqlserver-agent-activity")).toBe(false);
    expect(treeNodeRowAction("sqlserver-agent-activity", false)).toBe("toggle");
  });
});
