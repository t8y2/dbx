// @vitest-environment happy-dom
import { createApp, h } from "vue";
import { expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import ReadOnlySessionControl from "./ReadOnlySessionControl.vue";

const getConfig = vi.fn();
const unlock = { remainingMs: vi.fn(), requestUnlock: vi.fn(), lockNow: vi.fn(), refreshFromBackend: vi.fn() };
vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => ({ getConfig }) }));
vi.mock("@/stores/readOnlyUnlockStore", () => ({ useReadOnlyUnlockStore: () => unlock }));
vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));

it.each([
  ["plugin-temporary-test", { db_type: "mysql", read_only: true }, "connection.readOnlyBadge"],
  ["duck", { db_type: "duckdb", read_only: true }, "connection.duckdbReadOnly"],
  ["legacy", { db_type: "mysql", url_params: "dataCharset=GBK" }, "connection.mysqlDataCharsetReadOnly"],
  ["ordinary", { db_type: "mysql", read_only: true }, "readOnlyUnlock.unlockAction"],
] as const)("respects the write lock for %s", (connectionId, config, label) => {
  vi.clearAllMocks();
  const permanent = connectionId !== "ordinary";
  getConfig.mockReturnValue(config);
  unlock.remainingMs.mockReturnValue(permanent ? 60000 : 0);
  const host = document.createElement("div");
  const app = createApp(() => h(TooltipProvider, null, () => h(ReadOnlySessionControl, { connectionId })));
  app.mount(host);
  const button = host.querySelector("button")!;
  button.click();
  app.unmount();
  expect(button.title).toBe(label);
  expect(button.getAttribute("aria-disabled")).toBe(String(permanent));
  expect(unlock.requestUnlock).toHaveBeenCalledTimes(permanent ? 0 : 1);
  expect(unlock.lockNow).not.toHaveBeenCalled();
});
