import { expect, it } from "vitest";
import { matchesActiveProcess } from "@/lib/database/processListDrivers";

it("uses MySQL state duration and explicit lock states, including prepared queries", () => {
  const row = { id: 11, command: "Execute", time: 4, state: "Waiting for table metadata lock", info: "SELECT * FROM orders" };
  expect(matchesActiveProcess(row, "mysql", 4, true)).toBe(true);
  expect(matchesActiveProcess(row, "mysql", 5, false)).toBe(false);
  expect(matchesActiveProcess({ ...row, state: "updating" }, "mysql", 0, true)).toBe(false);
  expect(matchesActiveProcess({ ...row, command: "Sleep" }, "mysql", 0, false)).toBe(false);
  expect(matchesActiveProcess({ ...row, info: null }, "mysql", 0, false)).toBe(false);
});

it("filters PostgreSQL by the running query and distinguishes regular locks from other waits", () => {
  const row = { id: 98, state: "active", time: 3, wait: "Lock:relation", query: "SELECT * FROM orders" };
  expect(matchesActiveProcess(row, "postgres", 3, true)).toBe(true);
  expect(matchesActiveProcess(row, "postgres", 4, false)).toBe(false);
  expect(matchesActiveProcess({ ...row, wait: "Lock" }, "postgres", 3, true)).toBe(true);
  for (const wait of ["LWLock:BufferMapping", "Timeout:PgSleep", "IO:DataFileRead", null]) {
    expect(matchesActiveProcess({ ...row, wait }, "postgres", 0, true)).toBe(false);
  }
  expect(matchesActiveProcess({ ...row, state: "idle in transaction" }, "postgres", 0, false)).toBe(false);
  expect(matchesActiveProcess({ ...row, query: "<insufficient privilege>" }, "postgres", 0, false)).toBe(false);
});
