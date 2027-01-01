import { describe, expect, it } from "vitest";
import { backendSupportsDriverTargetFilter, blockerConnectionIds, driverBatchFilter, partitionDriverUpdateTargets, selectBlockedRetryTargets, shouldPromptBlockedDriversAfterBatch } from "@/lib/updates/driverUpdateBlocker";
import type { AgentUpdateBlocker } from "@/lib/backend/tauri";

function blocker(overrides: Partial<AgentUpdateBlocker> = {}): AgentUpdateBlocker {
  return { db_type: "oracle", label: "Oracle", connections: ["生产"], connection_ids: ["conn-prod"], ...overrides };
}

describe("partitionDriverUpdateTargets", () => {
  it("keeps unblocked drivers updatable when another driver is blocked", () => {
    expect(partitionDriverUpdateTargets(["oracle", "dameng", "mysql"], [blocker()])).toEqual({
      targets: ["dameng", "mysql"],
      blocked: ["oracle"],
    });
  });

  it("returns every driver blocked when all are in use", () => {
    expect(partitionDriverUpdateTargets(["oracle"], [blocker()])).toEqual({ targets: [], blocked: ["oracle"] });
  });

  it("passes every driver through when there are no blockers", () => {
    expect(partitionDriverUpdateTargets(["oracle", "dameng"], [])).toEqual({ targets: ["oracle", "dameng"], blocked: [] });
  });
});

describe("blockerConnectionIds", () => {
  it("prefers backend connection ids and drops duplicates", () => {
    const blockers = [blocker({ db_type: "oracle", connection_ids: ["conn-1", "conn-2"] }), blocker({ db_type: "dameng", connections: ["报表"], connection_ids: ["conn-2"] })];
    expect(blockerConnectionIds(blockers, [{ id: "conn-1", name: "生产" }])).toEqual(["conn-1", "conn-2"]);
  });

  it("falls back to matching names when the backend does not report ids", () => {
    const blockers = [blocker({ connections: ["生产", "报表"], connection_ids: undefined })];
    const connections = [
      { id: "conn-a", name: "生产", db_type: "oracle" as const },
      { id: "conn-b", name: "报表", db_type: "oracle" as const, driver_profile: "oracle" },
      { id: "conn-c", name: "测试", db_type: "mysql" as const },
    ];
    expect(blockerConnectionIds(blockers, connections)).toEqual(["conn-a", "conn-b"]);
  });

  it("refuses to guess when a connection name is shared by multiple connections", () => {
    const blockers = [blocker({ connections: ["prod"], connection_ids: undefined })];
    const connections = [
      { id: "mysql-id", name: "prod", db_type: "mysql" as const },
      { id: "oracle-id", name: "prod", db_type: "oracle" as const },
    ];
    expect(blockerConnectionIds(blockers, connections)).toEqual([]);
  });

  it("does not disconnect a uniquely named connection that maps to another driver", () => {
    const blockers = [blocker({ db_type: "oracle", connections: ["prod"], connection_ids: undefined })];
    const connections = [{ id: "mysql-id", name: "prod", db_type: "mysql" as const }];
    expect(blockerConnectionIds(blockers, connections)).toEqual([]);
  });

  it("refuses the name fallback when the connection's agent driver key is unknown", () => {
    const blockers = [blocker({ connections: ["生产"], connection_ids: undefined })];
    expect(blockerConnectionIds(blockers, [{ id: "conn-a", name: "生产" }])).toEqual([]);
    expect(blockerConnectionIds(blockers, [{ id: "conn-a", name: "生产", db_type: "sqlite" as const }])).toEqual([]);
  });

  it("matches connections that share an Agent driver key", () => {
    const blockers = [blocker({ db_type: "hive", label: "Hive", connections: ["kyuubi-prod"], connection_ids: undefined })];
    const connections = [{ id: "conn-k", name: "kyuubi-prod", db_type: "kyuubi" as const }];
    expect(blockerConnectionIds(blockers, connections)).toEqual(["conn-k"]);
  });

  it("matches sqlite-over-ssh connections to the sqlite-worker Agent", () => {
    const blockers = [blocker({ db_type: "sqlite-worker", label: "SQLite Worker", connections: ["ssh-sqlite"], connection_ids: undefined })];
    const connections = [
      { id: "conn-s", name: "ssh-sqlite", db_type: "sqlite" as const, transport_layers: [{ type: "ssh", enabled: true }] },
      { id: "conn-l", name: "local-sqlite", db_type: "sqlite" as const },
    ];
    const sshBlocker = [blocker({ db_type: "sqlite-worker", label: "SQLite Worker", connections: ["local-sqlite"], connection_ids: undefined })];
    expect(blockerConnectionIds(blockers, connections)).toEqual(["conn-s"]);
    expect(blockerConnectionIds(sshBlocker, connections)).toEqual([]);
  });

  it("returns no ids when neither ids nor names can be resolved", () => {
    expect(blockerConnectionIds([blocker({ connections: ["未知"], connection_ids: [] })], [])).toEqual([]);
  });
});

describe("selectBlockedRetryTargets", () => {
  it("retries only blocked drivers that are still updatable", () => {
    expect(selectBlockedRetryTargets(["oracle"], ["oracle", "dameng"])).toEqual(["oracle"]);
    expect(selectBlockedRetryTargets(["oracle", "dameng"], ["dameng"])).toEqual(["dameng"]);
    expect(selectBlockedRetryTargets(["oracle"], ["mysql"])).toEqual([]);
  });
});

describe("legacy backend compatibility", () => {
  it("detects legacy blocker payloads that omit connection ids", () => {
    expect(backendSupportsDriverTargetFilter([])).toBe(true);
    expect(backendSupportsDriverTargetFilter([blocker()])).toBe(true);
    expect(backendSupportsDriverTargetFilter([{ db_type: "oracle", label: "Oracle", connections: ["生产"], connection_ids: undefined }])).toBe(false);
  });

  it("only omits the db_types filter for an unrestricted initial full update", () => {
    expect(driverBatchFilter(["oracle", "dameng"], false)).toBeUndefined();
    expect(driverBatchFilter(["dameng"], true)).toEqual(["dameng"]);
    // A recovery target that happens to cover the whole current list must stay explicit.
    expect(driverBatchFilter(["oracle"], true)).toEqual(["oracle"]);
    expect(driverBatchFilter(["oracle", "dameng"], true)).toEqual(["oracle", "dameng"]);
  });
});

describe("shouldPromptBlockedDriversAfterBatch", () => {
  it("prompts when blocked drivers remain and the batch was not cancelled", () => {
    expect(shouldPromptBlockedDriversAfterBatch(1, false)).toBe(true);
  });

  it("still prompts after a single driver row was cancelled", () => {
    // Single-row cancel does not set the whole-batch cancel flag; the backend cancelled count is irrelevant here.
    expect(shouldPromptBlockedDriversAfterBatch(2, false)).toBe(true);
  });

  it("skips the prompt after an explicit whole-batch cancel", () => {
    expect(shouldPromptBlockedDriversAfterBatch(2, true)).toBe(false);
  });

  it("does not prompt when nothing was blocked", () => {
    expect(shouldPromptBlockedDriversAfterBatch(0, false)).toBe(false);
  });
});
