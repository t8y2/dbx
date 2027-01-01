// @vitest-environment happy-dom
import { createApp, h, nextTick } from "vue";
import { createI18n } from "vue-i18n";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sqlServerAgentZhCN } from "@/i18n/locales/sqlServerAgentMessages";
import * as api from "@/lib/backend/api";
import { executeSqlServerCreate } from "@/lib/sqlserver/executeSqlServerCreate";
import type { SqlServerAgentJob, SqlServerAgentJobDetail, SqlServerAgentServiceStatus } from "@/lib/sqlserver/sqlServerAgentJobs";
import { takeSqlServerAgentJobStarted } from "@/stores/connection/sqlServerAgent";
import type { ConnectionConfig } from "@/types/database";
import SqlServerAgentJobActionDialog from "../SqlServerAgentJobActionDialog.vue";

const mocks = vi.hoisted(() => ({ createTab: vi.fn() }));
vi.mock("@/lib/backend/api", () => ({ getSqlServerAgentJob: vi.fn() }));
vi.mock("@/lib/sqlserver/executeSqlServerCreate", () => ({ executeSqlServerCreate: vi.fn() }));
vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => ({ ensureConnected: vi.fn().mockResolvedValue(undefined) }) }));
vi.mock("@/stores/queryStore", () => ({ useQueryStore: () => ({ createTab: mocks.createTab }) }));
vi.mock("@/components/ui/dialog", async () => {
  const { h: render } = await import("vue");
  const passthrough = (_props: unknown, { slots }: { slots: { default?: () => unknown } }) => render("div", slots.default?.() as never);
  return { Dialog: passthrough, DialogContent: passthrough, DialogFooter: passthrough, DialogHeader: passthrough, DialogTitle: passthrough };
});
vi.mock("../SqlServerSelect.vue", async () => {
  const { h: render } = await import("vue");
  return {
    default: {
      props: ["modelValue", "options"],
      emits: ["update:modelValue"],
      render(this: any) {
        const options = this.options.map((option: any) => render("option", { value: option.value, selected: option.value === this.modelValue }, option.label));
        return render("select", { onChange: (event: any) => this.$emit("update:modelValue", Number(event.target.value)) }, options);
      },
    },
  };
});

let cleanup: (() => void) | undefined;
const flush = async () => {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve));
  await nextTick();
};
async function mount(action: "start" | "stop" | "delete", job: Partial<SqlServerAgentJob> = {}, service: SqlServerAgentServiceStatus = "running") {
  vi.mocked(api.getSqlServerAgentJob).mockResolvedValue({
    info: { service_status: service },
    job: { job_id: "A", name: "nightly", running: action === "stop", start_step_id: 2, last_run_at: "2026-12-21 23:00:00", can_edit: true, can_operate: true, from_master_server: false, ...job },
    steps: [
      { step_id: 1, name: "load" },
      { step_id: 2, name: "send" },
    ],
  } as unknown as SqlServerAgentJobDetail);
  const host = document.createElement("div");
  document.body.append(host);
  const [close, done] = [vi.fn(), vi.fn()];
  const app = createApp({ render: () => h(SqlServerAgentJobActionDialog, { connection: { id: "c" } as ConnectionConfig, job: { id: "A", name: "nightly" }, action, onClose: close, onDone: done }) });
  app.use(createI18n({ legacy: false, locale: "zh-CN", messages: { "zh-CN": { sqlServerAgent: sqlServerAgentZhCN, sqlServerCreate: { script: "脚本" }, common: { cancel: "取消", confirm: "确定", loading: "加载中" } } } }));
  app.mount(host);
  cleanup = () => {
    app.unmount();
    host.remove();
  };
  await flush();
  const click = async (name: string) => {
    host.querySelector<HTMLElement>(`[data-action=${name}]`)!.click();
    await flush();
  };
  return { host, close, done, click };
}
const executed = () => vi.mocked(executeSqlServerCreate).mock.calls.map(([request]) => request.buildScript(false).statements[0]);

beforeEach(() => {
  takeSqlServerAgentJobStarted("c", "A");
  mocks.createTab.mockReset();
  vi.mocked(api.getSqlServerAgentJob).mockReset();
  vi.mocked(executeSqlServerCreate).mockReset().mockResolvedValue(true);
});
afterEach(() => cleanup?.());

it("starts at the start step of the job, or at another one", async () => {
  const { host, click, done, close } = await mount("start");
  const select = host.querySelector<HTMLSelectElement>("select")!;
  expect([...select.options].map((option) => option.text)).toEqual(["1. load", "2. send"]);
  expect(select.value).toBe("2");
  await click("submit");
  expect(executed()).toEqual(["EXEC msdb.dbo.sp_start_job @job_id = N'A';"]);
  // The page compares with this to notice the end of a very short run.
  expect(takeSqlServerAgentJobStarted("c", "A")).toEqual({ lastRunAt: "2026-12-21 23:00:00" });
  expect(done).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();

  select.value = "1";
  select.dispatchEvent(new Event("change"));
  await flush();
  await click("submit");
  expect(executed()[1]).toBe("EXEC msdb.dbo.sp_start_job @job_id = N'A', @step_name = N'load';");
});

it.each([
  ["start", {}, "stopped", "agentStopped"],
  ["start", { running: true }, "running", "alreadyRunning"],
  ["stop", { running: false }, "running", "notRunning"],
  ["delete", { can_edit: false }, "running", "noPermission"],
] as const)("checks the current state before %s %o (Agent %s)", async (action, job, service, reason) => {
  const { host, click } = await mount(action, job, service);
  expect(host.querySelector("[data-agent-notice=blocked]")?.textContent?.trim()).toBe(sqlServerAgentZhCN.manage[reason]);
  await click("submit");
  expect(executeSqlServerCreate).not.toHaveBeenCalled();
});

it("can keep unused schedules when deleting", async () => {
  const { host, click } = await mount("delete");
  host.querySelector<HTMLInputElement>("[data-field=delete-schedules]")!.click();
  await flush();
  await click("submit");
  expect(executed()[0]).toContain("@delete_unused_schedule = 0");
});

it("stays open with the server's message after a failure or a declined confirmation", async () => {
  const { host, click, close, done } = await mount("stop");
  vi.mocked(executeSqlServerCreate).mockResolvedValueOnce(false);
  await click("submit");
  vi.mocked(executeSqlServerCreate).mockRejectedValueOnce(new Error("SQLServerAgent Error: refused"));
  await click("submit");
  expect(host.querySelector("[role=alert]")?.textContent).toBe("SQLServerAgent Error: refused");
  expect(close).not.toHaveBeenCalled();
  expect(done).not.toHaveBeenCalled();
  expect(takeSqlServerAgentJobStarted("c", "A")).toBeUndefined();
});

it("opens the script without executing it", async () => {
  const { click, close } = await mount("delete");
  await click("script");
  expect(mocks.createTab.mock.calls[0]![5]).toBe("EXEC msdb.dbo.sp_delete_job @job_id = N'A', @delete_history = 1, @delete_unused_schedule = 1;\nGO\n");
  expect(executeSqlServerCreate).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
});
