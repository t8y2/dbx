import { it, vi, expect } from "vitest";
import { sequenceRequest, runManualSequence } from "../manualSequence";
import type { TransferTask } from "@/types/database";
const steps = ["a", "b", "c"].map((name, i) => ({ name, taskId: name, approval: "ok", file: i === 1 ? "sample.sql" : undefined }));
it("waits for actual completion of each approved step and stops on failure", async () => {
  const order: string[] = [];
  const result = await runManualSequence(steps, {
    current: () => "ok",
    stopped: () => false,
    approve: async (step) => {
      order.push("review" + step.name);
      return true;
    },
    execute: async (step) => {
      await Promise.resolve();
      order.push("run" + step.name);
      return step.file ? "failed" : "done";
    },
  });
  expect(order).toEqual(["reviewa", "runa", "reviewb", "runb"]);
  expect(result).toEqual({ completed: 1, status: "failed" });
});
it("rechecks the saved target after approval, including cancellation", async () => {
  for (const cancel of [false, true]) {
    let changed = false;
    const execute = vi.fn();
    await runManualSequence(steps, {
      current: () => (changed ? "different" : "ok"),
      stopped: () => false,
      approve: async () => {
        changed = true;
        return !cancel;
      },
      execute,
    });
    expect(execute).not.toHaveBeenCalled();
  }
});
it("rejects rebuild and refuses to restore confirmation flags", () => {
  const task = { config: { sourceDatabase: "a", targetDatabase: "b", objects: { TABLE: ["events"] }, content: "dataOnly", mode: "append", targetTableNameCase: "preserve", dropTargetConfirmed: true } } as TransferTask;
  expect(sequenceRequest(task, "id")?.dropTargetConfirmed).toBe(false);
  task.config.dropTargetBeforeCreate = true;
  expect(sequenceRequest(task, "id")).toBeNull();
});
