// @vitest-environment happy-dom
import { createApp, h, nextTick, ref } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import MySqlServerLogDialog from "../MySqlServerLogDialog.vue";

const { read, copy, connect } = vi.hoisted(() => ({ read: vi.fn(), copy: vi.fn(), connect: vi.fn() }));
vi.mock("@/lib/backend/api", () => ({ executeQuery: read }));
vi.mock("@/lib/common/clipboard", () => ({ copyToClipboard: copy }));
vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => ({ ensureConnected: connect }) }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

function mount() {
  read.mockClear();
  const id = ref("first");
  const app = createApp({ render: () => h(MySqlServerLogDialog, { connectionId: id.value, clientSessionId: "dashboard", connectionName: id.value }) }).use(i18n);
  app.mount(document.createElement("div"));
  onTestFinished(() => app.unmount());
  return id;
}

it("runs one bounded read, keeps search out of SQL and copies only matching lines", async () => {
  read.mockResolvedValueOnce({
    rows: [
      ["09:00", "Warning", "MY-1", "Server", "<i>Timeout</i>"],
      ["08:00", "Note", "MY-2", "Server", "ready"],
    ],
  });
  mount();
  await vi.waitFor(() => expect(document.body.textContent).toContain("ready"));
  expect(read).toHaveBeenCalledWith("first", "", expect.stringContaining("FROM performance_schema.error_log ORDER BY LOGGED DESC LIMIT 200"), undefined, undefined, { maxRows: 200, clientSessionId: "dashboard" });
  const search = document.querySelector<HTMLInputElement>('input[type="search"]')!;
  search.value = "timeOut";
  search.dispatchEvent(new Event("input"));
  await nextTick();
  expect(document.querySelector("mark")?.textContent).toBe("Timeout");
  expect(document.querySelector("pre i")).toBeNull();
  document.querySelector<HTMLButtonElement>("[data-copy-log]")!.click();
  expect(copy).toHaveBeenCalledExactlyOnceWith("09:00\tWarning\tMY-1\tServer\t<i>Timeout</i>");
  expect(read).toHaveBeenCalledOnce();
});

it("rejects a stale response after switching connections", async () => {
  let finish!: (result: unknown) => void;
  read.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve))).mockResolvedValueOnce({ rows: [["09:00", "Note", "MY-3", "Server", "current"]] });
  const id = mount();
  await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
  id.value = "second";
  await vi.waitFor(() => expect(document.body.textContent).toContain("current"));
  finish({ rows: [["08:00", "Error", "MY-4", "Server", "stale"]] });
  await nextTick();
  await nextTick();
  expect(document.body.textContent).not.toContain("stale");
  expect(document.body.textContent).toContain("current");
});

it("exposes access errors without falling back to another source", async () => {
  read.mockRejectedValueOnce(new Error("SELECT command denied"));
  mount();
  await vi.waitFor(() => expect(document.body.textContent).toContain("SELECT command denied"));
  expect(read).toHaveBeenCalledOnce();
  expect(document.querySelector<HTMLButtonElement>("[data-copy-log]")!.disabled).toBe(true);
});

it("only polls on request and stops on the first failed background read", async () => {
  read.mockResolvedValueOnce({ rows: [] }).mockRejectedValueOnce(new Error("permission denied"));
  mount();
  await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  await vi.advanceTimersByTimeAsync(5000);
  expect(read).toHaveBeenCalledOnce();
  const auto = document.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  auto.click();
  await nextTick();
  await vi.advanceTimersByTimeAsync(5000);
  expect(connect).toHaveBeenLastCalledWith("first", { passive: true, skipIfClosedByUser: true });
  expect(auto.checked).toBe(false);
  await vi.advanceTimersByTimeAsync(10000);
  expect(read).toHaveBeenCalledTimes(2);
});

it("highlights all literal matches at the original string offsets and keeps priority local", async () => {
  read.mockResolvedValueOnce({
    rows: [
      ["09:00", "Warning", "MY-1", "Server", "İ · [db] [DB]"],
      ["08:00", "Note", "MY-2", "Server", "[db] hidden"],
    ],
  });
  mount();
  await vi.waitFor(() => expect(document.body.textContent).toContain("hidden"));
  const priority = document.querySelectorAll("select")[1]!;
  priority.value = "Warning";
  priority.dispatchEvent(new Event("change"));
  const search = document.querySelector<HTMLInputElement>('input[type="search"]')!;
  search.value = "[db]";
  search.dispatchEvent(new Event("input"));
  await nextTick();
  expect([...document.querySelectorAll("mark")].map((item) => item.textContent)).toEqual(["[db]", "[DB]"]);
  expect(document.querySelector("pre")!.textContent).not.toContain("hidden");
  expect(read).toHaveBeenCalledOnce();
});

it("translates time windows and sends only the selected interval", async () => {
  read.mockResolvedValue({ rows: [] });
  mount();
  await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
  const select = document.querySelector("select")!;
  for (const period of ["5 MINUTE", "1 HOUR", "1 DAY"]) {
    select.value = period;
    select.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(read.mock.calls.at(-1)?.[2]).toContain(`WHERE LOGGED >= CURRENT_TIMESTAMP - INTERVAL ${period} ORDER BY LOGGED DESC LIMIT 200`));
    expect(select.selectedOptions[0]!.textContent).not.toBe(period);
  }
});

it("keeps the last snapshot during a transient poll failure and stops on permission loss", async () => {
  const result = (line: string) => ({ rows: [["09:00", "Note", "MY-1", "Server", line]] });
  read.mockResolvedValueOnce(result("before")).mockRejectedValueOnce(new Error("Query timed out after 5 seconds")).mockResolvedValueOnce(result("after")).mockRejectedValueOnce(new Error("SELECT command denied"));
  mount();
  await vi.waitFor(() => expect(document.querySelector("pre")?.textContent).toContain("before"));
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const auto = document.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  auto.click();
  await nextTick();
  await vi.advanceTimersByTimeAsync(5000);
  expect(document.querySelector("pre")?.textContent).toContain("before");
  expect(document.querySelector("[role=alert]")?.textContent).toContain("timed out");
  expect(auto.checked).toBe(true);
  await vi.advanceTimersByTimeAsync(5000);
  expect(document.querySelector("pre")?.textContent).toContain("after");
  expect(document.querySelector("[role=alert]")).toBeNull();
  await vi.advanceTimersByTimeAsync(5000);
  expect(auto.checked).toBe(false);
  expect(document.querySelector("pre")).toBeNull();
  await vi.advanceTimersByTimeAsync(5000);
  expect(read).toHaveBeenCalledTimes(4);
});
