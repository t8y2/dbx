// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { createApp, h, nextTick, ref } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import type { SqlServerAgentInfo } from "@/lib/sqlserver/sqlServerAgentJobs";
import { buildSqlServerAgentRootNode } from "@/lib/sqlserver/sqlServerAgentJobs";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import type { TreeNode } from "@/types/database";
import SidebarTreeRuntimeHost from "../SidebarTreeRuntimeHost.vue";

const connection: TreeNode = { id: "c", type: "connection", connectionId: "c", label: "c" };
const info: SqlServerAgentInfo = { supported: true, engine_edition: 3, service_status: "stopped", access: "procedures" };
const t = (key: string) => i18n.global.t(key);

async function menuFor(node: TreeNode, serviceStatus: SqlServerAgentInfo["service_status"] = "running") {
  const pinia = createPinia();
  const host = ref<InstanceType<typeof SidebarTreeRuntimeHost>>();
  const app = createApp({ render: () => h(SidebarTreeRuntimeHost, { ref: host, node: connection, depth: 0 }) })
    .use(pinia)
    .use(i18n);
  useConnectionStore(pinia).connections = [{ id: "c", name: "c", db_type: "sqlserver", host: "localhost", port: 1433, username: "test", password: "" }];
  useConnectionStore(pinia).treeNodes = [{ ...connection, children: [buildSqlServerAgentRootNode("c", { ...info, service_status: serviceStatus })] }];
  app.mount(document.createElement("div"));
  onTestFinished(() => app.unmount());
  await nextTick();
  return host.value!.buildContextMenu(node);
}

it.each([
  ["procedures", false],
  ["none", true],
] as const)("offers a new job on both folders with %s access (disabled: %s)", async (access, disabled) => {
  const root = buildSqlServerAgentRootNode("c", { ...info, access });
  const fromRoot = (await menuFor(root)).find((item) => item.label === t("sqlServerAgent.create.new"));
  expect(fromRoot?.children).toEqual([expect.objectContaining({ label: t("sqlServerAgent.create.job"), disabled })]);
  const labels = await menuFor(root.children![0]!);
  expect(labels[0]).toMatchObject({ label: t("sqlServerAgent.create.menu"), disabled });
  expect(labels.map((item) => item.label)).toContain(t("contextMenu.refreshChildren"));
});

const jobNode = (state: TreeNode["sqlServerAgent"] = {}): TreeNode => ({ id: "j", type: "sqlserver-agent-job", label: "nightly", connectionId: "c", database: "", sqlServerAgent: { jobId: "A", canEdit: true, canOperate: true, ...state } });
const manage = (key: string, suffix = "...") => t(`sqlServerAgent.manage.${key}`) + suffix;

it("offers the commands of a job", async () => {
  const labels = async (state?: TreeNode["sqlServerAgent"]) => (await menuFor(jobNode(state))).map((item) => item.label);
  expect(await labels()).toEqual([t("sqlServerAgent.open"), manage("start"), manage("stop"), manage("disable", ""), manage("delete"), manage("properties"), t("sqlServerAgent.allHistory.menu"), t("contextMenu.copyName")]);
  expect(await labels({ enabled: false })).toContain(manage("enable", ""));
});

it("disables what the login or the Agent does not allow and says why", async () => {
  const blocked = async (state: TreeNode["sqlServerAgent"], service?: SqlServerAgentInfo["service_status"]) => Object.fromEntries((await menuFor(jobNode(state), service)).filter((item) => item.disabled).map((item) => [item.label, item.title]));
  expect(await blocked({})).toEqual({});
  expect(await blocked({}, "stopped")).toEqual({ [manage("start")]: manage("agentStopped", "") });
  expect(await blocked({ canEdit: false })).toEqual({ [manage("delete")]: manage("noPermission", "") });
  const all = await blocked({ canEdit: false, canOperate: false, fromMasterServer: true });
  expect(Object.keys(all)).toEqual([manage("start"), manage("stop"), manage("disable", ""), manage("delete")]);
  expect(new Set(Object.values(all))).toEqual(new Set([manage("fromMaster", "")]));
});

it.each([
  ["sqlserver-agent-jobs", "sqlServerAgent.allHistory.menu", { view: "history" }],
  ["sqlserver-agent-jobs", "sqlServerAgent.activity.title", { view: "activity" }],
  ["sqlserver-agent-activity", "sqlServerAgent.activity.title", { view: "activity" }],
  ["sqlserver-agent-job", "sqlServerAgent.allHistory.menu", { jobId: "A", view: "history" }],
] as const)("%s > %s opens %o", async (type, label, target) => {
  const node: TreeNode = { id: "n", type, label: "n", connectionId: "c", database: "", ...(type === "sqlserver-agent-job" ? { sqlServerAgent: { jobId: "A" } } : {}) };
  const menu = await menuFor(node);
  vi.spyOn(useConnectionStore(), "ensureConnected").mockResolvedValue(undefined);
  const store = useQueryStore();
  await menu.find((item) => item.label === t(label))!.action!();
  const tabs = store.tabs.filter((tab) => tab.mode === "sqlserver-agent-jobs");
  expect(tabs).toHaveLength(1);
  expect(tabs[0]!.sqlServerAgentTarget).toMatchObject(target);
  // The same request again must reach the page that is already open.
  const { id } = tabs[0]!.sqlServerAgentTarget!;
  await menu.find((item) => item.label === t(label))!.action!();
  expect(store.tabs.filter((tab) => tab.mode === "sqlserver-agent-jobs")).toHaveLength(1);
  expect(tabs[0]!.sqlServerAgentTarget!.id).not.toBe(id);
});
