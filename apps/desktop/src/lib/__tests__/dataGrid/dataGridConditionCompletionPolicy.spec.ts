import { describe, expect, it } from "vitest";
import { resolveDataGridConditionCompletionPolicy } from "@/lib/dataGrid/dataGridConditionCompletion";

describe("resolveDataGridConditionCompletionPolicy", () => {
  it("disables both automatic and manual suggestions when sqlCompletionEnabled is false", () => {
    expect(
      resolveDataGridConditionCompletionPolicy(
        {
          sqlCompletionEnabled: false,
          completionTriggerMode: "positional",
          completionAutoActivationDelayMs: 120,
        },
        0,
      ),
    ).toEqual({
      autoSuggestEnabled: false,
      manualTriggerAllowed: false,
      debounceMs: 0,
    });
  });

  it("disables automatic suggestions while allowing manual trigger when completionTriggerMode is manual", () => {
    expect(
      resolveDataGridConditionCompletionPolicy(
        {
          sqlCompletionEnabled: true,
          completionTriggerMode: "manual",
          completionAutoActivationDelayMs: 150,
        },
        0,
      ),
    ).toEqual({
      autoSuggestEnabled: false,
      manualTriggerAllowed: true,
      debounceMs: 150,
    });
  });

  it("applies the greater of configured completionAutoActivationDelayMs and explicit debounce", () => {
    expect(
      resolveDataGridConditionCompletionPolicy(
        {
          sqlCompletionEnabled: true,
          completionTriggerMode: "positional",
          completionAutoActivationDelayMs: 180,
        },
        50,
      ),
    ).toEqual({
      autoSuggestEnabled: true,
      manualTriggerAllowed: true,
      debounceMs: 180,
    });

    expect(
      resolveDataGridConditionCompletionPolicy(
        {
          sqlCompletionEnabled: true,
          completionTriggerMode: "require-prefix",
          completionAutoActivationDelayMs: 50,
        },
        200,
      ),
    ).toEqual({
      autoSuggestEnabled: true,
      manualTriggerAllowed: true,
      debounceMs: 200,
    });
  });

  it("falls back safely when settings are unavailable", () => {
    expect(resolveDataGridConditionCompletionPolicy(undefined, 0)).toEqual({
      autoSuggestEnabled: true,
      manualTriggerAllowed: true,
      debounceMs: 0,
    });
  });
});
