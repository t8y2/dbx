import { describe, expect, it } from "vitest";
import { postgresTableGrantStatements as plan, type PostgresTableGrant } from "./postgresTableGrants";

describe("PostgreSQL table access deltas", () => {
  const grant: PostgresTableGrant = { action: "GRANT", role: ' Bob" ', privileges: ["SELECT", "INSERT"] };
  it("targets exactly one table and preserves identity spelling", () => {
    expect(plan('a"b', "*", [grant, { role: "reporting", action: "REVOKE", privileges: ["UPDATE"] }])).toEqual(['GRANT SELECT, INSERT ON TABLE "a""b"."*" TO " Bob"" ";', 'REVOKE UPDATE ON TABLE "a""b"."*" FROM "reporting";']);
  });
  it("does not grant privileges implicitly", () => {
    expect(plan(undefined, "", [])).toEqual([]);
    expect(plan(undefined, "users", [{ ...grant, role: "public" }])[0]).toBe('GRANT SELECT, INSERT ON TABLE "users" TO "public";');
  });
  it("rejects incomplete, conflicting and invalid restored changes", () => {
    for (const change of [{ role: "" }, { action: "GRANT;" }, { privileges: ["ALL"] }, { privileges: [] }, { privileges: ["SELECT", "SELECT"] }]) {
      expect(() => plan(undefined, "users", [{ ...grant, ...change } as PostgresTableGrant])).toThrow();
    }
    expect(() => plan(undefined, "users", [grant, { ...grant, action: "REVOKE" }])).toThrow();
  });
});
