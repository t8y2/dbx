import { vi, it, expect } from "vitest";
import { requestInlineSql } from "../inlineSqlRequest";
import type { AiConfig } from "@/types/ai";
import type { ConnectionConfig } from "@/types/database";
const stubs = vi.hoisted(() => ({ stream: vi.fn(), cancel: vi.fn().mockResolvedValue(undefined), context: vi.fn().mockResolvedValue({ databaseType: "mysql", tables: [{ name: "users", comment: "hidden", columns: [{ name: "id", default_value: "secret" }] }], result: "private" }) }));
vi.mock("../ai", () => ({ buildAiContext: stubs.context }));
vi.mock("@/lib/backend/api", () => ({ aiStream: stubs.stream, aiCancelStream: stubs.cancel }));
vi.mock("@/lib/common/utils", () => ({ uuid: () => "inline-test" }));
function run(signal: AbortSignal, provider = "openai") {
  return requestInlineSql({ connectionId: "c", database: "db", sql: "otherSQL" }, { password: "private" } as ConnectionConfig, { provider } as AiConfig, "SELECT ", " FROM users", signal);
}
it("passes only names and cursor context to a bounded text completion", async () => {
  stubs.stream.mockImplementationOnce(async (_id, _request, push) => {
    push({ delta: "i" });
    push({ delta: "d" });
  });
  expect(await run(new AbortController().signal)).toBe("id");
  const request = stubs.stream.mock.calls[0][1];
  expect(JSON.parse(request.messages[0].content)).toEqual({ dialect: "mysql", tables: [{ name: "users", columns: ["id"] }], prefix: "SELECT ", suffix: " FROM users" });
  expect(request.maxTokens).toBe(128);
  expect(stubs.context.mock.calls[0][2].excludeQueryResult).toBe(true);
});
it("aborts active streams and avoids sending cancelled or CLI requests", async () => {
  const controller = new AbortController();
  stubs.stream.mockClear().mockImplementationOnce(async (_id, _request, push) => {
    push({ delta: "stale" });
    controller.abort();
  });
  expect(await run(controller.signal)).toBe("");
  expect(stubs.cancel).toHaveBeenCalledWith("inline-sql:inline-test");
  expect(stubs.stream.mock.calls[0][3]).toBe(controller.signal);
  expect(await run(controller.signal)).toBe("");
  expect(await run(new AbortController().signal, "codex-cli")).toBe("");
  expect(stubs.stream).toHaveBeenCalledOnce();
});

it("never dispatches after cancellation while waiting for metadata", async () => {
  const controller = new AbortController();
  stubs.stream.mockClear();
  stubs.context.mockImplementationOnce(async () => {
    controller.abort();
  });
  expect(await run(controller.signal)).toBe("");
  expect(stubs.stream).not.toHaveBeenCalled();
});

it("ignores aborted transport errors without suppressing provider failures", async () => {
  const controller = new AbortController();
  stubs.stream.mockImplementationOnce(async () => {
    controller.abort();
    throw new Error("closed");
  });
  expect(await run(controller.signal)).toBe("");
  stubs.stream.mockRejectedValueOnce(new Error("provider"));
  await expect(run(new AbortController().signal)).rejects.toThrow("provider");
});
