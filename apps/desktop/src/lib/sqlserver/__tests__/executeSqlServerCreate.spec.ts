import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionConfig } from "@/types/database";

const mocks = vi.hoisted(() => ({ executeQuery: vi.fn(), guard: vi.fn() }));
vi.mock("@/lib/backend/api", () => ({ executeQuery: mocks.executeQuery }));
vi.mock("@/lib/database/productionExecutionGuard", () => ({ executeWithProductionContextGuard: mocks.guard }));

import { executeSqlServerCreate, sqlServerErrorText, type SqlServerCreateRequest } from "../executeSqlServerCreate";
import { sqlServerSecretLiteral } from "../sqlServerCreateScript";

const request: SqlServerCreateRequest = {
  connection: { id: "c1" } as ConnectionConfig,
  database: "master",
  buildScript: (mask) => ({ statements: [`CREATE LOGIN [x] WITH PASSWORD = ${sqlServerSecretLiteral("s3cret", mask)};`] }),
  secrets: ["s3cret"],
  source: "test",
  scope: "connection",
};

describe("executeSqlServerCreate", () => {
  beforeEach(() => {
    mocks.executeQuery.mockReset();
    mocks.guard.mockReset().mockImplementation((options) => options.execute());
  });

  it("reviews the masked script and executes the real one", async () => {
    await expect(executeSqlServerCreate(request)).resolves.toBe(true);
    expect(mocks.guard.mock.calls[0][0].reviewText).not.toContain("s3cret");
    expect(mocks.guard.mock.calls[0][0].scope).toBe("connection");
    expect(mocks.executeQuery).toHaveBeenCalledWith("c1", "master", "CREATE LOGIN [x] WITH PASSWORD = N's3cret';");
  });

  it("reports a declined confirmation without executing", async () => {
    mocks.guard.mockResolvedValue(undefined);
    await expect(executeSqlServerCreate(request)).resolves.toBe(false);
    expect(mocks.executeQuery).not.toHaveBeenCalled();
  });

  it("does not leak the secret through a server error", async () => {
    mocks.executeQuery.mockRejectedValue(new Error("Incorrect syntax near 's3cret'"));
    await expect(executeSqlServerCreate(request)).rejects.toThrow("Incorrect syntax near '******'");
  });
});

it("keeps only what the server said and its number", () => {
  const wrapped = "Token error: 'You can't drop it.' on server HQ executing sp_x on line 4 (code: 15138, state: 1, class: 16)\nSQL text omitted from user-facing error; enable debug SQL diagnostics to inspect the original statement.";
  expect(sqlServerErrorText(wrapped)).toBe("You can't drop it. (15138)");
  expect(sqlServerErrorText("connection reset")).toBe("connection reset");
});
