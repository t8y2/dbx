// @vitest-environment happy-dom
import { createApp, h, nextTick } from "vue";
import { createI18n } from "vue-i18n";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sqlServerAgentZhCN } from "@/i18n/locales/sqlServerAgentMessages";
import * as api from "@/lib/backend/api";
import { executeSqlServerCreate } from "@/lib/sqlserver/executeSqlServerCreate";
import type { SqlServerAgentJob, SqlServerAgentJobDetail } from "@/lib/sqlserver/sqlServerAgentJobs";
import type { ConnectionConfig } from "@/types/database";
import SqlServerAgentJobCreateDialog from "../SqlServerAgentJobCreateDialog.vue";

const mocks = vi.hoisted(() => ({ createTab: vi.fn(), refresh: vi.fn(), toast: vi.fn() }));
vi.mock("@/lib/backend/api", () => ({ getSqlServerAgentInfo: vi.fn(), getSqlServerAgentJob: vi.fn(), executeQuery: vi.fn() }));
vi.mock("@/lib/sqlserver/executeSqlServerCreate", () => ({ executeSqlServerCreate: vi.fn() }));
vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => ({ ensureConnected: vi.fn().mockResolvedValue(undefined), refreshSqlServerAgentJobs: mocks.refresh }) }));
vi.mock("@/stores/queryStore", () => ({ useQueryStore: () => ({ createTab: mocks.createTab }) }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock("@/components/editor/DangerConfirmDialog.vue", async () => {
  const { h: render } = await import("vue");
  return { default: { props: ["open", "message"], emits: ["confirm", "update:open"], render: (self: any) => (self.open ? render("div", { "data-confirm": "", onClick: () => self.$emit("confirm") }, self.message) : null) } };
});
vi.mock("@/components/ui/dialog", async () => {
  const { h: render } = await import("vue");
  const passthrough = (_props: unknown, { slots }: { slots: { default?: () => unknown } }) => render("div", slots.default?.() as never);
  return { Dialog: passthrough, DialogContent: passthrough, DialogFooter: passthrough, DialogHeader: passthrough, DialogTitle: passthrough };
});
// A plain select, so that the tests can read and choose the options without opening a popup.
vi.mock("../SqlServerSelect.vue", async () => {
  const { h: render } = await import("vue");
  return {
    default: {
      props: ["modelValue", "options", "disabled"],
      emits: ["update:modelValue"],
      render(this: any) {
        const options = this.options.map((option: any) => render("option", { value: option.value, selected: option.value === this.modelValue }, option.label));
        return render("select", { disabled: this.disabled, onChange: (event: any) => this.$emit("update:modelValue", event.target.value) }, options);
      },
    },
  };
});

let sysadmin = 1;
let collation = "";
let cleanup: (() => void) | undefined;
const flush = async () => {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve));
  await nextTick();
};

async function mount(jobId?: string) {
  const host = document.createElement("div");
  document.body.append(host);
  const close = vi.fn();
  const app = createApp({ render: () => h(SqlServerAgentJobCreateDialog, { connection: { id: "c", name: "prod" } as ConnectionConfig, jobId, onClose: close }) });
  app.use(createI18n({ legacy: false, locale: "zh-CN", messages: { "zh-CN": { sqlServerAgent: sqlServerAgentZhCN, sqlServerCreate: { script: "脚本" }, common: { cancel: "取消", confirm: "确定", delete: "删除" } } } }));
  app.mount(host);
  cleanup = () => {
    app.unmount();
    host.remove();
  };
  await flush();
  const find = <T extends HTMLElement>(selector: string) => host.querySelector<T>(selector)!;
  const click = async (action: string) => {
    find(`[data-action="${action}"]`).click();
    await flush();
  };
  const fill = async (selector: string, value: string) => {
    const field = find<HTMLInputElement>(selector);
    field.value = value;
    field.dispatchEvent(new Event(field.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
    await nextTick();
  };
  const addStep = async (name: string) => {
    await click("add-step");
    await fill("#agent-step-name", name);
    await fill("#agent-step-command", `EXEC ${name}`);
  };
  const rows = () => [...host.querySelectorAll("[data-step-row]")].map((row) => [...row.children].map((cell) => cell.textContent));
  return { host, close, find, click, fill, addStep, rows };
}

beforeEach(() => {
  sysadmin = 1;
  collation = "Chinese_PRC_CI_AS";
  for (const mock of Object.values(mocks)) mock.mockReset();
  vi.mocked(executeSqlServerCreate).mockReset().mockResolvedValue(true);
  vi.mocked(api.getSqlServerAgentInfo).mockReset().mockResolvedValue({ supported: true, engine_edition: 3, service_status: "stopped", access: "tables" });
  vi.mocked(api.executeQuery)
    .mockReset()
    .mockImplementation(async (_connection, _database, sql) => {
      if (sql.includes("SUSER_SNAME")) return { columns: ["login_name", "is_sysadmin", "today", "msdb_collation"], rows: [["me", sysadmin, "2026-12-23", collation]] } as never;
      if (sql.includes("sys.databases")) return { columns: ["name"], rows: [["master"], ["sales"]] } as never;
      return {
        columns: ["category_id", "category_type", "name"],
        rows: [
          [0, 1, "[Uncategorized (Local)]"],
          [1, 1, "Report"],
        ],
      } as never;
    });
});
afterEach(() => cleanup?.());

it("fills the defaults from the server and warns about a stopped Agent", async () => {
  const { host, find } = await mount();
  expect(find<HTMLInputElement>("#agent-job-owner")).toMatchObject({ value: "me", disabled: false });
  expect([...find<HTMLSelectElement>("#agent-job-category").options].map((option) => option.text)).toEqual(["[Uncategorized (Local)]", "Report"]);
  expect(find("[data-agent-notice=service]").textContent).toContain("计划的作业不会启动");
  expect(find<HTMLButtonElement>("[data-action=submit]").disabled).toBe(true);
  expect(host.textContent).toContain("请输入名称");
});

it("fixes the owner for logins that are not sysadmin", async () => {
  sysadmin = 0;
  const { find, host } = await mount();
  expect(find<HTMLInputElement>("#agent-job-owner").disabled).toBe(true);
  expect(host.textContent).toContain("只有 sysadmin 可以指定其他所有者");
});

it.each([
  ["Chinese_PRC_CI_AS", true],
  ["Chinese_PRC_CS_AS", false],
])("checks step names with the collation of msdb: %s", async (name, rejected) => {
  collation = name;
  const { fill, addStep, find } = await mount();
  await fill("#agent-job-name", "nightly");
  await addStep("Load");
  await addStep("load");
  expect(find<HTMLButtonElement>("[data-action=submit]").disabled).toBe(rejected);
});

it("shows the original error number only", async () => {
  vi.mocked(executeSqlServerCreate).mockRejectedValue(new Error("Not allowed. (14391) (50000)"));
  const { fill, click, host } = await mount();
  await fill("#agent-job-name", "nightly");
  await click("submit");
  expect(host.textContent).toContain("Not allowed. (14391)");
  expect(host.textContent).not.toContain("50000");
});

it("still creates a job when the choices cannot be read", async () => {
  vi.mocked(api.executeQuery).mockRejectedValue(new Error("denied"));
  vi.mocked(api.getSqlServerAgentInfo).mockRejectedValue(new Error("denied"));
  const { fill, click, close } = await mount();
  await fill("#agent-job-name", "nightly");
  await click("submit");
  expect(close).toHaveBeenCalledOnce();
});

it("creates the job, refreshes the job lists and closes", async () => {
  const { fill, click, close } = await mount();
  await fill("#agent-job-name", "nightly");
  await click("submit");
  const request = vi.mocked(executeSqlServerCreate).mock.calls[0]![0];
  expect(request).toMatchObject({ connection: { id: "c" }, database: "master", scope: "connection" });
  expect(request.buildScript(true).statements[0]).toContain("@job_name = N'nightly'");
  expect(mocks.refresh).toHaveBeenCalledExactlyOnceWith("c");
  expect(mocks.toast).toHaveBeenCalledWith("作业“nightly”已创建", 3000);
  expect(close).toHaveBeenCalledOnce();
});

it("stays open when the confirmation is declined", async () => {
  vi.mocked(executeSqlServerCreate).mockResolvedValue(false);
  const { fill, click, close } = await mount();
  await fill("#agent-job-name", "nightly");
  await click("submit");
  expect(close).not.toHaveBeenCalled();
  expect(mocks.refresh).not.toHaveBeenCalled();
});

it("shows the server's message and keeps the input after a failure", async () => {
  vi.mocked(executeSqlServerCreate).mockRejectedValue(new Error("The specified @name ('nightly') already exists."));
  const { fill, click, close, find } = await mount();
  await fill("#agent-job-name", "nightly");
  await click("submit");
  expect(find("[role=alert]").textContent).toBe("The specified @name ('nightly') already exists.");
  expect(find<HTMLInputElement>("#agent-job-name").value).toBe("nightly");
  expect(find<HTMLButtonElement>("[data-action=submit]").disabled).toBe(false);
  expect(close).not.toHaveBeenCalled();
});

it("opens the script in a new query tab without executing it", async () => {
  const { fill, click, close } = await mount();
  await fill("#agent-job-name", "nightly");
  await click("script");
  expect(mocks.createTab).toHaveBeenCalledExactlyOnceWith("c", "master", "新建作业", "query", undefined, expect.stringMatching(/sp_add_job\n[\s\S]*\nGO\n$/), undefined, { forceNew: true });
  expect(executeSqlServerCreate).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
});

it("cancels without creating anything", async () => {
  const { click, close } = await mount();
  await click("cancel");
  expect(close).toHaveBeenCalledOnce();
  expect(executeSqlServerCreate).not.toHaveBeenCalled();
});

it("edits steps, follows a jump target and reports it once deleted", async () => {
  const { host, fill, click, find, addStep, rows } = await mount();
  await fill("#agent-job-name", "nightly");
  await addStep("a");
  await addStep("b");
  await addStep("c");
  host.querySelectorAll<HTMLElement>("[data-step-row]")[0]!.click();
  await flush();
  const jump = [...find<HTMLSelectElement>("#agent-step-onSuccess").options].find((option) => option.text === "转到步骤 3 c")!;
  await fill("#agent-step-onSuccess", jump.value);
  expect(rows()[0]).toEqual(["1", "a", "TSQL", "转到步骤 3", "退出作业并报告失败"]);

  host.querySelectorAll<HTMLElement>("[data-step-row]")[2]!.click();
  await flush();
  await click("step-up");
  expect(rows().map((row) => row[1])).toEqual(["a", "c", "b"]);
  expect(rows()[0]![3]).toBe("转到步骤 2");

  await click("remove-step");
  expect(rows().map((row) => row[1])).toEqual(["a", "b"]);
  expect(rows()[0]![3]).toBe("（步骤已删除）");
  expect(host.querySelector("[data-hint]")?.textContent).toBe("步骤 1：要转到的步骤已不存在");
  expect(find<HTMLButtonElement>("[data-action=submit]").disabled).toBe(true);
});

it("shows the description of a schedule while it is edited", async () => {
  const { fill, click, find } = await mount();
  await fill("#agent-job-name", "nightly");
  await click("add-schedule");
  await fill("[data-field=schedule-name]", "s");
  expect(find("[data-schedule-summary]").textContent).toBe("每周的星期日，00:00:00 执行");
  await fill("[data-field=frequency]", "daily");
  find<HTMLInputElement>("[data-field=repeats]").dispatchEvent(new Event("change"));
  await flush();
  await fill("[data-field=subday-interval]", "2");
  expect(find("[data-schedule-summary]").textContent).toBe("每天，00:00:00 至 23:59:59 之间每 2 小时执行");
  expect(find("[data-schedule-row]").textContent).toContain("每 2 小时执行");
  await click("submit");
  const script = vi.mocked(executeSqlServerCreate).mock.calls[0]![0].buildScript(false).statements[0];
  expect(script).toContain("@freq_type = 4,\n    @freq_interval = 1,\n    @freq_subday_type = 8,\n    @freq_subday_interval = 2");
  expect(script).toContain("@active_start_date = 20261223");
});

function existing(job: Partial<SqlServerAgentJob> = {}): SqlServerAgentJobDetail {
  const step = {
    step_id: 1,
    name: "a",
    subsystem: "TSQL",
    command: "SELECT 1",
    database_name: "sales",
    on_success_action: 3,
    on_success_step_id: 0,
    on_fail_action: 2,
    on_fail_step_id: 0,
    retry_attempts: 0,
    retry_interval_minutes: 0,
    cmdexec_success_code: 0,
    os_run_priority: 0,
    flags: 0,
    proxy_id: null,
  };
  const schedule = {
    schedule_id: 11,
    name: "s",
    enabled: true,
    freq_type: 4,
    freq_interval: 1,
    freq_subday_type: 1,
    freq_subday_interval: 0,
    freq_relative_interval: 0,
    freq_recurrence_factor: 0,
    active_start_date: "2026-01-01",
    active_start_time: "00:00:00",
    active_end_time: "23:59:59",
    active_end_date: null,
    job_count: 3,
    version: 1,
  };
  return {
    info: { supported: true, engine_edition: 3, service_status: "running", access: "tables" },
    job: { job_id: "A", name: "nightly", enabled: true, description: null, category: "Report", owner: "app", start_step_id: 1, version: 5, from_master_server: false, can_edit: true, can_operate: true, ...job },
    steps: [step, { ...step, step_id: 2, name: "b", subsystem: "SSIS", command: "/FILE x", on_success_action: 1, output_file_name: "C:\\\\out.txt", flags: 2, proxy_id: 7 }],
    schedules: [schedule],
  } as unknown as SqlServerAgentJobDetail;
}
async function mountExisting(job?: Partial<SqlServerAgentJob>) {
  vi.mocked(api.getSqlServerAgentJob).mockReset().mockResolvedValue(existing(job));
  return mount("A");
}
const savedScript = () => vi.mocked(executeSqlServerCreate).mock.lastCall![0].buildScript(false).statements[0]!;

it("opens an existing job and saves only the change", async () => {
  const { find, fill, click, close, rows } = await mountExisting();
  expect(find<HTMLInputElement>("#agent-job-name").value).toBe("nightly");
  expect(find<HTMLInputElement>("#agent-job-owner").value).toBe("app");
  expect(rows().map((row) => row[1])).toEqual(["a", "b"]);
  for (const action of ["submit", "script"]) expect(find<HTMLButtonElement>(`[data-action=${action}]`).disabled).toBe(true);
  await fill("#agent-job-name", "hourly");
  await click("submit");
  expect(savedScript()).toContain("@new_name = N'hourly'");
  expect(savedScript().match(/EXEC @result/g)).toHaveLength(1);
  expect(mocks.refresh).toHaveBeenCalledExactlyOnceWith("c");
  expect(mocks.toast).toHaveBeenCalledWith("作业“hourly”已保存", 3000);
  expect(close).toHaveBeenCalledOnce();
});

it("opens the same differences as a script", async () => {
  const { fill, click } = await mountExisting();
  await fill("#agent-job-name", "hourly");
  await click("script");
  expect(mocks.createTab.mock.calls[0]![5]).toMatch(/@new_name = N'hourly'[\s\S]*\nGO\n$/);
  expect(executeSqlServerCreate).not.toHaveBeenCalled();
});

it("shows what it cannot edit in a step", async () => {
  const { host, find } = await mountExisting();
  expect(find<HTMLSelectElement>("#agent-step-type").disabled).toBe(true);
  expect(host.querySelector("[data-kept-settings]")).toBeNull();
  host.querySelectorAll<HTMLElement>("[data-step-row]")[1]!.click();
  await flush();
  expect(find<HTMLTextAreaElement>("#agent-step-command").readOnly).toBe(true);
  expect(find("[data-command-fixed]")).not.toBeNull();
  const kept = find("[data-kept-settings]").textContent;
  for (const text of ["out.txt", "#7", "追加到输出文件"]) expect(kept).toContain(text);
});

it.each([
  [{ can_edit: false }, sqlServerAgentZhCN.manage.noPermission],
  [{ can_edit: false, from_master_server: true }, sqlServerAgentZhCN.manage.fromMaster],
])("is read-only for %o", async (job, reason) => {
  const { host, find } = await mountExisting(job);
  expect(find("[data-hint]").textContent).toBe(reason);
  expect(host.querySelector("[data-action=submit]")).toBeNull();
  expect(host.querySelector("[data-action=add-step]")).toBeNull();
  const editable = [...host.querySelectorAll<HTMLInputElement>("input, textarea, select")].filter((field) => !field.disabled && !field.readOnly && !field.closest("fieldset:disabled, fieldset[disabled]"));
  expect(editable.map((field) => field.id || field.outerHTML)).toEqual([]);
});

it("warns before a schedule of other jobs is changed", async () => {
  const { host, find, fill, click } = await mountExisting();
  expect(find("[data-shared-note]").textContent).toContain("还有 2 个其他作业");
  await fill("[data-field=interval]", "2");
  await click("submit");
  expect(executeSqlServerCreate).not.toHaveBeenCalled();
  expect(find("[data-confirm]").textContent).toContain("s");
  find("[data-confirm]").click();
  await flush();
  expect(savedScript()).toContain("sp_update_schedule");
  expect(host.querySelector("[role=alert]")).toBeNull();
});

it("keeps the input when somebody else changed the job", async () => {
  const { fill, click, find, close } = await mountExisting();
  await fill("#agent-job-name", "hourly");
  vi.mocked(executeSqlServerCreate).mockImplementation(async (request) => {
    throw new Error(/RAISERROR\(N'([^']+)'/.exec(request.buildScript(false).statements[0]!)![1]);
  });
  await click("submit");
  expect(find("[role=alert]").textContent).toBe(sqlServerAgentZhCN.edit.changedElsewhere);
  expect(find<HTMLInputElement>("#agent-job-name").value).toBe("hourly");
  expect(close).not.toHaveBeenCalled();
});

it("does not save a schedule that got other jobs after the window was opened", async () => {
  const { fill, click, find, close } = await mountExisting();
  await fill("[data-field=interval]", "2");
  vi.mocked(executeSqlServerCreate).mockImplementation(async (request) => {
    throw new Error(/RAISERROR\(N'(DBX: a schedule [^']+)'/.exec(request.buildScript(false).statements[0]!)![1]);
  });
  await click("submit");
  find("[data-confirm]").click();
  await flush();
  expect(find("[role=alert]").textContent).toBe(sqlServerAgentZhCN.edit.scheduleChangedElsewhere);
  expect(close).not.toHaveBeenCalled();
});

it("can only be closed when the job cannot be read", async () => {
  vi.mocked(api.getSqlServerAgentJob).mockReset().mockRejectedValue(new Error("The SQL Server Agent job no longer exists or is not visible to this login"));
  const { host, find } = await mount("A");
  expect(find("[role=alert]").textContent).toBe(sqlServerAgentZhCN.jobMissing);
  expect(host.querySelector("[data-action=submit]")).toBeNull();
});
