import { it, expect } from "vitest";
import { driverInstallAction, normalizedAgentRelease } from "./agentRelease";
it("accepts an official agent release number or full tag", () => {
  expect(normalizedAgentRelease(" agents-v0.2.181 ")).toBe("0.2.181");
  expect(normalizedAgentRelease("0.2.3")).toBe("0.2.3");
});
it.each(["", "0.1", "agents-latest", "1..3", "1.2.3/extra", "https://example.org", "1.2.3?x"])("rejects %s", (value) => expect(normalizedAgentRelease(value)).toBeUndefined());

it("never silently converts a pinned release to an install of latest", () => {
  const pinned = { dbType: "mongodb", release: "0.2.181" };
  expect(driverInstallAction(pinned, false, false)).toBe("install");
  expect(driverInstallAction(pinned, false, true)).toBe("busy");
  expect(driverInstallAction(pinned, true, false)).toBe("busy");
  expect(driverInstallAction("mongodb", false, true)).toBe("queue");
  expect(driverInstallAction("mongodb", true, true)).toBe("busy");
});
