export const IME_COMPOSITION_END_GRACE_MS = 100;

/**
 * Keeps an input method's commit keys out of an inline-edit keydown handler.
 * WebKit (Tauri's WKWebView on macOS) ends a composition right before it
 * dispatches the Enter that committed it, so that keydown can arrive with
 * `isComposing === false` and `keyCode === 13`; Escape has the same ordering
 * when it dismisses the candidate list. The short grace window after
 * `compositionend` swallows that committing key once while a later, real key
 * still acts normally.
 */
export function createImeKeydownGuard(graceMs = IME_COMPOSITION_END_GRACE_MS) {
  let compositionActive = false;
  let compositionEndedAt: number | undefined;

  return {
    start() {
      compositionActive = true;
      compositionEndedAt = undefined;
    },
    end(now = performance.now()) {
      compositionActive = false;
      compositionEndedAt = now;
    },
    /** Clears the post-composition grace window once the committing key is released. */
    clear() {
      compositionEndedAt = undefined;
    },
    reset() {
      compositionActive = false;
      compositionEndedAt = undefined;
    },
    ownsKeydown(event: Pick<KeyboardEvent, "key" | "isComposing" | "keyCode">, now = performance.now()) {
      if (compositionActive || event.isComposing || event.key === "Process" || event.keyCode === 229) return true;
      if (event.key !== "Enter" && event.key !== "Escape") {
        compositionEndedAt = undefined;
        return false;
      }
      const commitsComposition = compositionEndedAt !== undefined && now - compositionEndedAt < graceMs;
      compositionEndedAt = undefined;
      return commitsComposition;
    },
  };
}
