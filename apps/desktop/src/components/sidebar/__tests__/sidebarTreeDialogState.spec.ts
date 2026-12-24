import { describe, expect, it } from "vitest";
import { pendingSidebarTableMutations, resetSidebarTreeDialogState, sidebarDangerRunningCancel, sidebarDangerRunningDismiss, sidebarDangerRunningExecutionId } from "../sidebarTreeDialogState";

describe("resetSidebarTreeDialogState", () => {
  it("clears the danger-running singleton", () => {
    sidebarDangerRunningExecutionId.value = "exec-1";
    sidebarDangerRunningCancel.value = () => {};
    sidebarDangerRunningDismiss.value = () => {};
    pendingSidebarTableMutations.set("exec-1", { target: { id: "alpha", label: "alpha", type: "table", connectionId: "pg", database: "test" }, phase: "running" });

    resetSidebarTreeDialogState();

    expect(sidebarDangerRunningExecutionId.value).toBe("");
    expect(sidebarDangerRunningCancel.value).toBeNull();
    expect(sidebarDangerRunningDismiss.value).toBeNull();
    expect(pendingSidebarTableMutations.size).toBe(0);
  });
});
