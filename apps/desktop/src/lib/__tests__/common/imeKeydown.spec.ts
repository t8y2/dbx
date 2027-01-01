import { describe, expect, it } from "vitest";
import { createImeKeydownGuard, IME_COMPOSITION_END_GRACE_MS } from "@/lib/common/imeKeydown";

function enterEvent(overrides: Partial<Pick<KeyboardEvent, "key" | "isComposing" | "keyCode">> = {}) {
  return { key: "Enter", isComposing: false, keyCode: 13, ...overrides };
}

describe("createImeKeydownGuard", () => {
  it("holds Enter while a composition is active", () => {
    const guard = createImeKeydownGuard();
    guard.start();
    expect(guard.ownsKeydown(enterEvent())).toBe(true);
    expect(guard.ownsKeydown(enterEvent({ isComposing: true }))).toBe(true);
    expect(guard.ownsKeydown(enterEvent({ key: "Process", keyCode: 229 }))).toBe(true);
  });

  it("swallows the committing Enter WebKit delivers just after compositionend", () => {
    const guard = createImeKeydownGuard();
    guard.start();
    guard.end(1_000);
    expect(guard.ownsKeydown(enterEvent(), 1_000 + IME_COMPOSITION_END_GRACE_MS - 1)).toBe(true);
    // The grace-period Enter is consumed, so a real Enter immediately after submits.
    expect(guard.ownsKeydown(enterEvent(), 1_000 + IME_COMPOSITION_END_GRACE_MS - 1)).toBe(false);
  });

  it("also holds Escape right after compositionend so dismissing IME candidates cannot cancel the rename", () => {
    const guard = createImeKeydownGuard();
    guard.start();
    guard.end(1_000);
    expect(guard.ownsKeydown({ key: "Escape", isComposing: false, keyCode: 27 }, 1_000 + 10)).toBe(true);
    expect(guard.ownsKeydown({ key: "Escape", isComposing: false, keyCode: 27 }, 1_000 + 20)).toBe(false);
  });

  it("allows normal Enter and Escape outside composition and the grace window", () => {
    const guard = createImeKeydownGuard();
    guard.reset();
    expect(guard.ownsKeydown(enterEvent(), 1_000)).toBe(false);
    expect(guard.ownsKeydown({ key: "Escape", isComposing: false, keyCode: 27 }, 1_000)).toBe(false);
    guard.start();
    guard.end(1_000);
    expect(guard.ownsKeydown(enterEvent(), 1_000 + IME_COMPOSITION_END_GRACE_MS)).toBe(false);
  });

  it("lets a later real Enter through after the committing key is released", () => {
    const guard = createImeKeydownGuard();
    guard.start();
    guard.end(1_000);
    guard.clear();
    expect(guard.ownsKeydown(enterEvent(), 1_000 + 10)).toBe(false);
  });

  it("clears the post-composition grace state on reset", () => {
    const guard = createImeKeydownGuard();
    guard.start();
    guard.end(1_000);
    guard.reset();
    expect(guard.ownsKeydown(enterEvent(), 1_000 + 1)).toBe(false);
  });
});
