// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { createApp, h, nextTick, type App } from "vue";
import { createPinia } from "pinia";
import { createI18n } from "vue-i18n";
import zhMessages from "@/i18n/locales/zh-CN";
import ScheduledDatabaseBackupSettings from "./ScheduledDatabaseBackupSettings.vue";

const command = vi.hoisted(() => vi.fn());
vi.mock("@/lib/backend/api", () => ({
  databaseBackupCommand: command,
  databaseBackupBackground: async () => ({ enabled: true }),
}));
vi.mock("@/stores/connectionStore", () => {
  const pg = { id: "pg", name: "PG", db_type: "postgres" };
  return { useConnectionStore: () => ({ connections: [pg], getConfig: () => pg }) };
});

const zh = zhMessages as { common: { save: string }; databaseBackup: { edit: string } };
let app: App;
const dialog = () => document.querySelector(".dbx-backup-dialog");
const save = () => Array.from(dialog()!.querySelectorAll("button")).find((button) => button.textContent?.trim() === zh.common.save)!;
const time = () => dialog()?.querySelector<HTMLInputElement>("input[type=time]");
const saves = () => command.mock.calls.filter(([request]) => request.action === "save");

async function mount(overrides: { enabled?: boolean; nextRunAt?: string } = {}) {
  const plan = {
    id: "night",
    connectionId: "pg",
    databases: [],
    name: overrides.enabled == null ? "Night" : overrides.enabled ? "Change interval" : "Resume",
    destinationDirectory: "/backups",
    frequency: "hourly",
    timeOfDay: "02:00",
    intervalHours: 8,
    timeZone: "Asia/Shanghai",
    weekday: 1,
    nextRunAt: "2030-01-01T09:37:00Z",
    enabled: true,
    includeData: true,
    includeStructure: true,
    tableFilterMode: "all",
    tablePatterns: [],
    retentionCount: 9,
    ...overrides,
  };
  command.mockImplementation(async ({ action, schedule }) => {
    if (action === "snapshot") return { migrated: true, schedules: [plan], runs: [] };
    if (action === "preview") return schedule.frequency === "daily" ? "2030-01-01T17:20:00Z" : plan.nextRunAt;
    if (action === "save") return schedule;
    throw new Error(action);
  });
  app = createApp({ render: () => h(ScheduledDatabaseBackupSettings) });
  app.use(createPinia());
  app.use(createI18n({ legacy: false, locale: "zh-CN", messages: { "zh-CN": zh } }));
  app.mount(document.body.appendChild(document.createElement("div")));
  const edit = () => document.querySelector<HTMLButtonElement>(`button[title="${zh.databaseBackup.edit}"]`);
  await vi.waitFor(() => expect(document.body.textContent).toContain(plan.name));
  await vi.waitFor(() => expect(edit()).toBeTruthy());
  edit()!.click();
  await vi.waitFor(() => expect(dialog()).toBeTruthy());
  return plan;
}

afterEach(() => {
  app?.unmount();
  document.body.replaceChildren();
  command.mockReset();
});

it("uses the saved zone for the first run and keeps the interval in the actual save", async () => {
  const plan = await mount();
  expect(time()).toBeTruthy();
  time()!.value = "01:20";
  time()!.dispatchEvent(new Event("input", { bubbles: true }));
  await vi.waitFor(() => expect(command).toHaveBeenCalledWith({ action: "preview", schedule: expect.objectContaining({ frequency: "daily", timeZone: "Asia/Shanghai", timeOfDay: "01:20" }) }));
  await vi.waitFor(() => expect(save().disabled).toBe(false));
  save().click();
  await vi.waitFor(() => expect(saves()).toHaveLength(1));
  expect(saves()[0]![0].schedule).toMatchObject({ ...plan, nextRunAt: "2030-01-01T17:20:00.000Z" });
});

it("does not replace an hourly start that the user left untouched", async () => {
  const plan = await mount();
  await nextTick();
  save().click();
  await vi.waitFor(() => expect(saves()).toHaveLength(1));
  expect(saves()[0]![0].schedule).toMatchObject(plan);
});

it("blocks save until the latest preview and drops a superseded response", async () => {
  await mount();
  let first!: (value: string) => void;
  let last!: (value: string) => void;
  command.mockImplementationOnce(() => new Promise((resolve) => (first = resolve)));
  time()!.value = "02:20";
  time()!.dispatchEvent(new Event("input", { bubbles: true }));
  await vi.waitFor(() => expect(save().disabled).toBe(true));
  command.mockImplementationOnce(() => new Promise((resolve) => (last = resolve)));
  time()!.value = "03:20";
  time()!.dispatchEvent(new Event("input", { bubbles: true }));
  await vi.waitFor(() => expect(last).toBeTypeOf("function"));
  last("2030-01-01T19:20:00Z");
  await vi.waitFor(() => expect(save().disabled).toBe(false));
  first("2030-01-01T18:20:00Z");
  await nextTick();
  save().click();
  await vi.waitFor(() => expect(saves()).toHaveLength(1));
  expect(saves()[0]![0].schedule.nextRunAt).toBe("2030-01-01T19:20:00.000Z");
});

it.each([true, false])("never silently replaces an explicit time equal to the saved instant when a reset is required (enabled: %s)", async (enabled) => {
  await mount({ enabled, nextRunAt: enabled ? "2030-01-01T17:20:00.000Z" : "2030-01-02T01:20:00+08:00" });
  if (enabled) {
    const input = dialog()!.querySelector<HTMLInputElement>('input[max="168"]')!;
    input.value = "4";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  } else {
    const switches = dialog()!.querySelectorAll<HTMLButtonElement>('[role="switch"]');
    switches[switches.length - 1]!.click();
  }
  await vi.waitFor(() => expect(time()).toBeTruthy());
  time()!.value = "01:20";
  time()!.dispatchEvent(new Event("input", { bubbles: true }));
  await vi.waitFor(() => expect(dialog()!.textContent).toContain("已保存的时刻"));
  expect(save().disabled).toBe(true);
  save().click();
  expect(saves()).toHaveLength(0);

  command.mockResolvedValueOnce("2030-01-01T17:30:00Z");
  time()!.value = "01:30";
  time()!.dispatchEvent(new Event("input", { bubbles: true }));
  await vi.waitFor(() => expect(save().disabled).toBe(false));
  save().click();
  await vi.waitFor(() => expect(saves()).toHaveLength(1));
  expect(saves()[0]![0].schedule).toMatchObject({ nextRunAt: "2030-01-01T17:30:00.000Z", intervalHours: enabled ? 4 : 8, enabled: true });
});

it("clears the ambiguous request to resume with the new interval", async () => {
  const plan = await mount({ enabled: true, nextRunAt: "2030-01-01T17:20:00.000Z" });
  const interval = dialog()!.querySelector<HTMLInputElement>('input[max="168"]')!;
  interval.value = "3";
  interval.dispatchEvent(new Event("input", { bubbles: true }));
  time()!.value = "01:20";
  time()!.dispatchEvent(new Event("input", { bubbles: true }));
  await vi.waitFor(() => expect(time()!.getAttribute("aria-invalid")).toBe("true"));
  command.mockResolvedValueOnce("2030-01-01T11:00:00Z");
  time()!.value = "";
  time()!.dispatchEvent(new Event("input", { bubbles: true }));
  await vi.waitFor(() => expect(save().disabled).toBe(false));
  expect(command).toHaveBeenLastCalledWith({ action: "preview", schedule: expect.objectContaining({ frequency: "hourly", intervalHours: 3 }) });
  save().click();
  await vi.waitFor(() => expect(saves()).toHaveLength(1));
  expect(saves()[0]![0].schedule).toMatchObject({ intervalHours: 3, nextRunAt: plan.nextRunAt });
});
