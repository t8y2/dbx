// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp, type App } from "vue";
import RedisTransferDialog from "./RedisTransferDialog.vue";
const api = vi.hoisted(() => ({ redisListDatabases: vi.fn(), run: vi.fn() }));
vi.mock("@/lib/backend/api", () => api);
vi.mock("@/lib/redis/redisTransfer", async (load) => ({ ...(await load<typeof import("@/lib/redis/redisTransfer")>()), runRedisTransfer: api.run }));
vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("@/components/ui/dialog", () => ({ Dialog: "div", DialogContent: "div", DialogFooter: "div", DialogTitle: "h2", DialogHeader: "header" }));
vi.mock("@/components/ui/button", () => ({ Button: "button" }));
vi.mock("@/components/ui/select", () => ({
  Select: { props: ["modelValue", "disabled"], emits: ["update:modelValue"], template: `<div><button data-db :disabled="disabled" @click="$emit('update:modelValue','1')"></button><slot /></div>` },
  SelectItem: "span",
  SelectTrigger: "div",
  SelectValue: "span",
  SelectContent: "div",
}));
const connections = [
  { id: "src", host: "src", db_type: "redis", read_only: true },
  { id: "dst", host: "dst", db_type: "redis" },
  { id: "alias", host: "src", db_type: "redis" },
  { id: "ro", host: "ro", db_type: "redis", read_only: true },
  { id: "prod", host: "prod", db_type: "redis", is_production: true },
];
let revision = 0;
vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => ({ connections, getConfig: (id: string) => connections.find((c) => c.id === id), connectedIds: new Set(connections.map((c) => c.id)), connectionStateRevision: () => revision }) }));
let app: App;
let host: HTMLElement;
const submit = () => host.querySelector<HTMLButtonElement>("[data-redis-transfer-submit]")!;
const db = () => host.querySelector<HTMLButtonElement>("[data-db]")!;
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
beforeEach(async () => {
  vi.clearAllMocks();
  revision = 0;
  api.redisListDatabases.mockResolvedValue([{ db: 1 }]);
  api.run.mockResolvedValue({ applied: 0, skipped: 1, failed: 0, details: [] });
  host = document.createElement("div");
  app = createApp(RedisTransferDialog, { connectionId: "src", db: 0, readOnly: true, mode: "copy", keyRaws: [btoa("key")] });
  app.mount(host);
  await flush();
});
afterEach(() => app.unmount());
async function chooseRemote() {
  const select = host.querySelector("select")!;
  select.value = "dst";
  select.dispatchEvent(new Event("change"));
  await flush();
}
it("allows copying out of a read-only source but never writes to it or an alias", async () => {
  expect([...host.querySelectorAll("option")].map((i) => i.value)).toEqual(["src", "dst"]);
  db().click();
  await flush();
  expect(submit().disabled).toBe(true);
  await chooseRemote();
  db().click();
  await flush();
  expect(submit().disabled).toBe(false);
  submit().click();
  await flush();
  expect(api.run).toHaveBeenCalledOnce();
  const { destination } = api.run.mock.calls[0][0];
  expect(destination.id).toBe("dst");
  expect(destination.writable()).toBe(true);
});
it("reloads the list and clears overwrite after revision-only reconnect without auto-writing", async () => {
  await chooseRemote();
  db().click();
  [...host.querySelectorAll("button")].find((b) => b.textContent === "redisTransfer.replace")!.click();
  await flush();
  revision++;
  submit().click();
  await flush();
  expect(api.run).not.toHaveBeenCalled();
  expect(api.redisListDatabases).toHaveBeenCalledTimes(3);
  expect(submit().disabled).toBe(true);
  db().click();
  await flush();
  submit().click();
  await flush();
  expect(api.run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ replace: false, target: 1 }));
});
