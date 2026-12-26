import { createI18n } from "vue-i18n";
import { describe, expect, it } from "vitest";
import { sqlServerAgentEn, sqlServerAgentZhCN } from "@/i18n/locales/sqlServerAgentMessages";
import {
  buildSqlServerAgentJobScript,
  createSqlServerAgentJobDraft,
  createSqlServerAgentScheduleDraft,
  createSqlServerAgentStepDraft,
  encodeSqlServerAgentSchedule,
  encodeSqlServerAgentStepAction,
  isCaseSensitiveSqlServerCollation,
  moveSqlServerAgentStep,
  validateSqlServerAgentJob,
  validateSqlServerAgentSchedule,
  type SqlServerAgentJobDraft,
  type SqlServerAgentScheduleDraft,
} from "../sqlServerAgentJobCreate";
import { describeSqlServerAgentSchedule, describeSqlServerAgentStepAction } from "../sqlServerAgentJobs";
import { buildSqlServerCreateBatch, formatSqlServerCreateScript } from "../sqlServerCreateScript";

const i18n = createI18n({ legacy: false, locale: "zh-CN", messages: { "zh-CN": { sqlServerAgent: sqlServerAgentZhCN }, en: { sqlServerAgent: sqlServerAgentEn } } });
const t = (key: string, values?: Record<string, string | number>) => i18n.global.t(key, values ?? {});

const step = (name: string, patch = {}) => createSqlServerAgentStepDraft({ name, command: "SELECT 1", ...patch });
const schedule = (patch: Partial<SqlServerAgentScheduleDraft> = {}) => createSqlServerAgentScheduleDraft("2026-12-23", { name: "s", ...patch });
const job = (patch: Partial<SqlServerAgentJobDraft> = {}): SqlServerAgentJobDraft => ({ ...createSqlServerAgentJobDraft(), name: "nightly", ...patch });
const batch = (draft: SqlServerAgentJobDraft, login = "sa") => buildSqlServerCreateBatch(buildSqlServerAgentJobScript(draft, login));
const codes = (draft: SqlServerAgentJobDraft) => validateSqlServerAgentJob(draft).map((issue) => issue.code);

describe("job script", () => {
  it("is one transaction, both when executed and as a readable script", () => {
    const draft = job({ steps: [step("a")], schedules: [schedule()] });
    const sql = batch(draft);
    expect(sql.match(/BEGIN TRANSACTION;/g)).toHaveLength(1);
    expect(sql.match(/DECLARE @job_id/g)).toHaveLength(1);
    expect(sql.match(/msdb\.dbo\.sp_\w+(?=\n)/g)).toEqual(["msdb.dbo.sp_add_job", "msdb.dbo.sp_add_jobstep", "msdb.dbo.sp_update_job", "msdb.dbo.sp_add_jobschedule", "msdb.dbo.sp_add_jobserver"]);
    // @job_id would be lost behind a GO.
    expect(formatSqlServerCreateScript(buildSqlServerAgentJobScript(draft, "sa"))).toBe(`${sql}\nGO\n`);
  });

  it("uses nothing that SQL Server 2005 to 2008 R2 cannot parse", () => {
    const sql = batch(job({ steps: [step("a", { subsystem: "CmdExec", command: "dir C:\\\nnext" })], schedules: [schedule()] }));
    expect(sql).not.toMatch(/\bTHROW\b/);
    expect(sql).not.toMatch(/DECLARE [^;]*=/);
  });

  it("reports the original error after undoing everything", () => {
    const handler = batch(job()).split("BEGIN CATCH")[1]!;
    const order = ["ERROR_MESSAGE()", "ROLLBACK TRANSACTION;", "RAISERROR(N'%s', 16, 1, @dbx_error);", "END CATCH;", "SET XACT_ABORT OFF;"].map((text) => handler.indexOf(text));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(handler).toContain("ERROR_NUMBER()");
  });

  it("escapes every value", () => {
    const sql = batch(job({ name: "it's", description: "d'd", category: "c'c", owner: "o'o", steps: [step("s's", { command: "PRINT 'x'\nGO", database: "db'1" })], schedules: [schedule({ name: "p'p" })] }));
    for (const text of ["@job_name = N'it''s'", "@description = N'd''d'", "@category_name = N'c''c'", "@owner_login_name = N'o''o'", "@step_name = N's''s'", "@command = N'PRINT ''x''\nGO'", "@database_name = N'db''1'", "@name = N'p''p'"]) expect(sql).toContain(text);
  });

  it("keeps a backslash at the end of a line, which T-SQL would drop inside a literal", () => {
    const sql = batch(job({ steps: [step("a", { subsystem: "CmdExec", command: "dir 'C:\\\nnext\\\r\nlast" })] }));
    expect(sql).toContain("SET @text1 = CAST(N'' AS nvarchar(max)) + N'dir ''C:\\' + N'\nnext\\' + N'\r\nlast';");
    expect(sql).toContain("@command = @text1");
  });

  it("passes an owner only when it differs from the current login", () => {
    expect(batch(job({ owner: "sa" }))).not.toContain("@owner_login_name");
    expect(batch(job({ owner: "" }))).not.toContain("@owner_login_name");
    expect(batch(job({ owner: "app" }))).toContain("@owner_login_name = N'app'");
  });

  it("leaves out optional values and gives only T-SQL steps a database", () => {
    const sql = batch(job({ enabled: false, steps: [step("a", { subsystem: "PowerShell" })] }));
    expect(sql).toContain("@enabled = 0");
    expect(sql).toContain("@subsystem = N'PowerShell'");
    expect(sql).not.toMatch(/@description|@category_name|@database_name/);
    expect(batch(job())).not.toMatch(/sp_add_jobstep|sp_update_job/);
  });

  it("uses the position of the chosen start step", () => {
    const steps = [step("a"), step("b"), step("c")];
    expect(batch(job({ steps, startStepKey: steps[2]!.key }))).toContain("@start_step_id = 3");
    expect(batch(job({ steps: steps.slice(0, 2), startStepKey: steps[2]!.key }))).toContain("@start_step_id = 1");
  });

  it("writes schedule dates and times as numbers", () => {
    const sql = batch(job({ schedules: [schedule({ startTime: "02:30", hasEndDate: true, endDate: "2027-01-31" }), schedule({ type: "agentStart" })] }));
    expect(sql).toContain("@active_start_date = 20261223,\n    @active_end_date = 20270131,\n    @active_start_time = 23000,\n    @active_end_time = 235959;");
    expect(sql.split("sp_add_jobschedule\n")[2]!.split(";")[0]).not.toContain("@active");
  });
});

describe("steps", () => {
  it("encodes actions the way the job page reads them", () => {
    const [a, b, c] = [step("a"), step("b"), step("c")];
    const steps = [{ ...a!, onSuccess: `goto:${c!.key}` as const, onFailure: "quitSuccess" as const }, b!, { ...c!, onFailure: "next" as const }];
    const text = (index: number, outcome: "onSuccess" | "onFailure") => {
      const { action, stepId } = encodeSqlServerAgentStepAction(steps, index, outcome);
      return describeSqlServerAgentStepAction(action, stepId, t);
    };
    expect([text(0, "onSuccess"), text(0, "onFailure")]).toEqual(["转到步骤 3", "退出作业并报告成功"]);
    expect([text(1, "onSuccess"), text(1, "onFailure")]).toEqual(["转到下一步", "退出作业并报告失败"]);
    // Nothing follows the last step.
    expect([text(2, "onSuccess"), text(2, "onFailure")]).toEqual(["退出作业并报告成功", "退出作业并报告失败"]);
  });

  it("keeps jumps and the start step on the same step after reordering", () => {
    const target = step("target");
    const steps = [step("a", { onSuccess: `goto:${target.key}` }), step("b"), target];
    const moved = moveSqlServerAgentStep(steps, 2, -1);
    expect(moved.map((item) => item.name)).toEqual(["a", "target", "b"]);
    const sql = batch(job({ steps: moved, startStepKey: target.key }));
    expect(sql).toContain("@on_success_action = 4,\n    @on_success_step_id = 2");
    expect(sql).toContain("@start_step_id = 2");
    expect(moveSqlServerAgentStep(steps, 0, -1)).toEqual(steps);
    expect(moveSqlServerAgentStep(steps, 2, 1)).toEqual(steps);
  });

  it("reports a jump to a deleted step or to itself", () => {
    const target = step("target");
    const source = step("a", { onFailure: `goto:${target.key}` });
    expect(validateSqlServerAgentJob(job({ steps: [source, target] }))).toEqual([]);
    expect(validateSqlServerAgentJob(job({ steps: [source] }))).toEqual([{ page: "steps", code: "targetMissing", position: 1 }]);
    expect(codes(job({ steps: [{ ...target, onSuccess: `goto:${target.key}` }] }))).toEqual(["targetMissing"]);
  });

  it("requires names, commands and valid retry numbers", () => {
    expect(codes(job({ name: "  " }))).toEqual(["nameRequired"]);
    expect(codes(job({ steps: [step("", { command: " " })] }))).toEqual(["nameRequired", "commandRequired"]);
    expect(codes(job({ steps: [step("a"), step(" a ")] }))).toEqual(["duplicateName"]);
    expect(codes(job({ steps: [step("Load"), step("load")] }))).toEqual(["duplicateName"]);
    for (const patch of [{ retryAttempts: "" }, { retryAttempts: -1 }, { retryInterval: 1.5 }]) expect(codes(job({ steps: [step("a", patch)] }))).toEqual(["invalidNumber"]);
  });
});

describe("step names on a case-sensitive server", () => {
  it.each([
    ["Chinese_PRC_CI_AS", false],
    ["SQL_Latin1_General_CP1_CI_AS", false],
    ["", false],
    ["SQL_Latin1_General_CP1_CS_AS", true],
    ["Latin1_General_100_CS_AS_SC_UTF8", true],
    ["Latin1_General_BIN2", true],
    ["Latin1_General_BIN", true],
    ["Latin1_General_100_BIN2_UTF8", true],
  ])("%s", (collation, caseSensitive) => {
    expect(isCaseSensitiveSqlServerCollation(collation)).toBe(caseSensitive);
  });

  it("may differ in case only", () => {
    expect(validateSqlServerAgentJob(job({ steps: [step("Load"), step("load")] }), true)).toEqual([]);
    expect(validateSqlServerAgentJob(job({ steps: [step("load"), step("load")] }), true)).toHaveLength(1);
  });
});

describe("schedules", () => {
  const monthly = { frequency: "monthly", interval: 1 } as const;
  it.each([
    ["daily", { frequency: "daily", startTime: "02:30:00" }, { freq_type: 4, freq_interval: 1, freq_subday_type: 1, freq_recurrence_factor: 0 }, "每天，02:30:00 执行"],
    ["every 3 days", { frequency: "daily", interval: 3 }, { freq_type: 4, freq_interval: 3 }, "每 3 天，00:00:00 执行"],
    ["weekly", { weekdays: [5, 1] }, { freq_type: 8, freq_interval: 34, freq_recurrence_factor: 1 }, "每周的星期一、星期五，00:00:00 执行"],
    ["every 2 weeks", { interval: 2, weekdays: [0, 6] }, { freq_type: 8, freq_interval: 65, freq_recurrence_factor: 2 }, "每 2 周的星期日、星期六，00:00:00 执行"],
    ["day of month", { ...monthly, monthDay: 15 }, { freq_type: 16, freq_interval: 15, freq_recurrence_factor: 1 }, "每月第 15 天，00:00:00 执行"],
    ["relative weekday", { ...monthly, interval: 3, monthlyMode: "relative", relativeWeek: 16, relativeDay: 6 }, { freq_type: 32, freq_interval: 6, freq_relative_interval: 16, freq_recurrence_factor: 3 }, "每 3 个月的最后一个星期五，00:00:00 执行"],
    ["relative group", { ...monthly, monthlyMode: "relative", relativeWeek: 2, relativeDay: 9 }, { freq_type: 32, freq_interval: 9, freq_relative_interval: 2 }, "每月第二个工作日，00:00:00 执行"],
    ["hours", { frequency: "daily", subday: "hours", subdayInterval: 2, startTime: "08:00", endTime: "18:00" }, { freq_subday_type: 8, freq_subday_interval: 2, active_end_time: "18:00:00" }, "每天，08:00:00 至 18:00:00 之间每 2 小时执行"],
    ["minutes", { frequency: "daily", subday: "minutes", subdayInterval: 15 }, { freq_subday_type: 4, freq_subday_interval: 15 }, "每天，00:00:00 至 23:59:59 之间每 15 分钟执行"],
    ["seconds", { frequency: "daily", subday: "seconds", subdayInterval: 30 }, { freq_subday_type: 2, freq_subday_interval: 30 }, "每天，00:00:00 至 23:59:59 之间每 30 秒执行"],
    ["once", { type: "once", startTime: "09:05:10" }, { freq_type: 1, freq_interval: 0, freq_subday_type: 0, active_end_date: null }, "在 2026-12-23 09:05:10 执行一次"],
    ["agent start", { type: "agentStart" }, { freq_type: 64, freq_interval: 0, active_start_date: null }, "SQL Server 代理启动时"],
    ["idle", { type: "cpuIdle" }, { freq_type: 128, freq_interval: 0, active_start_time: null }, "CPU 空闲时"],
  ] as [string, Partial<SqlServerAgentScheduleDraft>, object, string][])("encodes %s so that the job page describes it the same way", (_name, patch, columns, text) => {
    const draft = schedule(patch);
    expect(validateSqlServerAgentSchedule(draft)).toEqual([]);
    const encoded = encodeSqlServerAgentSchedule(draft);
    expect(encoded).toMatchObject(columns);
    expect(describeSqlServerAgentSchedule(encoded, t, "zh-CN")).toBe(text);
  });

  it.each([
    [{ name: "" }, "nameRequired"],
    [{ weekdays: [] }, "noWeekday"],
    [{ interval: "" }, "invalidNumber"],
    [{ frequency: "monthly", monthDay: 32 }, "invalidNumber"],
    [{ subday: "seconds", subdayInterval: 9 }, "invalidNumber"],
    [{ subday: "hours", startTime: "08:00", endTime: "08:00:00" }, "sameTimes"],
    [{ startDate: "2026-02-30" }, "invalidDate"],
    [{ startDate: "" }, "invalidDate"],
    [{ startTime: "24:00" }, "invalidDate"],
    [{ hasEndDate: true, endDate: "2026-12-22" }, "endBeforeStart"],
    [{ hasEndDate: true, endDate: "" }, "invalidDate"],
  ] as [Partial<SqlServerAgentScheduleDraft>, string][])("rejects %o", (patch, code) => {
    expect(validateSqlServerAgentSchedule(schedule(patch))).toEqual([code]);
  });

  it("ignores fields that the chosen type does not use", () => {
    const unused = { weekdays: [], interval: "", startDate: "", startTime: "" };
    expect(validateSqlServerAgentSchedule(schedule({ type: "agentStart", ...unused }))).toEqual([]);
    expect(validateSqlServerAgentSchedule(schedule({ type: "once", weekdays: [], interval: "" }))).toEqual([]);
  });
});
