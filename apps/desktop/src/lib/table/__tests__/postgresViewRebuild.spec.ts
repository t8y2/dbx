import { describe, expect, it, vi, beforeEach } from "vitest";
import type { PostgresViewSavePlan } from "@/lib/table/viewDdl";

const planPostgresViewSave = vi.fn();
vi.mock("@/lib/table/viewDdl", () => ({ planPostgresViewSave: (...args: unknown[]) => planPostgresViewSave(...args) }));

const messages: Record<string, string> = {
  "objects.postgresViewRebuildIntro": "intro",
  "objects.postgresViewChangeAdded": "added {column}",
  "objects.postgresViewChangeRemoved": "removed {column}",
  "objects.postgresViewChangeRenamed": "renamed {from}->{to}",
  "objects.postgresViewChangeRetyped": "retyped {column} {from}->{to}",
  "objects.postgresViewChangeReordered": "reordered {from}->{to}",
  "objects.postgresViewRebuildLoss": "loss",
  "objects.postgresViewRebuildDependents": "dependents {objects}",
  "objects.postgresViewRebuildOwner": "owner {owner}",
  "objects.postgresViewRebuildGrants": "grants {grants}",
  "objects.postgresViewRebuildColumnComments": "comments {columns}",
  "objects.postgresViewRebuildRules": "rules {rules}",
  "objects.postgresViewRebuildOutro": "outro",
  "objects.postgresViewRebuildTitle": "rebuild {name}",
  "objects.postgresViewRebuildConfirm": "rebuild",
};
vi.mock("@/i18n", () => ({
  default: {
    global: {
      t: (key: string, values?: Record<string, unknown>) => (messages[key] ?? key).replace(/\{(\w+)\}/g, (_, name: string) => String(values?.[name] ?? "")),
    },
  },
}));

const { supportsPostgresViewRebuild, describePostgresViewColumnChange, buildPostgresViewRebuildMessage, buildPostgresViewRebuildRequest, planPostgresViewRebuild } = await import("@/lib/table/postgresViewRebuild");

function plan(overrides: Partial<PostgresViewSavePlan> = {}): PostgresViewSavePlan {
  return {
    needsRebuild: true,
    changes: [],
    impact: { grants: [], columnComments: [], rules: [] },
    dependents: [],
    blockers: [],
    rebuildSql: [],
    replaceSql: "",
    ...overrides,
  };
}

describe("postgres view rebuild planning", () => {
  beforeEach(() => planPostgresViewSave.mockReset());

  it("only runs for PostgreSQL views", () => {
    expect(supportsPostgresViewRebuild("postgres", "VIEW")).toBe(true);
    expect(supportsPostgresViewRebuild("kingbase", "VIEW")).toBe(true);
    expect(supportsPostgresViewRebuild("redshift", "VIEW")).toBe(false);
    expect(supportsPostgresViewRebuild("postgres", "TABLE")).toBe(false);
    expect(supportsPostgresViewRebuild(undefined, "VIEW")).toBe(false);
  });

  it("describes every change kind", () => {
    expect(describePostgresViewColumnChange({ kind: "retyped", from: "tbsj", fromDataType: "timestamp(3)", toDataType: "text" })).toBe("retyped tbsj timestamp(3)->text");
    expect(describePostgresViewColumnChange({ kind: "renamed", from: "a", to: "b" })).toBe("renamed a->b");
  });

  it("lists the changes and everything the rebuild discards", () => {
    const message = buildPostgresViewRebuildMessage(
      plan({
        changes: [{ kind: "retyped", from: "tbsj", fromDataType: "timestamp(3) without time zone", toDataType: "text" }],
        impact: { owner: "app", grants: ["reporting=SELECT"], columnComments: ["visits"], rules: ["r1"] },
        dependents: ["public.downstream"],
      }),
    );
    expect(message).toContain("retyped tbsj timestamp(3) without time zone->text");
    expect(message).toContain("dependents public.downstream");
    expect(message).toContain("owner app");
    expect(message).toContain("grants reporting=SELECT");
    expect(message).toContain("comments visits");
    expect(message).toContain("rules r1");
  });

  it("omits the loss section when nothing is lost", () => {
    const message = buildPostgresViewRebuildMessage(plan({ changes: [{ kind: "removed", from: "x" }] }));
    expect(message).not.toContain("loss");
  });

  it("builds the confirmation request from the plan", () => {
    expect(buildPostgresViewRebuildRequest(plan(), "daily")).toEqual({ title: "rebuild daily", message: "intro\n\n\n\noutro", confirmLabel: "rebuild" });
  });

  it("skips engines that do not enforce the column list", async () => {
    const result = await planPostgresViewRebuild({
      connectionId: "c",
      database: "d",
      databaseType: "mysql",
      objectType: "VIEW",
      schema: "s",
      name: "v",
      source: "SELECT 1",
    });
    expect(result).toBeNull();
    expect(planPostgresViewSave).not.toHaveBeenCalled();
  });

  it("passes the edited source through for PostgreSQL views", async () => {
    planPostgresViewSave.mockResolvedValue(plan());
    const result = await planPostgresViewRebuild({
      connectionId: "c",
      database: "d",
      databaseType: "postgres",
      objectType: "VIEW",
      schema: "s",
      name: "v",
      source: "SELECT to_char(now(), 'YYYY-MM-DD') AS tbsj",
    });
    expect(result?.needsRebuild).toBe(true);
    expect(planPostgresViewSave).toHaveBeenCalledWith({
      connectionId: "c",
      database: "d",
      schema: "s",
      name: "v",
      source: "SELECT to_char(now(), 'YYYY-MM-DD') AS tbsj",
    });
  });

  it("returns null instead of blocking the save when planning fails", async () => {
    planPostgresViewSave.mockRejectedValueOnce(new Error("connection lost"));
    const result = await planPostgresViewRebuild({
      connectionId: "c",
      database: "d",
      databaseType: "postgres",
      objectType: "VIEW",
      schema: "s",
      name: "v",
      source: "SELECT 1",
    });
    expect(result).toBeNull();
  });
});
