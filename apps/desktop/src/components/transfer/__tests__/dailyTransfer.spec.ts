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
  await tickTransfer(p, p.next + 60000, () => "ok", run);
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
