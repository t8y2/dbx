import { describe, expect, it } from "vitest";
import { createSqlServerAgentScheduleDraft, createSqlServerAgentStepDraft, encodeSqlServerAgentSchedule, moveSqlServerAgentStep, type SqlServerAgentJobDraft } from "../sqlServerAgentJobCreate";
import {
  buildSqlServerAgentJobEditScript,
  canEditSqlServerAgentSchedule,
  changedSharedSqlServerAgentSchedules,
  hasMovedSqlServerAgentSteps,
  isSqlServerAgentJobChangedError,
  isSqlServerAgentScheduleChangedError,
  sqlServerAgentJobToDraft,
  sqlServerAgentScheduleToDraft,
  validateSqlServerAgentJobEdit,
} from "../sqlServerAgentJobEdit";
import type { SqlServerAgentInfo, SqlServerAgentJob, SqlServerAgentJobDetail, SqlServerAgentJobSchedule, SqlServerAgentJobStep } from "../sqlServerAgentJobs";

const TODAY = "2026-12-23";
const ID = "0F1E2D3C-0000-0000-0000-000000000001";
const info: SqlServerAgentInfo = { supported: true, engine_edition: 3, service_status: "running", access: "tables" };

const step = (id: number, name: string, patch: Partial<SqlServerAgentJobStep> = {}): SqlServerAgentJobStep => ({
  step_id: id,
  name,
  subsystem: "TSQL",
  command: `EXEC ${name}`,
  database_name: "sales",
  database_user_name: null,
  on_success_action: 3,
  on_success_step_id: 0,
  on_fail_action: 2,
  on_fail_step_id: 0,
  retry_attempts: 0,
  retry_interval_minutes: 0,
  last_run_status: null,
  last_run_at: null,
  last_run_duration_seconds: null,
  additional_parameters: null,
  cmdexec_success_code: 0,
  server: null,
  os_run_priority: 0,
  output_file_name: null,
  flags: 0,
  proxy_id: null,
  ...patch,
});
const schedule = (id: number, patch: Partial<SqlServerAgentJobSchedule> = {}): SqlServerAgentJobSchedule => ({
  schedule_id: id,
  name: `schedule ${id}`,
  enabled: true,
  freq_type: 8,
  freq_interval: 62,
  freq_subday_type: 1,
  freq_subday_interval: 0,
  freq_relative_interval: 0,
  freq_recurrence_factor: 1,
  active_start_date: "2020-01-31",
  active_end_date: null,
  active_start_time: "02:30:00",
  active_end_time: "23:59:59",
  next_run_at: null,
  job_count: 1,
  version: 7,
  ...patch,
});
/** Everything the form does not show, in one step. */
const HIDDEN = { subsystem: "CmdExec", database_name: null, additional_parameters: "extra", cmdexec_success_code: 3, server: "olap", database_user_name: "runner", os_run_priority: 1, output_file_name: "C:\\log\\out.txt", flags: 42, proxy_id: 7 };
function detail(patch: Partial<SqlServerAgentJobDetail> = {}, job: Partial<SqlServerAgentJob> = {}): SqlServerAgentJobDetail {
  return {
    info,
    job: { job_id: ID, name: "nightly", enabled: true, description: "line 1\r\nline 2", category: "[Uncategorized (Local)]", owner: "app", start_step_id: 1, version: 5, from_master_server: false, can_edit: true, can_operate: true, ...job } as SqlServerAgentJob,
    // a jumps to d on failure, c jumps back to a.
    steps: [step(1, "a", { on_fail_action: 4, on_fail_step_id: 4 }), step(2, "b", HIDDEN), step(3, "c", { on_success_action: 4, on_success_step_id: 1 }), step(4, "d", { on_success_action: 1 })],
    schedules: [schedule(11), schedule(12, { job_count: 3 })],
    runs: [],
    history_row_limit: 1,
    history_truncated: false,
    ...patch,
  };
}

function open(original = detail()) {
  const source = { detail: original, draft: sqlServerAgentJobToDraft(original, TODAY) };
  return { source, draft: structuredClone(source.draft) };
}
type Edit = (draft: SqlServerAgentJobDraft) => void;
function edit(change: Edit, original = detail()) {
  const { source, draft } = open(original);
  change(draft);
  const script = buildSqlServerAgentJobEditScript(source, draft);
  return { source, draft, sql: script?.statements[0] ?? "", calls: parse(script?.statements[0] ?? "") };
}

interface Call {
  procedure: string;
  parameters: Record<string, string | number>;
}
/** Reads the generated text back the way T-SQL does. */
function parse(sql: string): Call[] {
  const literal = /N'((?:[^']|'')*)'/g;
  const unquote = (text: string) => [...text.replace(/\\\r?\n/g, "").matchAll(literal)].map((match) => match[1]!.replaceAll("''", "'")).join("");
  const variables = new Map([...sql.matchAll(/SET (@text\d+) = CAST\(N'' AS nvarchar\(max\)\) \+ ((?:N'(?:[^']|'')*'(?: \+ )?)+);/g)].map((match) => [match[1]!, unquote(match[2]!)]));
  return [...sql.matchAll(/EXEC @result = msdb\.dbo\.(\w+)\n {4}((?:@\w+ = (?:N'(?:[^']|'')*'|[^,;']+)(?:,\n {4})?)+);/g)].map((match) => ({
    procedure: match[1]!,
    parameters: Object.fromEntries([...match[2]!.matchAll(/@(\w+) = (N'(?:[^']|'')*'|[^,;']+)/g)].map(([, name, value]) => [name!, value!.startsWith("N'") ? unquote(value!) : (variables.get(value!) ?? (value === "@job_id" ? ID : value!.startsWith("@") ? value! : Number(value)))])),
  }));
}

/** The documented effect of the msdb procedures on the steps, including the automatic renumbering. */
function applySteps(original: SqlServerAgentJobDetail, calls: Call[]) {
  let steps = original.steps.map((item) => ({ ...item }));
  let start = original.job.start_step_id;
  const columns: Record<string, keyof SqlServerAgentJobStep> = { step_name: "name", retry_interval: "retry_interval_minutes" };
  const assign = (target: SqlServerAgentJobStep, { job_id: _job, step_id: _step, ...values }: Call["parameters"]) => {
    for (const [name, value] of Object.entries(values)) (target as unknown as Record<string, unknown>)[columns[name] ?? name] = value;
    if (steps.filter((item) => item !== target && item.name.toLowerCase() === target.name.toLowerCase()).length) throw new Error(`duplicate step name ${target.name}`);
  };
  const shift = (from: number, by: number) => {
    for (const item of steps) {
      if (item.on_success_step_id! >= from) item.on_success_step_id! += by;
      if (item.on_fail_step_id! >= from) item.on_fail_step_id! += by;
    }
  };
  for (const { procedure, parameters } of calls) {
    const id = Number(parameters.step_id);
    if (procedure === "sp_delete_jobstep") {
      if (!steps[id - 1]) throw new Error(`no step ${id}`);
      steps.splice(id - 1, 1);
      for (const item of steps) {
        if (item.on_success_step_id === id) Object.assign(item, { on_success_action: 1, on_success_step_id: 0 });
        if (item.on_fail_step_id === id) Object.assign(item, { on_fail_action: 2, on_fail_step_id: 0 });
      }
      shift(id + 1, -1);
    } else if (procedure === "sp_add_jobstep") {
      if (id < 1 || id > steps.length + 1) throw new Error(`invalid position ${id}`);
      shift(id, 1);
      const added = step(id, "", { command: null, database_name: null, on_success_action: 1 });
      steps = [...steps.slice(0, id - 1), added, ...steps.slice(id - 1)];
      assign(added, parameters);
    } else if (procedure === "sp_update_jobstep") assign(steps[id - 1]!, parameters);
    else if (procedure === "sp_update_job" && parameters.start_step_id) start = Number(parameters.start_step_id);
    steps.forEach((item, index) => (item.step_id = index + 1));
  }
  return { steps, start };
}

/** Steps with their jumps by name, so that positions do not matter for the comparison. */
function described(draft: SqlServerAgentJobDraft) {
  const target = (action: string) => (action.startsWith("goto:") ? `goto ${draft.steps.find((item) => action === `goto:${item.key}`)?.name}` : action);
  const last = draft.steps.length - 1;
  const ending = (action: string, index: number, quit: string) => (action === "next" && index === last ? quit : target(action));
  return draft.steps.map((item, index) => ({ name: item.name, command: item.command.replaceAll("\r\n", "\n"), success: ending(item.onSuccess, index, "quitSuccess"), failure: ending(item.onFailure, index, "quitFailure"), retries: [Number(item.retryAttempts), Number(item.retryInterval)] }));
}

function expectSteps(change: Edit, original = detail()) {
  const { draft, calls } = edit(change, original);
  const result = applySteps(original, calls);
  const saved = sqlServerAgentJobToDraft({ ...original, steps: result.steps }, TODAY);
  expect(described(saved)).toEqual(described(draft));
  const startKey = draft.steps.some((item) => item.key === draft.startStepKey) ? draft.startStepKey : draft.steps[0]?.key;
  if (draft.steps.length) expect(result.steps[result.start! - 1]?.name).toBe(draft.steps.find((item) => item.key === startKey)!.name);
  return { result, calls };
}

const find = (draft: SqlServerAgentJobDraft, name: string) => draft.steps.find((item) => item.name === name)!;
const HIDDEN_COLUMNS = ["subsystem", "database_name", "additional_parameters", "cmdexec_success_code", "server", "database_user_name", "os_run_priority", "output_file_name", "flags", "proxy_id"] as const;

describe("unchanged jobs", () => {
  it("has nothing to save, also when a value is typed back in", () => {
    const change: Edit = (draft) => {
      draft.name = "x";
      draft.name = "nightly";
      // A text area drops the carriage return, a number field returns text.
      draft.description = "line 1\nline 2";
      draft.steps[0]!.retryAttempts = "0";
      draft.schedules[0]!.startTime = "02:30";
    };
    expect(edit(change).sql).toBe("");
  });

  it("does not normalize what the server stores differently", () => {
    // Continues after the last step, and leftovers of an earlier schedule type.
    const original = detail({ steps: [step(1, "a", { on_fail_action: 3 })], schedules: [schedule(1, { freq_type: 4, freq_interval: 1, freq_recurrence_factor: 9, freq_subday_interval: 5 }), schedule(2, { freq_type: 64, freq_subday_type: 4 })] });
    expect(edit(() => {}, original).sql).toBe("");
  });
});

describe("general page", () => {
  it("writes only what was changed", () => {
    const { calls } = edit((draft) => {
      draft.enabled = false;
      draft.category = "Report";
    });
    expect(calls).toEqual([{ procedure: "sp_update_job", parameters: { job_id: ID, enabled: 0, category_name: "Report" } }]);
  });

  it("renames, changes the owner and keeps the line breaks of the description", () => {
    const { calls } = edit((draft) => {
      draft.name = " it's new ";
      draft.owner = "sa";
      draft.description = "line 1\nline 2\nline 3";
    });
    expect(calls).toEqual([{ procedure: "sp_update_job", parameters: { job_id: ID, new_name: "it's new", description: "line 1\r\nline 2\r\nline 3", owner_login_name: "sa" } }]);
  });

  it("can clear the description and go back to the default category", () => {
    const { calls } = edit(
      (draft) => {
        draft.description = " ";
        draft.category = "";
      },
      detail({}, { category: "Report" }),
    );
    expect(calls[0]!.parameters).toEqual({ job_id: ID, description: "", category_name: "[Uncategorized (Local)]" });
  });

  it("runs in one transaction that stops when the job was changed meanwhile", () => {
    const { sql } = edit((draft) => (draft.enabled = false));
    expect(sql.match(/BEGIN TRANSACTION;/g)).toHaveLength(1);
    expect(sql.indexOf("version_number = 5")).toBeGreaterThan(sql.indexOf("BEGIN TRANSACTION;"));
    expect(sql.indexOf("version_number = 5")).toBeLessThan(sql.indexOf("sp_update_job"));
    const message = /version_number = 5\) RAISERROR\(N'([^']+)'/.exec(sql)![1]!;
    expect(isSqlServerAgentJobChangedError(`Token error: '${message}' on server`)).toBe(true);
    expect(isSqlServerAgentJobChangedError("Login failed")).toBe(false);
    expect(edit((draft) => (draft.enabled = false), detail({}, { version: null })).sql).not.toContain("version_number");
  });
});

describe("steps", () => {
  it("updates only the changed values of a step", () => {
    const { calls } = expectSteps((draft) => {
      find(draft, "b").retryAttempts = "3";
      find(draft, "d").command = "dir C:\\\nnext";
    });
    expect(calls).toEqual([
      { procedure: "sp_update_jobstep", parameters: { job_id: ID, step_id: 2, retry_attempts: 3 } },
      { procedure: "sp_update_jobstep", parameters: { job_id: ID, step_id: 4, command: "dir C:\\\nnext" } },
    ]);
  });

  it("keeps the Windows line breaks of an edited command", () => {
    const { calls } = edit((draft) => (draft.steps[0]!.command = "A\nB\nC"), detail({ steps: [step(1, "a", { command: "A\r\nB" })] }));
    expect(calls[0]!.parameters.command).toBe("A\r\nB\r\nC");
  });

  it.each<[string, Edit]>([
    ["moves a step up", (draft) => (draft.steps = moveSqlServerAgentStep(draft.steps, 3, -1))],
    ["reverses all steps", (draft) => draft.steps.reverse()],
    ["deletes a step in the middle", (draft) => draft.steps.splice(1, 1)],
    ["inserts a step before a jump target", (draft) => draft.steps.splice(3, 0, createSqlServerAgentStepDraft({ name: "new", command: "SELECT 1", onFailure: `goto:${find(draft, "a").key}` }))],
    ["appends a step after the last one", (draft) => draft.steps.push(createSqlServerAgentStepDraft({ name: "new", command: "SELECT 1" }))],
    [
      "swaps two names",
      (draft) => {
        const [first, second] = draft.steps as [SqlServerAgentJobDraft["steps"][number], SqlServerAgentJobDraft["steps"][number]];
        [first.name, second.name] = ["B", "A"];
      },
    ],
    [
      "gives a new step the name of a deleted one",
      (draft) => {
        draft.steps.splice(1, 1);
        draft.steps.unshift(createSqlServerAgentStepDraft({ name: "b", command: "SELECT 1" }));
      },
    ],
    [
      "gives a new step the old name of a renamed one",
      (draft) => {
        find(draft, "c").name = "renamed";
        draft.steps.unshift(createSqlServerAgentStepDraft({ name: "c", command: "SELECT 1" }));
      },
    ],
    [
      "deletes a jump target after the jump was changed",
      (draft) => {
        find(draft, "a").onFailure = "quitSuccess";
        draft.steps.pop();
      },
    ],
    ["replaces all steps", (draft) => (draft.steps = [createSqlServerAgentStepDraft({ name: "a", command: "SELECT 1" })])],
    ["deletes all steps", (draft) => (draft.steps = [])],
    ["changes only the start step", (draft) => (draft.startStepKey = find(draft, "c").key)],
  ])("%s", (_name, change) => {
    expectSteps(change);
  });

  it("is right for every order of the steps, with every start step", () => {
    const permute = <T>(items: T[]): T[][] => (items.length < 2 ? [items] : items.flatMap((item, index) => permute([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [item, ...rest])));
    for (const order of permute([0, 1, 2, 3])) {
      for (const start of [1, 3]) {
        const { result } = expectSteps((draft) => (draft.steps = order.map((index) => draft.steps[index]!)), detail({}, { start_step_id: start }));
        // Whichever steps were created again, nothing the form hides is lost.
        for (const saved of result.steps) {
          const original = detail().steps.find((item) => item.name === saved.name)!;
          for (const column of HIDDEN_COLUMNS) expect(saved[column], `${order} ${saved.name} ${column}`).toEqual(original[column]);
        }
      }
    }
  });

  it("creates only the moved step again and says so", () => {
    const { source, draft } = open();
    expect(hasMovedSqlServerAgentSteps(draft)).toBe(false);
    draft.steps.push(draft.steps.shift()!);
    expect(hasMovedSqlServerAgentSteps(draft)).toBe(true);
    const calls = parse(buildSqlServerAgentJobEditScript(source, draft)!.statements[0]!);
    expect(calls.filter((call) => call.procedure === "sp_delete_jobstep").map((call) => call.parameters.step_id)).toEqual([1]);
    expect(calls.filter((call) => call.procedure === "sp_add_jobstep").map((call) => call.parameters.step_name)).toEqual(["a"]);
  });

  it("keeps a step type that the form does not offer", () => {
    const { calls } = edit((draft) => (draft.steps[0]!.name = "package"), detail({ steps: [step(1, "a", { subsystem: "SSIS", database_name: "VBScript" })] }));
    expect(calls).toEqual([{ procedure: "sp_update_jobstep", parameters: { job_id: ID, step_id: 1, step_name: "package" } }]);
  });
});

describe("schedules", () => {
  it.each([
    [{ freq_type: 1 }],
    [{ freq_type: 4, freq_interval: 3, freq_subday_type: 8, freq_subday_interval: 2, active_end_time: "18:00:00" }],
    [{ freq_type: 8, freq_interval: 65, freq_recurrence_factor: 2, active_end_date: "2027-01-31" }],
    [{ freq_type: 16, freq_interval: 15, freq_subday_type: 4, freq_subday_interval: 15 }],
    [{ freq_type: 32, freq_interval: 9, freq_relative_interval: 16, freq_subday_type: 2, freq_subday_interval: 30 }],
    [{ freq_type: 64 }],
    [{ freq_type: 128 }],
  ])("reads %o back into the form", (patch) => {
    const original = schedule(1, patch);
    expect(canEditSqlServerAgentSchedule(original)).toBe(true);
    const draft = sqlServerAgentScheduleToDraft(original, TODAY);
    const encoded = encodeSqlServerAgentSchedule(draft);
    expect(encoded).toMatchObject({ freq_type: original.freq_type, ...(original.freq_type > 1 && original.freq_type < 64 ? patch : {}) });
    expect(encodeSqlServerAgentSchedule(sqlServerAgentScheduleToDraft({ ...encoded, schedule_id: 1 }, TODAY))).toEqual(encoded);
  });

  it("does not offer to edit combinations it cannot show", () => {
    for (const patch of [{ freq_type: 2 }, { freq_type: 8, freq_interval: 0 }, { freq_type: 32, freq_interval: 11, freq_relative_interval: 1 }, { freq_type: 32, freq_interval: 1, freq_relative_interval: 3 }, { freq_type: 4, freq_interval: 1, freq_subday_type: 16 }])
      expect(canEditSqlServerAgentSchedule(schedule(1, patch))).toBe(false);
  });

  it("adds, changes and detaches", () => {
    const { calls } = edit((draft) => {
      draft.schedules[0]!.enabled = false;
      draft.schedules.splice(1, 1, createSqlServerAgentScheduleDraft(TODAY, { name: "new", type: "agentStart" }));
    });
    expect(calls).toEqual([
      { procedure: "sp_detach_schedule", parameters: { job_id: ID, schedule_id: 12, delete_unused_schedule: "@delete_schedule" } },
      { procedure: "sp_update_schedule", parameters: { schedule_id: 11, enabled: 0 } },
      expect.objectContaining({ procedure: "sp_add_jobschedule", parameters: expect.objectContaining({ name: "new", freq_type: 64 }) }),
    ]);
  });

  it("asks to delete a detached schedule only when the login may do that", () => {
    const { sql } = edit((draft) => (draft.schedules = []));
    expect(sql.match(/DECLARE @delete_schedule/g)).toHaveLength(1);
    const checks = [...sql.matchAll(/SET @delete_schedule = CASE WHEN IS_SRVROLEMEMBER\(N'sysadmin'\) = 1 OR EXISTS \([^;]*schedule_id = (\d+) AND owner_sid = SUSER_SID\(\)\) THEN 1 ELSE 0 END;\nEXEC @result = msdb\.dbo\.sp_detach_schedule\n[^;]*@schedule_id = (\d+)/g)];
    expect(checks.map((match) => [match[1], match[2]])).toEqual([
      ["11", "11"],
      ["12", "12"],
    ]);
  });

  it("removes an end date and the end of a time window explicitly", () => {
    const original = detail({ schedules: [schedule(1, { freq_type: 4, freq_interval: 1, freq_subday_type: 8, freq_subday_interval: 2, active_end_time: "18:00:00", active_end_date: "2027-01-31" })] });
    const { calls } = edit((draft) => Object.assign(draft.schedules[0]!, { hasEndDate: false, subday: "once" }), original);
    expect(calls).toEqual([
      {
        procedure: "sp_update_schedule",
        parameters: { schedule_id: 1, freq_type: 4, freq_interval: 1, freq_subday_type: 1, freq_subday_interval: 0, freq_relative_interval: 0, freq_recurrence_factor: 0, active_start_date: 20200131, active_end_date: 99991231, active_start_time: 23000, active_end_time: 235959 },
      },
    ]);
  });

  it("does not overwrite a schedule that was changed or got other jobs since it was read", () => {
    const { sql } = edit((draft) => (draft.schedules[1]!.enabled = false));
    const checks = [...sql.matchAll(/IF [^\n]*RAISERROR\(N'(DBX: a schedule [^']+)'/g)];
    expect(checks.map((match) => match[0])).toEqual([expect.stringContaining("schedule_id = 12 AND version_number = 7"), expect.stringContaining("schedule_id = 12) <> 3 OR NOT EXISTS")]);
    // The schedule may also have been moved to another job.
    expect(checks[1]![0]).toContain("schedule_id = 12 AND job_id = @job_id");
    expect(checks[0]!.index).toBeGreaterThan(sql.indexOf("BEGIN TRANSACTION;"));
    expect(checks[1]!.index).toBeLessThan(sql.indexOf("sp_update_schedule"));
    expect(sql).not.toContain("schedule_id = 11");
    expect(isSqlServerAgentScheduleChangedError(`Token error: '${checks[0]![1]}' on server`)).toBe(true);
    expect(isSqlServerAgentJobChangedError(checks[0]![1]!)).toBe(false);
  });

  it("checks the jobs of a schedule through the procedure without access to the tables", () => {
    const original = detail({ info: { ...info, access: "procedures" }, schedules: [schedule(11, { version: null }), schedule(12, { job_count: 3 })] });
    const { sql } = edit((draft) => draft.schedules.forEach((item) => (item.enabled = false)), original);
    expect(sql).not.toContain("sysjobschedules");
    expect(sql.match(/DECLARE @schedules TABLE/g)).toHaveLength(1);
    expect(sql.match(/version_number = 7/g)).toHaveLength(1);
    // The procedure takes either a job or a schedule, not both.
    expect(sql.match(/INSERT @schedules EXEC msdb\.dbo\.sp_help_jobschedule @job_id = @job_id;/g)).toHaveLength(1);
    expect(sql).toContain("schedule_id = 11 AND job_count = 1");
    expect(sql).toContain("schedule_id = 12 AND job_count = 3");
  });

  it("does not check schedules that stay as they are or are only detached", () => {
    expect(edit((draft) => (draft.name = "renamed")).sql).not.toContain("DBX: a schedule");
    expect(edit((draft) => (draft.schedules = [])).sql).not.toContain("DBX: a schedule");
  });

  it("reports only shared schedules that were changed", () => {
    const { source, draft } = open();
    draft.schedules[0]!.name = "own";
    expect(changedSharedSqlServerAgentSchedules(source, draft)).toEqual([]);
    draft.schedules[1]!.weekdays = [1];
    expect(changedSharedSqlServerAgentSchedules(source, draft)).toEqual(["schedule 12"]);
    // Detaching leaves the schedule to the other jobs.
    draft.schedules.pop();
    expect(changedSharedSqlServerAgentSchedules(source, draft)).toEqual([]);
  });
});

describe("validation", () => {
  it("does not hold old problems against another change", () => {
    const { source, draft } = open(detail({ steps: [step(1, "a", { command: null, on_fail_action: 4, on_fail_step_id: 9 })] }));
    draft.name = "renamed";
    expect(validateSqlServerAgentJobEdit(source, draft)).toEqual([]);
    draft.steps[0]!.retryAttempts = 1;
    expect(validateSqlServerAgentJobEdit(source, draft).map((issue) => issue.code)).toEqual(["commandRequired", "targetMissing"]);
  });

  it("reports a jump whose target was deleted, although its own step is unchanged", () => {
    const { source, draft } = open();
    draft.steps.pop();
    expect(validateSqlServerAgentJobEdit(source, draft)).toEqual([{ page: "steps", code: "targetMissing", position: 1 }]);
  });

  it("compares renamed steps the way the server does", () => {
    const { source, draft } = open();
    draft.steps[1]!.name = "A";
    expect(validateSqlServerAgentJobEdit(source, draft)).toEqual([{ page: "steps", code: "duplicateName", position: 2 }]);
    expect(validateSqlServerAgentJobEdit(source, draft, true)).toEqual([]);
  });

  it("requires an owner only when the job has one", () => {
    const { source, draft } = open();
    draft.owner = " ";
    expect(validateSqlServerAgentJobEdit(source, draft)).toEqual([{ page: "general", code: "ownerRequired" }]);
    const orphaned = open(detail({}, { owner: null }));
    expect(validateSqlServerAgentJobEdit(orphaned.source, orphaned.draft)).toEqual([]);
  });
});
