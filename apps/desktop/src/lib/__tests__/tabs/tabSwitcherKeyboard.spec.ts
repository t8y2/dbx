// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest";
import { createTabSwitcherKeyboardController } from "@/lib/tabs/tabSwitcherKeyboard";

function keyboardEvent(type: "keydown" | "keyup", key: string, init: KeyboardEventInit = {}): KeyboardEvent {
  return new KeyboardEvent(type, { key, bubbles: true, cancelable: true, ...init });
}

function prototypeGetterKeyboardEvent(type: "keydown" | "keyup", init: { key: string; code?: string; ctrlKey?: boolean; shiftKey?: boolean; metaKey?: boolean; altKey?: boolean }): KeyboardEvent {
  let defaultPrevented = false;
  let propagationStopped = false;
  const proto = {
    get type() {
      return type;
    },
    get key() {
      return init.key;
    },
    get code() {
      return init.code ?? "";
    },
    get ctrlKey() {
      return !!init.ctrlKey;
    },
    get shiftKey() {
      return !!init.shiftKey;
    },
    get metaKey() {
      return !!init.metaKey;
    },
    get altKey() {
      return !!init.altKey;
    },
    get isComposing() {
      return false;
    },
    get defaultPrevented() {
      return defaultPrevented;
    },
    preventDefault() {
      defaultPrevented = true;
    },
    stopPropagation() {
      propagationStopped = true;
    },
    get _propagationStopped() {
      return propagationStopped;
    },
  };
  return Object.assign(Object.create(proto), { isTrusted: true }) as unknown as KeyboardEvent;
}

function createHarness(initialShortcut = "Ctrl+Tab", options: { initiallyOpen?: boolean; canOpen?: boolean; openResult?: boolean; platform?: string } = {}) {
  let open = options.initiallyOpen ?? true;
  let shortcut = initialShortcut;
  let canOpen = options.canOpen ?? true;
  const opens: Array<-1 | 1> = [];
  const moves: Array<-1 | 1> = [];
  let commits = 0;
  let cancellations = 0;
  const controller = createTabSwitcherKeyboardController(
    {
      isOpen: () => open,
      shortcut: () => shortcut,
      canOpen: () => canOpen,
      open:
        options.initiallyOpen === false
          ? (direction) => {
              opens.push(direction);
              if (options.openResult === false) return false;
              open = true;
              return true;
            }
          : undefined,
      move: (direction) => moves.push(direction),
      commit: () => {
        commits += 1;
        open = false;
      },
      cancel: () => {
        cancellations += 1;
        open = false;
      },
    },
    options.platform ?? "Win32",
  );

  return {
    controller,
    opens,
    moves,
    isOpen: () => open,
    setOpen: (value: boolean) => {
      open = value;
    },
    setCanOpen: (value: boolean) => {
      canOpen = value;
    },
    setShortcut: (value: string) => {
      shortcut = value;
    },
    commits: () => commits,
    cancellations: () => cancellations,
  };
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("tab switcher capture handling", () => {
  it.each([
    ["ArrowDown", "move", 1],
    ["ArrowUp", "move", -1],
    ["Enter", "commit", 0],
    ["Escape", "cancel", 0],
  ] as const)("handles %s even when the event was already prevented", (key, action, direction) => {
    const harness = createHarness();
    const event = keyboardEvent("keydown", key);
    event.preventDefault();

    expect(harness.controller.handleKeydownCapture(event)).toBe(true);
    expect(event.defaultPrevented).toBe(true);
    if (action === "move") expect(harness.moves).toEqual([direction]);
    if (action === "commit") expect(harness.commits()).toBe(1);
    if (action === "cancel") expect(harness.cancellations()).toBe(1);
  });

  it("captures navigation before a focused editor can prevent the event", () => {
    const harness = createHarness();
    const editor = document.createElement("div");
    const editorKeydown = vi.fn((event: KeyboardEvent) => event.preventDefault());
    editor.addEventListener("keydown", editorKeydown);
    document.body.append(editor);
    const capture = (event: KeyboardEvent) => harness.controller.handleKeydownCapture(event);
    window.addEventListener("keydown", capture, true);

    try {
      const event = keyboardEvent("keydown", "ArrowDown");
      editor.dispatchEvent(event);

      expect(harness.moves).toEqual([1]);
      expect(event.defaultPrevented).toBe(true);
      expect(editorKeydown).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", capture, true);
    }
  });

  it("leaves unrelated keys available while the switcher is open", () => {
    const harness = createHarness();
    const event = keyboardEvent("keydown", "x");

    expect(harness.controller.handleKeydownCapture(event)).toBe(false);
    expect(event.defaultPrevented).toBe(false);
    expect(harness.moves).toEqual([]);
  });

  it("moves backward on Ctrl+Shift+Tab with prototype-getter events and forward on Ctrl+Tab", () => {
    const harness = createHarness();
    const backward = prototypeGetterKeyboardEvent("keydown", { key: "Tab", code: "Tab", ctrlKey: true, shiftKey: true });
    const forward = prototypeGetterKeyboardEvent("keydown", { key: "Tab", code: "Tab", ctrlKey: true });

    expect(harness.controller.handleKeydownCapture(backward)).toBe(true);
    expect(backward.defaultPrevented).toBe(true);
    expect(harness.controller.handleKeydownCapture(forward)).toBe(true);
    expect(forward.defaultPrevented).toBe(true);
    expect(harness.moves).toEqual([-1, 1]);
  });

  it("opens backward on Ctrl+Shift+Tab in capture phase before child Tab handlers and commits only on Control release", () => {
    const harness = createHarness("Ctrl+Tab", { initiallyOpen: false });
    const selectInput = document.createElement("input");
    const childTabSwallow = vi.fn((event: KeyboardEvent) => {
      if (event.key === "Tab") event.preventDefault();
    });
    selectInput.addEventListener("keydown", childTabSwallow);
    document.body.append(selectInput);
    const capture = (event: KeyboardEvent) => harness.controller.handleKeydownCapture(event);
    window.addEventListener("keydown", capture, true);

    try {
      const openBackward = keyboardEvent("keydown", "Tab", { code: "Tab", ctrlKey: true, shiftKey: true });
      selectInput.dispatchEvent(openBackward);

      expect(harness.opens).toEqual([-1]);
      expect(harness.isOpen()).toBe(true);
      expect(openBackward.defaultPrevented).toBe(true);
      expect(childTabSwallow).not.toHaveBeenCalled();

      // Releasing Shift while still holding Control keeps the switcher open so
      // the user can switch direction to Ctrl+Tab before releasing Control.
      expect(harness.controller.handleKeyup(keyboardEvent("keyup", "Shift", { ctrlKey: true }))).toBe(false);
      expect(harness.commits()).toBe(0);

      const moveForward = prototypeGetterKeyboardEvent("keydown", { key: "Tab", code: "Tab", ctrlKey: true });
      expect(harness.controller.handleKeydownCapture(moveForward)).toBe(true);
      expect(harness.moves).toEqual([1]);

      expect(harness.controller.handleKeyup(keyboardEvent("keyup", "Control"))).toBe(true);
      expect(harness.commits()).toBe(1);
    } finally {
      window.removeEventListener("keydown", capture, true);
    }
  });

  it("opens backward on prototype-getter Ctrl+Shift+Tab across macOS and respects canOpen", () => {
    const harness = createHarness("Ctrl+Tab", { initiallyOpen: false, platform: "MacIntel" });
    harness.setCanOpen(false);
    const blocked = prototypeGetterKeyboardEvent("keydown", { key: "Tab", code: "Tab", ctrlKey: true, shiftKey: true });
    expect(harness.controller.handleKeydownCapture(blocked)).toBe(false);
    expect(blocked.defaultPrevented).toBe(false);
    expect(harness.opens).toEqual([]);

    harness.setCanOpen(true);
    const allowed = prototypeGetterKeyboardEvent("keydown", { key: "Tab", code: "Tab", ctrlKey: true, shiftKey: true });
    expect(harness.controller.handleKeydownCapture(allowed)).toBe(true);
    expect(allowed.defaultPrevented).toBe(true);
    expect(harness.opens).toEqual([-1]);
  });
});

describe("tab switcher release conditions", () => {
  it.each([
    {
      shortcut: "Ctrl+Tab",
      opening: keyboardEvent("keydown", "Tab", { ctrlKey: true }),
      nonRelease: keyboardEvent("keyup", "Tab", { ctrlKey: true }),
      release: keyboardEvent("keyup", "Control"),
    },
    {
      shortcut: "Shift+Tab",
      opening: keyboardEvent("keydown", "Tab", { shiftKey: true }),
      nonRelease: keyboardEvent("keyup", "Tab", { shiftKey: true }),
      release: keyboardEvent("keyup", "Shift"),
    },
    {
      shortcut: "F6",
      opening: keyboardEvent("keydown", "F6"),
      nonRelease: keyboardEvent("keyup", "F5"),
      release: keyboardEvent("keyup", "F6"),
    },
  ])("commits $shortcut when its configured hold key is released", ({ shortcut, opening, nonRelease, release }) => {
    const harness = createHarness(shortcut);
    harness.controller.rememberOpeningEvent(opening);

    expect(harness.controller.handleKeyup(nonRelease)).toBe(false);
    expect(harness.commits()).toBe(0);
    expect(harness.controller.handleKeyup(release)).toBe(true);
    expect(harness.commits()).toBe(1);
  });
});

describe("tab switcher deactivation cleanup", () => {
  it("cancels on window blur and clears the previous release condition", () => {
    const harness = createHarness();
    harness.controller.rememberOpeningEvent(keyboardEvent("keydown", "Tab", { ctrlKey: true }));

    expect(harness.controller.handleWindowBlur()).toBe(true);
    expect(harness.cancellations()).toBe(1);
    harness.setOpen(true);
    expect(harness.controller.handleKeyup(keyboardEvent("keyup", "Control"))).toBe(false);
    expect(harness.commits()).toBe(0);
  });

  it("cancels when hidden but not when visibility remains visible", () => {
    const harness = createHarness("F6");
    harness.controller.rememberOpeningEvent(keyboardEvent("keydown", "F6"));

    expect(harness.controller.handleVisibilityChange("visible")).toBe(false);
    expect(harness.cancellations()).toBe(0);
    expect(harness.controller.handleVisibilityChange("hidden")).toBe(true);
    expect(harness.cancellations()).toBe(1);
    harness.setOpen(true);
    expect(harness.controller.handleKeyup(keyboardEvent("keyup", "F6"))).toBe(false);
    expect(harness.commits()).toBe(0);
  });
});
