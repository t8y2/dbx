import { describe, expect, it } from "vitest";
import { buildMacKeychainAgentPrompt } from "./macKeychainAgentPrompt";

describe("buildMacKeychainAgentPrompt", () => {
  it("includes the diagnostic facts and the read-only service/account", () => {
    const prompt = buildMacKeychainAgentPrompt({ errorCode: "KEYRING_ACCESS_FAILED", errorDetail: "User interaction is not allowed.", keySource: "unavailable" });
    expect(prompt).toContain("DBX error code: KEYRING_ACCESS_FAILED");
    expect(prompt).toContain("Platform detail: User interaction is not allowed.");
    expect(prompt).toContain("-s com.dbx.app.secret-store.v1 -a local-data-encryption-key");
  });
  it("never asks the agent to reveal the key or modify the keychain", () => {
    const commands = buildMacKeychainAgentPrompt({})
      .split("\n")
      .filter((line) => /^\d+\. /.test(line));
    expect(commands.length).toBeGreaterThan(0);
    for (const line of commands) expect(line).not.toMatch(/ -[wg]\b|delete-|add-|import|unlock|set-/);
    expect(buildMacKeychainAgentPrompt({})).toContain("DBX error code: unknown");
  });
});
