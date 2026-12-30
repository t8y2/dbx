import { it, expect } from "vitest";
import { normalizedAgentRelease } from "./agentRelease";
it("accepts an official agent release number or full tag", () => {
  expect(normalizedAgentRelease(" agents-v0.2.181 ")).toBe("0.2.181");
  expect(normalizedAgentRelease("0.2.3")).toBe("0.2.3");
});
it.each(["", "0.1", "agents-latest", "1..3", "1.2.3/extra", "https://example.org", "1.2.3?x"])("rejects %s", (value) => expect(normalizedAgentRelease(value)).toBeUndefined());
