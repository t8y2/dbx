import { describe, expect, it } from "vitest";
import { chooseRoutineBackupName, rewriteRoutineCreateName, routineBackupName, supportsRoutineBackup } from "@/lib/routine/routineBackup";

const SHOW_CREATE = "CREATE DEFINER=`root`@`localhost` PROCEDURE `sync_users`()\nBEGIN\n  CALL `sync_users`();\nEND";

describe("routineBackupName", () => {
  it("uses a 14-digit local timestamp by default", () => {
    const now = new Date(2026, 11, 13, 14, 30, 25, 7);
    expect(routineBackupName("sync_users", now)).toBe("sync_users_20261213143025");
  });

  it("zero-pads every component", () => {
    const now = new Date(2026, 0, 2, 3, 4, 5, 60);
    expect(routineBackupName("p", now)).toBe("p_20260102030405");
  });

  it("adds 3-digit milliseconds only when the 14-digit name already exists", () => {
    const now = new Date(2026, 11, 13, 14, 30, 25, 7);
    expect(chooseRoutineBackupName("sync_users", () => false, now)).toBe("sync_users_20261213143025");
    expect(chooseRoutineBackupName("sync_users", (name) => name === "sync_users_20261213143025", now)).toBe("sync_users_20261213143025007");
  });
});

describe("rewriteRoutineCreateName", () => {
  it("replaces only the declaration name and keeps DEFINER, parameters and body verbatim", () => {
    const rewritten = rewriteRoutineCreateName(SHOW_CREATE, "sync_users_20261213143025007", "PROCEDURE");
    expect(rewritten).toBe("CREATE DEFINER=`root`@`localhost` PROCEDURE `sync_users_20261213143025007`()\nBEGIN\n  CALL `sync_users`();\nEND");
  });

  it("escapes backticks in a custom backup name", () => {
    const rewritten = rewriteRoutineCreateName(SHOW_CREATE, "we`ird", "PROCEDURE");
    expect(rewritten).toContain("PROCEDURE `we``ird`()");
  });

  it("handles CREATE FUNCTION with a definer", () => {
    const source = "CREATE DEFINER= CURRENT_USER FUNCTION `f`(x INT) RETURNS INT RETURN x";
    expect(rewriteRoutineCreateName(source, "f_backup", "FUNCTION")).toBe("CREATE DEFINER= CURRENT_USER FUNCTION `f_backup`(x INT) RETURNS INT RETURN x");
  });

  it("rejects a mismatched object type or an unparseable source", () => {
    expect(rewriteRoutineCreateName(SHOW_CREATE, "backup", "FUNCTION")).toBeNull();
    expect(rewriteRoutineCreateName("SELECT 1", "backup", "PROCEDURE")).toBeNull();
  });
});

describe("supportsRoutineBackup", () => {
  it("covers the MySQL family only", () => {
    expect(supportsRoutineBackup("mysql")).toBe(true);
    expect(supportsRoutineBackup("goldendb")).toBe(true);
    expect(supportsRoutineBackup("postgres")).toBe(false);
    expect(supportsRoutineBackup(undefined)).toBe(false);
  });
});
