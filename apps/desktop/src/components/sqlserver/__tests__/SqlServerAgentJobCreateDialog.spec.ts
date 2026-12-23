// @vitest-environment happy-dom
import { createApp, h, nextTick } from "vue";
import { createI18n } from "vue-i18n";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sqlServerAgentZhCN } from "@/i18n/locales/sqlServerAgentMessages";
import * as api from "@/lib/backend/api";
import { executeSqlServerCreate } from "@/lib/sqlserver/executeSqlServerCreate";
import type { ConnectionConfig } from "@/types/database";
import SqlServerAgentJobCreateDialog from "../SqlServerAgentJobCreateDialog.vue";

const mocks = vi.hoisted(() => ({ createTab: vi.fn(), refresh: vi.fn(), toast: vi.fn() }));
vi.mock("@/lib/backend/api", () => ({ getSqlServerAgentInfo: vi.fn(), executeQuery: vi.fn() }));
vi.mock("@/lib/sqlserver/executeSqlServerCreate", () => ({ executeSqlServerCreate: vi.fn() }));
vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => ({ ensureConnected: vi.fn().mockResolvedValue(undefined), refreshSqlServerAgentJobs: mocks.refresh }) }));
vi.mock("@/stores/queryStore", () => ({ useQueryStore: () => ({ createTab: mocks.createTab }) }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: mocks.toast }) }));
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
      props: ["modelValue", "options"],
      emits: ["update:modelValue"],
      render(this: any) {
        const options = this.options.map((option: any) => render("option", { value: option.value, selected: option.value === this.modelValue }, option.label));
        return render("select", { onChange: (event: any) => this.$emit("update:modelValue", event.target.value) }, options);
      },
    },
  };
});

let sysadmin = 1;
let cleanup: (() => void) | undefined;
const flush = async () => {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve));
  await nextTick();
};

async function mount() {
  const host = document.createElement("div");
  document.body.append(host);
  const close = vi.fn();
  const app = createApp({ render: () => h(SqlServerAgentJobCreateDialog, { connection: { id: "c", name: "prod" } as ConnectionConfig, onClose: close }) });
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
  for (const mock of Object.values(mocks)) mock.mockReset();
  vi.mocked(executeSqlServerCreate).mockReset().mockResolvedValue(true);
  vi.mocked(api.getSqlServerAgentInfo).mockReset().mockResolvedValue({ supported: true, engine_edition: 3, service_status: "stopped", access: "tables" });
  vi.mocked(api.executeQuery)
    .mockReset()
    .mockImplementation(async (_connection, _database, sql) => {
      if (sql.includes("SUSER_SNAME")) return { columns: ["login_name", "is_sysadmin", "today"], rows: [["me", sysadmin, "2026-12-23"]] } as never;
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
