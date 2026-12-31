import { it, expect, vi } from "vitest";
import type { TransferTaskConfig } from "@/types/database";
import { nextLocalTransfer, scheduledAppend, tickTransfer } from "../dailyTransfer";
const c = { objects: { TABLE: ["a"] }, sourceDatabase: "a", targetDatabase: "b", mode: "append", content: "dataOnly", targetTableNameCase: "preserve", dropTargetConfirmed: true } as TransferTaskConfig;
it("accepts safe appends without reusing old approvals", () => {
  expect(scheduledAppend(c, "test")).toMatchObject({ dropTargetConfirmed: false, createTable: false, tables: ["a"] });
  for (const override of [{ dropTargetBeforeCreate: true }, { mode: "overwrite" as const }, { createTargetDatabase: true }, { tableFilters: { a: "id>2" } }]) expect(scheduledAppend({ ...c, ...override }, "test")).toBeNull();
});
it("advances by local calendar and skips missed slots, overlaps and changed tasks", async () => {
  const now = new Date(2026, 1, 28, 2);
  expect(nextLocalTransfer("02:00", now)).toEqual(new Date(2026, 2, 1, 2));
  expect(nextLocalTransfer("24:00")).toBeNull();
  const p = { time: "02:00", enabled: true, approved: "ok", next: +now, running: true, last: 0, details: "", status: "" };
  const run = vi.fn(async () => "success");
  await tickTransfer(p, +now, () => "ok", run);
  expect(p.status).toBe("busy");
  p.running = false;
  await tickTransfer(p, p.next + 15 * 60_000, () => "ok", run);
  expect(p.status).toBe("missed");
  await tickTransfer(p, p.next, () => "updated", run);
  expect(p.enabled).toBe(false);
  expect(run).not.toHaveBeenCalled();
});
it("runs only once per slot and records failures", async () => {
  const p = { time: "02:00", enabled: true, approved: "ok", next: 0, running: false, last: 0, details: "", status: "" };
  const run = vi.fn(async () => {
    throw new Error("test");
  });
  await Promise.all([tickTransfer(p, 100, () => "ok", run), tickTransfer(p, 100, () => "ok", run)]);
  expect(run).toHaveBeenCalledOnce();
  expect(p.status).toBe("failed");
  expect(p.running).toBe(false);
});

it("restores the requested clock time on the day after a DST gap", () => {
  expect(nextLocalTransfer("02:30", new Date(2026, 2, 29, 12))).toEqual(new Date(2026, 2, 30, 2, 30));
  expect(nextLocalTransfer("02:30", new Date(2026, 2, 8, 12))).toEqual(new Date(2026, 2, 9, 2, 30));
  expect(nextLocalTransfer("02:30", new Date(2026, 11, 31, 12))).toEqual(new Date(2027, 0, 1, 2, 30));
});
it("catches up a throttled tick once and pauses before the next slot on changes", async () => {
  const now = +new Date(2026, 5, 7, 2);
  const plan = { time: "02:00", enabled: true, approved: "ok", next: now, running: false, last: 0, details: "", status: "" };
  const run = vi.fn(async () => "success");
  for (const minutes of [8, 9]) await tickTransfer(plan, now + minutes * 60000, () => "ok", run);
  expect(run).toHaveBeenCalledOnce();
  await tickTransfer(plan, now + 10 * 60000, () => "", run);
  expect(plan.enabled).toBe(false);
  expect(plan.status).toBe("changed");
});
it("a manual pause during execution retains the outcome of the started run", async () => {
  const plan = { time: "02:00", enabled: true, approved: "ok", next: 0, running: false, last: 0, details: "", status: "" };
  await tickTransfer(
    plan,
    100,
    () => "ok",
    async () => {
      plan.enabled = false;
      return "success";
    },
  );
  expect(plan.status).toBe("success");
  expect(plan.running).toBe(false);
});
