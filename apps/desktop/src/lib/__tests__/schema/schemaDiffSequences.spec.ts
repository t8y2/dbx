import { beforeEach, describe, expect, it, vi } from "vitest";
import { removeSchemaDiffSession, startSchemaDiffSession, type SchemaDiffSessionConfig } from "@/composables/useSchemaDiffSession";
import * as api from "@/lib/backend/api";
import { shouldLoadSchemaDiffExtraObjectPhase, usesSchemaDiffMysqlSequenceMode } from "@/lib/schema/schemaDiffProgress";
import { getDefaultOptionsForDbType, type SchemaDiffCompareOptions } from "@/types/schemaDiff";
import type { DatabaseType } from "@/types/database";

vi.mock("@/lib/backend/api", () => ({
  connectionIdentifierQuote: vi.fn(async () => '"'),
  listSequences: vi.fn(async (id: string) => [{ name: id + "_seq" }]),
  prepareSchemaDiff: vi.fn(async () => ({ diffs: [] })),
}));
vi.mock("@/composables/useDialogSources", () => ({ openSchemaDiffSession: vi.fn() }));
vi.mock("@/composables/useExportTracker", () => ({ useExportTracker: () => ({ addSchemaDiffTask: vi.fn(), updateCompareTask: vi.fn() }) }));

async function compare(source: DatabaseType, target: DatabaseType, overrides: Partial<SchemaDiffCompareOptions> = {}, profiles: Pick<SchemaDiffSessionConfig, "sourceDriverProfile" | "targetDriverProfile"> = {}) {
  const options = { ...getDefaultOptionsForDbType(target), tables: false, functions: false, owners: false, rules: false, ...overrides };
  const session = startSchemaDiffSession(
    {
      sourceConnectionId: "left",
      sourceDatabase: "origin",
      sourceSchema: "src",
      sourceDbType: source,
      targetConnectionId: "right",
      targetDatabase: "copy",
      targetSchema: "dst",
      targetDbType: target,
      ...profiles,
      options,
      ignoreComments: false,
      label: "sequence comparison",
    },
    { tableListLoader: { load: vi.fn() } },
  );
  await vi.waitFor(() => expect(session.status).not.toBe("running"));
  removeSchemaDiffSession(session.id);
  return session;
}

describe("Schema Diff sequence metadata", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("keeps product-specific MySQL modes out of PostgreSQL sequence comparison", () => {
    expect(usesSchemaDiffMysqlSequenceMode({ db_type: "gaussdb", driver_profile: "GaussDB-M" })).toBe(true);
    expect(usesSchemaDiffMysqlSequenceMode({ db_type: "gaussdb", driver_profile: "gaussdb" })).toBe(false);
    expect(usesSchemaDiffMysqlSequenceMode({ db_type: "gaussdb" }, "`")).toBe(true);
    expect(usesSchemaDiffMysqlSequenceMode({ db_type: "kingbase", database_info: { compatibilityMode: "PG" } }, "`")).toBe(true);
    expect(usesSchemaDiffMysqlSequenceMode({ db_type: "kingbase", database_info: { compatibilityMode: "MySQL" } }, '"')).toBe(false);
    expect(usesSchemaDiffMysqlSequenceMode({ db_type: "kingbase", database_info: { compatibilityMode: "MySQL" } })).toBe(false);
  });

  it.each([{ sourceDriverProfile: "GaussDB-M" }, { targetDriverProfile: "gaussdb-m" }])("excludes GaussDB-M JDBC sessions without relying on the dialog (%o)", async (profiles) => {
    const session = await compare("gaussdb", "gaussdb", { sequences: true }, profiles);
    expect(session.status).toBe("completed");
    expect(api.connectionIdentifierQuote).not.toHaveBeenCalled();
    expect(api.listSequences).not.toHaveBeenCalled();
    expect(api.prepareSchemaDiff).toHaveBeenCalledWith(expect.objectContaining({ sourceSequences: [], targetSequences: [] }));
  });

  it.each(["kingbase", "gaussdb"] as const)("checks the selected %s databases and skips both catalogs for a MySQL-mode target", async (dbType) => {
    vi.mocked(api.connectionIdentifierQuote).mockResolvedValueOnce('"').mockResolvedValueOnce("`");
    const session = await compare(dbType, dbType);
    expect(session.status).toBe("completed");
    expect(vi.mocked(api.connectionIdentifierQuote).mock.calls).toEqual([
      ["left", "origin"],
      ["right", "copy"],
    ]);
    expect(api.listSequences).not.toHaveBeenCalled();
    expect(api.prepareSchemaDiff).toHaveBeenCalledWith(expect.objectContaining({ sourceSequences: [], targetSequences: [] }));
  });

  it("does not compare a MySQL-mode Kingbase source against a PostgreSQL catalog", async () => {
    vi.mocked(api.connectionIdentifierQuote).mockResolvedValueOnce("`");
    const session = await compare("kingbase", "postgres", { sequences: true });
    expect(session.status).toBe("completed");
    expect(api.listSequences).not.toHaveBeenCalled();
    expect(api.prepareSchemaDiff).toHaveBeenCalledWith(expect.objectContaining({ sourceSequences: [], targetSequences: [] }));
  });

  it("fails before loading either catalog if compatibility cannot be confirmed", async () => {
    vi.mocked(api.connectionIdentifierQuote).mockResolvedValueOnce('"').mockResolvedValueOnce(undefined);
    const session = await compare("gaussdb", "kingbase");
    expect(session.status).toBe("failed");
    expect(session.error).toContain("kingbase compatibility mode");
    expect(api.listSequences).not.toHaveBeenCalled();
    expect(api.prepareSchemaDiff).not.toHaveBeenCalled();
  });

  it.each(["gaussdb", "kingbase"] as const)("loads both %s sequence catalogs without enabling PostgreSQL rule or owner metadata", async (dbType) => {
    const session = await compare(dbType, dbType, { rules: true, owners: true });
    expect(session.status).toBe("completed");
    expect(shouldLoadSchemaDiffExtraObjectPhase(dbType, dbType, session.config.options)).toBe(true);
    expect(vi.mocked(api.listSequences).mock.calls).toEqual([
      ["left", "origin", "src", false],
      ["right", "copy", "dst", false],
    ]);
    expect(api.prepareSchemaDiff).toHaveBeenCalledWith(expect.objectContaining({ sourceSequences: [{ name: "left_seq" }], targetSequences: [{ name: "right_seq" }], sourceRules: [], targetOwners: [] }));
  });

  it("preserves the last-value opt-in on compatible cross-engine pairs", async () => {
    const session = await compare("postgres", "gaussdb", { sequences: true, sequenceLastValues: true });
    expect(session.status).toBe("completed");
    expect(api.listSequences).toHaveBeenCalledWith("left", "origin", "src", true);
    expect(api.listSequences).toHaveBeenCalledWith("right", "copy", "dst", true);
  });

  it.each([
    ["kingbase", "gaussdb", false],
    ["mysql", "kingbase", true],
    ["jdbc", "gaussdb", true],
    ["gaussdb", "mysql", true],
  ] as const)("does not invent sequence changes for %s to %s when disabled or unavailable", async (source, target, sequences) => {
    const session = await compare(source, target, { sequences });
    expect(session.status).toBe("completed");
    expect(shouldLoadSchemaDiffExtraObjectPhase(source, target, session.config.options)).toBe(false);
    expect(api.connectionIdentifierQuote).not.toHaveBeenCalled();
    expect(api.listSequences).not.toHaveBeenCalled();
    expect(api.prepareSchemaDiff).toHaveBeenCalledWith(expect.objectContaining({ sourceSequences: [], targetSequences: [] }));
  });

  it("aborts before diffing if either catalog is unavailable", async () => {
    vi.mocked(api.listSequences).mockRejectedValueOnce(new Error("sequence metadata denied"));
    const session = await compare("gaussdb", "kingbase");
    expect(session.error).toBe("sequence metadata denied");
    expect(api.prepareSchemaDiff).not.toHaveBeenCalled();
  });
});
