import { effectScope, reactive, nextTick } from "vue";
import { afterEach, it, expect, vi } from "vitest";
import { useExternalSqlRevisions } from "../useExternalSqlRevisions";
const version = { contentHash: "one", sizeBytes: 4, modifiedNs: "1" };
const setup = (path = "test.sql", enabled = true) => {
  vi.useFakeTimers();
  const tabs = reactive([{ id: "1", externalSqlPath: path, sql: "old", originalSql: "old", externalSqlFileVersion: { ...version }, externalSqlEncoding: "auto" as const }]);
  const write = vi.fn().mockResolvedValue({ kind: "written", version: { ...version, contentHash: "two" } });
  const pause = vi.fn();
  const scope = effectScope();
  const format = vi.fn(async (tab: (typeof tabs)[number]) => tab.sql);
  const saved = vi.fn((tab: (typeof tabs)[number], next: typeof version, sql: string) => {
    tab.originalSql = sql;
    tab.externalSqlFileVersion = next;
  });
  const update = vi.fn((id: string, sql: string) => {
    tabs.find((tab) => tab.id === id)!.sql = sql;
  });
  const history = scope.run(() => useExternalSqlRevisions(() => tabs, { write, format, saved, update }, pause))!;
  const tab = tabs[0]!;
  history.openHistory(tab.id);
  if (history.state.value) history.state.value.enabled = enabled;
  history.selected.value = "";
  return { tab, tabs, history, scope, write, pause, format, update, saved };
};
afterEach(() => vi.useRealTimers());
it("writes only the latest edit, keeps its encoding and preserves the previous version", async () => {
  const { tab, history, write, scope } = setup();
  tab.sql = "first";
  await nextTick();
  await vi.advanceTimersByTimeAsync(1000);
  tab.sql = "second";
  await nextTick();
  await vi.advanceTimersByTimeAsync(2000);
  expect(write).toHaveBeenCalledExactlyOnceWith("test.sql", "second", { encoding: "auto", expectedContentHash: "one" });
  expect(tab.originalSql).toBe("second");
  history.openHistory(tab.id);
  expect(history.state.value?.versions.map((v) => v.sql)).toEqual(["second", "old"]);
  scope.stop();
});
it.each(["conflict", "missing"])("pauses on %s without discarding edits", async (kind) => {
  const { tab, write, scope, pause } = setup();
  write.mockResolvedValueOnce({ kind });
  tab.sql = "x";
  await nextTick();
  await vi.advanceTimersByTimeAsync(5000);
  expect(pause).toHaveBeenCalledOnce();
  expect(tab.originalSql).toBe("old");
  expect(tab.sql).toBe("x");
  scope.stop();
});
it("does not mark a newer edit as saved or write again after closing", async () => {
  const { tab, tabs, write, scope } = setup();
  write.mockImplementationOnce(async () => {
    tab.sql = "newer";
    return { kind: "written", version: { ...version, contentHash: "two" } };
  });
  tab.sql = "older";
  await nextTick();
  await vi.advanceTimersByTimeAsync(2000);
  expect(tab.originalSql).toBe("older");
  expect(tab.sql).toBe("newer");
  tabs.length = 0;
  await nextTick();
  await vi.advanceTimersByTimeAsync(5000);
  expect(write).toHaveBeenCalledOnce();
  scope.stop();
});

it.each(["test.ddl", "test.PSQL", "test.plsql", "test.prc", "test.trg", "test.tsql", "test.js", "test.mjs"])("uses the shared format and saved callbacks for %s", async (path) => {
  const { tab, scope, format, write, saved, update } = setup(path);
  format.mockResolvedValueOnce("SELECT 1");
  tab.sql = "select 1";
  await nextTick();
  await vi.advanceTimersByTimeAsync(2000);
  expect(write).toHaveBeenCalledExactlyOnceWith(path, "SELECT 1", { encoding: "auto", expectedContentHash: "one" });
  expect(saved).toHaveBeenCalledExactlyOnceWith(tab, expect.objectContaining({ contentHash: "two" }), "SELECT 1");
  expect(update).toHaveBeenCalledExactlyOnceWith(tab.id, "SELECT 1");
  expect(tab.originalSql).toBe("SELECT 1");
  expect(tab.sql).toBe("SELECT 1");
  scope.stop();
});
it("restores a version only to the editor, preserving the current draft and disabling autosave", async () => {
  const { tab, history, scope, write, update } = setup();
  tab.sql = "unsaved draft";
  await nextTick();
  history.openHistory(tab.id);
  history.restore(0);
  expect(tab.sql).toBe("old");
  expect(update).toHaveBeenCalledExactlyOnceWith(tab.id, "old");
  expect(history.selected.value).toBe("");
  history.openHistory(tab.id);
  expect(history.state.value?.enabled).toBe(false);
  expect(history.state.value?.versions.map((v) => v.sql)).toContain("unsaved draft");
  history.selected.value = "";
  tab.sql = "further edit";
  await nextTick();
  await vi.advanceTimersByTimeAsync(4000);
  expect(write).not.toHaveBeenCalled();
  scope.stop();
});
it.each([
  ["test.sql", false],
  ["test.csv", true],
] as const)("never saves an ineligible or disabled tab %s", async (path, enabled) => {
  const { tab, scope, format, write } = setup(path, enabled);
  tab.sql = "manual edits";
  await nextTick();
  await vi.advanceTimersByTimeAsync(5000);
  expect(format).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  scope.stop();
});
it("abandons stale formatting if editing continues before the write", async () => {
  const { tab, scope, write, format } = setup();
  format.mockImplementationOnce(async () => {
    tab.sql = "newer";
    return "OLD";
  });
  tab.sql = "older";
  await nextTick();
  await vi.advanceTimersByTimeAsync(2000);
  expect(write).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(2000);
  expect(write).toHaveBeenCalledExactlyOnceWith("test.sql", "newer", { encoding: "auto", expectedContentHash: "one" });
  scope.stop();
});
it("does not apply formatting or advance the baseline on conflict", async () => {
  const { tab, scope, write, format, saved, update, pause } = setup();
  format.mockResolvedValueOnce("FORMATTED");
  write.mockResolvedValueOnce({ kind: "conflict" });
  tab.sql = "still typing";
  await nextTick();
  await vi.advanceTimersByTimeAsync(2000);
  expect(tab.sql).toBe("still typing");
  expect(saved).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
  expect(pause).toHaveBeenCalledOnce();
  scope.stop();
});
