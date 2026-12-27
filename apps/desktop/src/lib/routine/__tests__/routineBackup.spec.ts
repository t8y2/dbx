import { describe, expect, it } from "vitest";
import { chooseRoutineBackupName, routineBackupName, stripRoutineDefiner, supportsRoutineBackup } from "@/lib/routine/routineBackup";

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

describe("stripRoutineDefiner", () => {
  it("removes a DEFINER account clause and keeps the rest verbatim", () => {
    const source = "CREATE DEFINER=`root`@`localhost` PROCEDURE `sync_users`()\nBEGIN\n  CALL `sync_users`();\nEND";
    expect(stripRoutineDefiner(source)).toBe("CREATE PROCEDURE `sync_users`()\nBEGIN\n  CALL `sync_users`();\nEND");
  });

  it("handles escaped backticks and is case-insensitive", () => {
    const source = "CREATE definer=`u``ser`@`host``name` FUNCTION `f`(x INT) RETURNS INT RETURN x";
    expect(stripRoutineDefiner(source)).toBe("CREATE FUNCTION `f`(x INT) RETURNS INT RETURN x");
  });

  it("leaves a definition without DEFINER untouched", () => {
    const source = "CREATE PROCEDURE p() BEGIN END";
    expect(stripRoutineDefiner(source)).toBe(source);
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
