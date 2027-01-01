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

async function mount() {
  const plan = {
    id: "night",
    connectionId: "pg",
    databases: [],
    name: "Night",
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
