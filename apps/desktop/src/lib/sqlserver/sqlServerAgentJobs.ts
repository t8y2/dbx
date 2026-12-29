import type { ConnectionConfig, TreeNode } from "@/types/database";
import { sqlServerUsesLegacyCompatibility } from "@/lib/connection/sqlServerLegacyCompatibility";

// Mirrors crates/dbx-driver-sqlserver/src/agent_jobs.rs. Timestamps are the server's local time.
export type SqlServerAgentServiceStatus = "running" | "stopped" | "starting" | "stopping" | "paused" | "unknown";
export type SqlServerAgentAccess = "tables" | "procedures" | "none";
export type SqlServerAgentRunStatus = "failed" | "succeeded" | "retry" | "canceled" | "in_progress" | "unknown";

export interface SqlServerAgentInfo {
  supported: boolean;
  engine_edition: number | null;
  service_status: SqlServerAgentServiceStatus;
  access: SqlServerAgentAccess;
}

export interface SqlServerAgentJob {
  job_id: string;
  name: string;
  enabled: boolean;
  description: string | null;
  category: string | null;
  owner: string | null;
  start_step_id: number | null;
  created_at: string | null;
  modified_at: string | null;
  running: boolean;
  last_run_status: SqlServerAgentRunStatus | null;
  last_run_at: string | null;
  last_run_duration_seconds: number | null;
  next_run_at: string | null;
  /** Goes up with every change of the job or its steps. */
  version: number | null;
  /** Copied from a master server, which is the only place where it can be changed. */
  from_master_server: boolean;
  can_edit: boolean;
  /** Start, stop, enable and disable. */
  can_operate: boolean;
}

export interface SqlServerAgentJobList {
  info: SqlServerAgentInfo;
  jobs: SqlServerAgentJob[];
}

export interface SqlServerAgentJobStep {
  step_id: number;
  name: string;
  subsystem: string;
  command: string | null;
  database_name: string | null;
  database_user_name: string | null;
  on_success_action: number | null;
  on_success_step_id: number | null;
  on_fail_action: number | null;
  on_fail_step_id: number | null;
  retry_attempts: number;
  retry_interval_minutes: number;
  last_run_status: SqlServerAgentRunStatus | null;
  last_run_at: string | null;
  last_run_duration_seconds: number | null;
  additional_parameters: string | null;
  cmdexec_success_code: number;
  server: string | null;
  os_run_priority: number;
  output_file_name: string | null;
  flags: number;
  proxy_id: number | null;
}

export interface SqlServerAgentJobSchedule {
  schedule_id: number;
  name: string;
  enabled: boolean;
  freq_type: number;
  freq_interval: number;
  freq_subday_type: number;
  freq_subday_interval: number;
  freq_relative_interval: number;
  freq_recurrence_factor: number;
  active_start_date: string | null;
  active_end_date: string | null;
  active_start_time: string | null;
  active_end_time: string | null;
  next_run_at: string | null;
  /** Number of jobs that use the schedule, including this one. */
  job_count: number;
  /** Increases with every change; null when the login cannot read it. */
  version: number | null;
}

export interface SqlServerAgentStepRun {
  instance_id: number;
  step_id: number;
  step_name: string;
  status: SqlServerAgentRunStatus;
  started_at: string | null;
  duration_seconds: number | null;
  retries_attempted: number;
  message: string | null;
}

export interface SqlServerAgentJobRun {
  instance_id: number;
  status: SqlServerAgentRunStatus;
  started_at: string | null;
  duration_seconds: number | null;
  message: string | null;
  steps: SqlServerAgentStepRun[];
}

export interface SqlServerAgentJobDetail {
  info: SqlServerAgentInfo;
  job: SqlServerAgentJob;
  steps: SqlServerAgentJobStep[];
  schedules: SqlServerAgentJobSchedule[];
  runs: SqlServerAgentJobRun[];
  history_row_limit: number;
  history_truncated: boolean;
}

export interface SqlServerAgentHistoryQuery {
  job_id?: string;
  status?: SqlServerAgentRunStatus;
  /** First and last day on which the run started, `YYYY-MM-DD`. */
  from_date?: string;
  to_date?: string;
  /** `next_before` of the previous page. */
  before?: number;
  page_size?: number;
}

export interface SqlServerAgentHistoryRun {
  instance_id: number;
  job_id: string;
  job_name: string;
  status: SqlServerAgentRunStatus;
  started_at: string | null;
  duration_seconds: number | null;
  message: string | null;
}

export interface SqlServerAgentHistoryPage {
  info: SqlServerAgentInfo;
  runs: SqlServerAgentHistoryRun[];
  next_before: number | null;
  /** Older matching runs may exist, but this login cannot page to them. */
  depth_limited: boolean;
}

export interface SqlServerAgentRunQuery {
  job_id: string;
  instance_id: number;
  started_at?: string;
  duration_seconds?: number;
}

export interface SqlServerAgentRunSteps {
  steps: SqlServerAgentStepRun[];
  truncated: boolean;
}

/** What the Agent page shows: one job, or one of the views over all jobs. */
export type SqlServerAgentListView = "activity" | "history";
export interface SqlServerAgentPageTarget {
  jobId?: string;
  /** Without a job: the view over all jobs. With a job, `history` opens its history tab. */
  view?: SqlServerAgentListView;
}

export const SQLSERVER_AGENT_HISTORY_ROWS = 500;
export const SQLSERVER_AGENT_MAX_HISTORY_ROWS = 5000;

type Translate = (key: string, values?: Record<string, string | number>) => string;

/** The legacy compatibility driver and the simple sidebar keep their previous layout. */
export function sqlServerAgentTreeAvailable(config: Pick<ConnectionConfig, "db_type" | "driver_profile"> | undefined, objectDisplay: "grouped" | "simple"): boolean {
  return config?.db_type === "sqlserver" && !sqlServerUsesLegacyCompatibility(config) && objectDisplay !== "simple";
}

export function sqlServerAgentRootId(connectionId: string): string {
  return `${connectionId}:__sqlserver_agent`;
}

export function sqlServerAgentJobsFolderId(connectionId: string): string {
  return `${sqlServerAgentRootId(connectionId)}:jobs`;
}

export function buildSqlServerAgentRootNode(connectionId: string, info: SqlServerAgentInfo, existing?: TreeNode): TreeNode {
  const folderId = sqlServerAgentJobsFolderId(connectionId);
  const folder = existing?.children?.find((child) => child.id === folderId);
  return {
    id: sqlServerAgentRootId(connectionId),
    label: "sqlServerAgent.title",
    type: "sqlserver-agent",
    connectionId,
    database: "",
    isExpanded: existing?.isExpanded ?? false,
    sqlServerAgent: { serviceStatus: info.service_status },
    children: [
      {
        ...folder,
        id: folderId,
        label: "sqlServerAgent.jobs",
        type: "sqlserver-agent-jobs",
        connectionId,
        database: "",
        isExpanded: folder?.isExpanded ?? false,
        sqlServerAgent: { accessDenied: info.access === "none" },
        children: folder?.children ?? [],
      },
      {
        id: `${sqlServerAgentRootId(connectionId)}:activity`,
        label: "sqlServerAgent.activity.title",
        type: "sqlserver-agent-activity",
        connectionId,
        database: "",
        isExpanded: false,
      },
    ],
  };
}

export function buildSqlServerAgentJobNodes(connectionId: string, jobs: readonly SqlServerAgentJob[]): TreeNode[] {
  return jobs.map((job) => ({
    id: `${sqlServerAgentJobsFolderId(connectionId)}:${job.job_id}`,
    label: job.name,
    type: "sqlserver-agent-job" as const,
    connectionId,
    database: "",
    isExpanded: false,
    sqlServerAgent: { jobId: job.job_id, enabled: job.enabled, running: job.running, lastRunStatus: job.last_run_status, canEdit: job.can_edit, canOperate: job.can_operate, fromMasterServer: job.from_master_server },
  }));
}

/** The nodes only exist on editions with an Agent, so only the access to msdb is left to check. */
export function canCreateSqlServerAgentJob(node: Pick<TreeNode, "type" | "sqlServerAgent" | "children">): boolean {
  const folder = node.type === "sqlserver-agent" ? node.children?.find((child) => child.type === "sqlserver-agent-jobs") : node;
  return folder?.type === "sqlserver-agent-jobs" && !folder.sqlServerAgent?.accessDenied;
}

export function sqlServerAgentTargetForNode(node: Pick<TreeNode, "type" | "sqlServerAgent">, view: SqlServerAgentListView = "activity"): SqlServerAgentPageTarget {
  return node.type === "sqlserver-agent-job" ? { jobId: node.sqlServerAgent?.jobId, view } : { view };
}

/** Muted text behind the sidebar label. */
export function sqlServerAgentNodeStatus(node: Pick<TreeNode, "type" | "sqlServerAgent">, t: Translate): string | undefined {
  const state = node.sqlServerAgent;
  if (!state) return undefined;
  if (node.type === "sqlserver-agent") return state.serviceStatus && state.serviceStatus !== "running" && state.serviceStatus !== "unknown" ? t(`sqlServerAgent.serviceStatus.${state.serviceStatus}`) : undefined;
  if (node.type === "sqlserver-agent-jobs") return state.accessDenied ? t("sqlServerAgent.noPermissionShort") : undefined;
  if (node.type !== "sqlserver-agent-job") return undefined;
  const outcome = state.running ? t("sqlServerAgent.runStatus.in_progress") : state.lastRunStatus ? t(`sqlServerAgent.runStatus.${state.lastRunStatus}`) : t("sqlServerAgent.neverRun");
  return [state.enabled === false ? t("sqlServerAgent.disabled") : "", outcome].filter(Boolean).join(" · ");
}

export function sqlServerAgentJobIconColor(node: Pick<TreeNode, "sqlServerAgent">): string {
  const state = node.sqlServerAgent;
  if (state?.enabled === false) return "text-muted-foreground";
  if (state?.running) return "text-blue-500";
  if (state?.lastRunStatus === "failed") return "text-red-500";
  return state?.lastRunStatus === "succeeded" ? "text-emerald-500" : "text-orange-400";
}

export type SqlServerAgentJobSortKey = "name" | "enabled" | "running" | "lastResult" | "lastRun" | "nextRun" | "category";
export interface SqlServerAgentJobSort {
  key: SqlServerAgentJobSortKey;
  descending: boolean;
}

const JOB_SORT_VALUES: Record<SqlServerAgentJobSortKey, (job: SqlServerAgentJob, t: Translate) => string | number | null> = {
  name: (job) => job.name,
  enabled: (job) => (job.enabled ? 0 : 1),
  running: (job) => (job.running ? 0 : 1),
  lastResult: (job, t) => job.last_run_status && t(`sqlServerAgent.runStatus.${job.last_run_status}`),
  lastRun: (job) => job.last_run_at,
  nextRun: (job) => job.next_run_at,
  category: (job) => job.category,
};

/** Jobs without a value stay at the end in both directions; equal jobs are sorted by name. */
export function sortSqlServerAgentJobs(jobs: readonly SqlServerAgentJob[], sort: SqlServerAgentJobSort, t: Translate, locale: string): SqlServerAgentJob[] {
  const collator = new Intl.Collator(locale, { numeric: true, sensitivity: "base" });
  const value = JOB_SORT_VALUES[sort.key];
  return [...jobs].sort((left, right) => {
    const [a, b] = [value(left, t), value(right, t)];
    let order = 0;
    if (a == null || b == null) order = Number(a == null) - Number(b == null);
    else {
      order = typeof a === "number" && typeof b === "number" ? a - b : collator.compare(String(a), String(b));
      if (sort.descending) order = -order;
    }
    return order || collator.compare(left.name, right.name);
  });
}

export type SqlServerAgentResultFilter = "all" | "never" | SqlServerAgentRunStatus;

export function filterSqlServerAgentJobs(jobs: readonly SqlServerAgentJob[], filter: { enabled: "all" | "enabled" | "disabled"; result: SqlServerAgentResultFilter }): SqlServerAgentJob[] {
  return jobs.filter((job) => (filter.enabled === "all" || job.enabled === (filter.enabled === "enabled")) && (filter.result === "all" || (job.last_run_status ?? "never") === filter.result));
}

/** `H:MM:SS`, with as many hour digits as needed. */
export function formatSqlServerAgentDuration(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return "—";
  const total = Math.floor(seconds);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${Math.floor(total / 3600)}:${pad(Math.floor(total / 60) % 60)}:${pad(total % 60)}`;
}

/** `day` counts from 0 = Sunday, like Date.getDay(). */
export function sqlServerAgentWeekdayName(day: number, locale: string): string {
  // 2023-01-01 was a Sunday.
  return new Intl.DateTimeFormat(locale, { weekday: "long", timeZone: "UTC" }).format(new Date(Date.UTC(2023, 0, 1 + day)));
}

const RELATIVE_WEEKS: Record<number, string> = { 1: "first", 2: "second", 4: "third", 8: "fourth", 16: "last" };
const RELATIVE_DAY_GROUPS: Record<number, string> = { 8: "day", 9: "weekday", 10: "weekendDay" };
const SUBDAY_UNITS: Record<number, string> = { 2: "everySeconds", 4: "everyMinutes", 8: "everyHours" };

/** Describes the `freq_*` columns of `msdb.dbo.sysschedules` in the UI language. */
export function describeSqlServerAgentSchedule(schedule: SqlServerAgentJobSchedule, t: Translate, locale: string): string {
  const key = (name: string) => `sqlServerAgent.schedule.${name}`;
  const startTime = schedule.active_start_time ?? "00:00:00";
  const every = Math.max(1, schedule.freq_recurrence_factor);
  let days: string;
  switch (schedule.freq_type) {
    case 1:
      return t(key("once"), { date: schedule.active_start_date ?? "—", time: startTime });
    case 4: {
      const interval = Math.max(1, schedule.freq_interval);
      days = interval === 1 ? t(key("daily")) : t(key("dailyN"), { n: interval });
      break;
    }
    case 8: {
      const names = [0, 1, 2, 3, 4, 5, 6].filter((day) => schedule.freq_interval & (1 << day)).map((day) => sqlServerAgentWeekdayName(day, locale));
      const list = names.join(/^(zh|ja)/.test(locale) ? "、" : ", ");
      days = every === 1 ? t(key("weekly"), { days: list }) : t(key("weeklyN"), { n: every, days: list });
      break;
    }
    case 16:
      days = every === 1 ? t(key("monthly"), { day: schedule.freq_interval }) : t(key("monthlyN"), { n: every, day: schedule.freq_interval });
      break;
    case 32: {
      const week = RELATIVE_WEEKS[schedule.freq_relative_interval];
      const group = RELATIVE_DAY_GROUPS[schedule.freq_interval];
      if (!week || (!group && !(schedule.freq_interval >= 1 && schedule.freq_interval <= 7))) return t(key("unknown"));
      const values = { week: t(key(`weeks.${week}`)), day: group ? t(key(`dayGroups.${group}`)) : sqlServerAgentWeekdayName(schedule.freq_interval - 1, locale) };
      days = every === 1 ? t(key("monthlyRelative"), values) : t(key("monthlyRelativeN"), { ...values, n: every });
      break;
    }
    case 64:
      return t(key("agentStart"));
    case 128:
      return t(key("cpuIdle"));
    default:
      return t(key("unknown"));
  }
  const unit = SUBDAY_UNITS[schedule.freq_subday_type];
  const time = unit ? t(key(unit), { n: schedule.freq_subday_interval, start: startTime, end: schedule.active_end_time ?? "23:59:59" }) : t(key("at"), { time: startTime });
  return t(key("combined"), { days, time });
}

/** What happens after a step: 1 and 2 end the job, 3 continues, 4 jumps to `stepId`. */
export function describeSqlServerAgentStepAction(action: number | null, stepId: number | null, t: Translate): string {
  switch (action) {
    case 1:
      return t("sqlServerAgent.actions.quitSuccess");
    case 2:
      return t("sqlServerAgent.actions.quitFailure");
    case 3:
      return t("sqlServerAgent.actions.nextStep");
    case 4:
      return t("sqlServerAgent.actions.goToStep", { step: stepId ?? "?" });
    default:
      return "—";
  }
}
