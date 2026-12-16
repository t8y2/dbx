import { describe, expect, it } from "vitest";
import { shouldAutoConnectAfterCreate, type AutoConnectAfterCreateContext } from "@/lib/connection/connectionAutoConnect";
import type { AutoConnectAfterCreateMode } from "@/stores/settingsStore";

const deepLink: AutoConnectAfterCreateContext = { isNew: true, fromDeepLink: true };
const manual: AutoConnectAfterCreateContext = { isNew: true, fromDeepLink: false };
const updated: AutoConnectAfterCreateContext = { isNew: false, fromDeepLink: true };
const edited: AutoConnectAfterCreateContext = { isNew: false, fromDeepLink: false };

describe("shouldAutoConnectAfterCreate", () => {
  it("never connects automatically when the setting is off", () => {
    for (const context of [deepLink, manual, updated, edited]) {
      expect(shouldAutoConnectAfterCreate("off", context)).toBe(false);
    }
  });

  it("only connects deep-link creations and updates in deepLink mode", () => {
    expect(shouldAutoConnectAfterCreate("deepLink", deepLink)).toBe(true);
    expect(shouldAutoConnectAfterCreate("deepLink", updated)).toBe(true);
    expect(shouldAutoConnectAfterCreate("deepLink", manual)).toBe(false);
    expect(shouldAutoConnectAfterCreate("deepLink", edited)).toBe(false);
  });

  it("connects new connections and deep-link updates in all mode", () => {
    expect(shouldAutoConnectAfterCreate("all", deepLink)).toBe(true);
    expect(shouldAutoConnectAfterCreate("all", updated)).toBe(true);
    expect(shouldAutoConnectAfterCreate("all", manual)).toBe(true);
    expect(shouldAutoConnectAfterCreate("all", edited)).toBe(false);
  });

  it("keeps the historical save-and-connect behavior when the setting is missing", () => {
    expect(shouldAutoConnectAfterCreate(undefined, deepLink)).toBe(true);
    expect(shouldAutoConnectAfterCreate(undefined, updated)).toBe(true);
    expect(shouldAutoConnectAfterCreate(undefined, manual)).toBe(true);
    expect(shouldAutoConnectAfterCreate(undefined, edited)).toBe(false);
    expect(shouldAutoConnectAfterCreate("sometimes" as AutoConnectAfterCreateMode, manual)).toBe(true);
  });
});
