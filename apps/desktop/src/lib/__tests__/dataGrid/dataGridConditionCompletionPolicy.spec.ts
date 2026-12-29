import { describe, expect, it } from "vitest";
import { resolveDataGridConditionCompletionPolicy, shouldTriggerDataGridConditionCompletion } from "@/lib/dataGrid/dataGridConditionCompletion";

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
      triggerMode: "positional",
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
      triggerMode: "manual",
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
      triggerMode: "positional",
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
      triggerMode: "require-prefix",
      debounceMs: 200,
    });
  });

  it("falls back safely when settings are unavailable", () => {
    expect(resolveDataGridConditionCompletionPolicy(undefined, 0)).toEqual({
      autoSuggestEnabled: true,
      manualTriggerAllowed: true,
      triggerMode: "positional",
      debounceMs: 0,
    });
  });
});

describe("shouldTriggerDataGridConditionCompletion", () => {
  const positional = resolveDataGridConditionCompletionPolicy({ sqlCompletionEnabled: true, completionTriggerMode: "positional" });
  const requirePrefix = resolveDataGridConditionCompletionPolicy({ sqlCompletionEnabled: true, completionTriggerMode: "require-prefix" });
  const manual = resolveDataGridConditionCompletionPolicy({ sqlCompletionEnabled: true, completionTriggerMode: "manual" });
  const disabled = resolveDataGridConditionCompletionPolicy({ sqlCompletionEnabled: false, completionTriggerMode: "positional" });

  it.each([
    { label: "positional allows trailing space in WHERE", policy: positional, facts: { origin: "typing" as const, value: "status ", token: "", kind: "where" as const }, expected: true },
    { label: "positional suppresses trailing space without token in ORDER BY", policy: positional, facts: { origin: "typing" as const, value: "status ", token: "", kind: "order" as const }, expected: false },
    { label: "require-prefix suppresses trailing space in WHERE", policy: requirePrefix, facts: { origin: "typing" as const, value: "status ", token: "", kind: "where" as const }, expected: false },
    { label: "require-prefix allows non-empty token in WHERE", policy: requirePrefix, facts: { origin: "typing" as const, value: "st", token: "st", kind: "where" as const }, expected: true },
    { label: "require-prefix allows explicit trigger without prefix", policy: requirePrefix, facts: { origin: "explicit" as const, value: "status ", token: "", kind: "where" as const }, expected: true },
    { label: "manual blocks typing even with token", policy: manual, facts: { origin: "typing" as const, value: "st", token: "st", kind: "where" as const }, expected: false },
    { label: "manual allows explicit trigger even on empty input", policy: manual, facts: { origin: "explicit" as const, value: "", token: "", kind: "where" as const }, expected: true },
    { label: "disabled blocks both typing and explicit trigger", policy: disabled, facts: { origin: "explicit" as const, value: "st", token: "st", kind: "where" as const }, expected: false },
    { label: "insideString blocks even explicit trigger", policy: positional, facts: { origin: "explicit" as const, value: "status = 'a", token: "", kind: "where" as const, insideString: true }, expected: false },
  ])("$label", ({ policy, facts, expected }) => {
    expect(shouldTriggerDataGridConditionCompletion(policy, facts)).toBe(expected);
  });
});
