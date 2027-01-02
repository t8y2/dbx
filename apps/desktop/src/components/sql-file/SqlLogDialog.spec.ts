// @vitest-environment happy-dom

import { createApp } from "vue";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import SqlLogDialog from "./SqlLogDialog.vue";

const { choose, stat, open } = vi.hoisted(() => ({ choose: vi.fn(), stat: vi.fn(), open: vi.fn() }));
vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: choose }));
vi.mock("@tauri-apps/plugin-fs", () => ({ open, stat, SeekMode: { Start: 0 } }));
vi.mock("@/components/ui/button", () => ({ Button: "button" }));
vi.mock("@/components/ui/dialog", () => ({ Dialog: "div", DialogContent: "div", DialogHeader: "header", DialogTitle: "h2", DialogDescription: "p" }));

let root: HTMLElement;
let app: ReturnType<typeof createApp> | undefined;
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

beforeEach(async () => {
  vi.useFakeTimers();
  choose.mockReset().mockResolvedValue("old.log");
  stat.mockReset().mockResolvedValue({ isFile: true, ino: 1, size: 3 });
  open.mockReset().mockImplementation(async (path: string) => ({
    async read(buffer: Uint8Array) {
      buffer.set(new TextEncoder().encode(path.slice(0, 3)));
      return 3;
    },
    close: vi.fn(),
  }));
  root = document.createElement("div");
  app = createApp(SqlLogDialog);
  app.mount(root);
  root.querySelector("button")!.click();
  await tick();
  expect(root.querySelector("pre")!.textContent).toBe("old");
});

afterEach(() => {
  app?.unmount();
  vi.useRealTimers();
});

it("keeps the last text during a rename gap and retries stat and open once per second", async () => {
  stat.mockRejectedValueOnce(new Error("missing")).mockResolvedValue({ isFile: true, ino: 2, size: 3 });
  open.mockRejectedValueOnce(new Error("busy")).mockResolvedValueOnce({
    async read(buffer: Uint8Array) {
      buffer.set(new TextEncoder().encode("new"));
      return 3;
    },
    close: vi.fn(),
  });
  await tick(1000);
  expect(root.querySelector('[role="alert"]')!.textContent).toContain("missing");
  expect(root.querySelector("pre")!.textContent).toBe("old");
  await tick(999);
  expect(stat).toHaveBeenCalledTimes(2);
  await tick(1);
  expect(root.querySelector('[role="alert"]')!.textContent).toContain("busy");
  await tick(1000);
  expect(root.querySelector('[role="alert"]')).toBeNull();
  expect(root.querySelector("pre")!.textContent).toBe("new");
  expect(stat).toHaveBeenCalledTimes(4);
});

it("allows pausing retries and cancels the old target when selecting another file", async () => {
  stat.mockRejectedValueOnce(new Error("missing"));
  await tick(1000);
  const pause = root.querySelectorAll("button")[1];
  expect(pause).toBeDefined();
  pause.click();
  await tick(3000);
  expect(stat).toHaveBeenCalledTimes(2);
  stat.mockRejectedValueOnce(new Error("still missing"));
  pause.click();
  await tick();
  expect(root.querySelector('[role="alert"]')!.textContent).toContain("still missing");
  choose.mockResolvedValueOnce("new.log");
  root.querySelector("button")!.click();
  await tick();
  expect(root.querySelector("pre")!.textContent).toBe("new");
  await tick(2000);
  expect(stat.mock.calls.slice(3)).toEqual([["new.log"], ["new.log"], ["new.log"]]);
});

it.each(["pause", "close"])("does not overlap or restart an in-flight poll after %s", async (action) => {
  let rejectStat!: (error: Error) => void;
  stat.mockImplementationOnce(() => new Promise((_, reject) => (rejectStat = reject)));
  await tick(5000);
  expect(stat).toHaveBeenCalledTimes(2);
  if (action === "pause") {
    root.querySelectorAll("button")[1].click();
  } else {
    app!.unmount();
    app = undefined;
  }
  rejectStat(new Error("missing"));
  await tick(5000);
  expect(stat).toHaveBeenCalledTimes(2);
  expect(root.querySelector('[role="alert"]')).toBeNull();
});

it("stops retrying an invalid UTF-8 log and keeps file selection available", async () => {
  stat.mockResolvedValue({ isFile: true, ino: 2, size: 1 });
  open.mockResolvedValueOnce({
    async read(buffer: Uint8Array) {
      buffer[0] = 0xff;
      return 1;
    },
    close: vi.fn(),
  });
  await tick(5000);
  expect(root.querySelector('[role="alert"]')).not.toBeNull();
  expect(stat).toHaveBeenCalledTimes(2);
  expect(root.querySelectorAll("button")).toHaveLength(1);
  expect(root.querySelector("button")!.disabled).toBe(false);
});
