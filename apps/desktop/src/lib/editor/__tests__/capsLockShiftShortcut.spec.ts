// @vitest-environment happy-dom

// pi-lens-ignore: typescript:2307
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * #16559: 开启 Caps Lock 后 SQL 格式化快捷键失效。
 *
 * Caps Lock 反转 Shift 对字母作用：Shift+F 的 `event.key` 从 "F" 变成 "f"，而
 * CodeMirror 的 keymap 对字符键先按「去掉 Shift」的名字探测（"Ctrl-f"），命中不带
 * Shift 的 Mod+F 查找绑定并吞掉按键，"Shift-Ctrl-f" 的格式化再没机会。
 *
 * 这里照 QueryEditor 的接线挂同一套扩展：高优先级 DOM 处理器（键位语义分派）+
 * 高优先级 keymap（CodeMirror 原生解析），用真实 EditorView 派发真实 keydown，
 * 断言哪个命令被调用，以及未被占用的组合没有被吞掉。
 */

const winNavigator = {
  maxTouchPoints: 0,
  platform: "Win32",
  userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140.0.0.0 Safari/537.36",
  vendor: "",
};

interface KeyInit {
  key: string;
  code: string;
  keyCode: number;
  altKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
}

function keyEvent(init: KeyInit): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  // KeyboardEvent 的 init 字典不含 keyCode，但 CodeMirror 的字母回退分支读
  // `base[keyCode]`（真实 webview 一定提供），缺了它就无法复现 #16559。
  Object.defineProperty(event, "keyCode", { get: () => init.keyCode });
  return event;
}

async function createQueryEditorShortcutHarness() {
  vi.stubGlobal("navigator", winNavigator);
  vi.resetModules();

  const [{ EditorState, Prec }, { EditorView, keymap }, { normalizeShortcutSettings, shortcutToCodeMirrorKey }, { createCapsLockShiftShortcutHandler, needsCapsLockShiftGuard }] = await Promise.all([
    import("@codemirror/state"),
    import("@codemirror/view"),
    import("../../editor/shortcutRegistry"),
    import("../../editor/capsLockShiftShortcut"),
  ]);

  const shortcuts = normalizeShortcutSettings(undefined, "Win32");
  const commands = { find: vi.fn(() => true), formatSql: vi.fn(() => true), undo: vi.fn(() => true), redo: vi.fn(() => true) };

  // 与 QueryEditor.vue 的 runKeymapExtension 同形：Shift+字母绑定既进 keymap，
  // 也收进 Caps Lock 处理器的分派表。
  const capsLockShiftBindings: { shortcut: string; run: () => boolean }[] = [];
  const binding = (shortcut: string, run: () => boolean) => {
    if (!shortcut) return [];
    if (needsCapsLockShiftGuard(shortcut)) capsLockShiftBindings.push({ shortcut, run });
    return [{ key: shortcutToCodeMirrorKey(shortcut), preventDefault: true, run }];
  };

  const view = new EditorView({
    parent: document.createElement("div"),
    state: EditorState.create({
      extensions: [
        Prec.high(EditorView.domEventHandlers({ keydown: createCapsLockShiftShortcutHandler(capsLockShiftBindings) })),
        Prec.high(keymap.of([...binding(shortcuts.find, commands.find), ...binding(shortcuts.formatSql, commands.formatSql), ...binding(shortcuts.undo, commands.undo), ...binding(shortcuts.redo, commands.redo)])),
      ],
    }),
  });
  return { view, shortcuts, commands };
}

afterEach(() => {
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

describe("Caps Lock 下的 Shift+字母快捷键 (#16559)", () => {
  it("Caps Lock 开启时 Shift+Ctrl+F 仍执行格式化，而不是被查找抢走", async () => {
    const { view, commands } = await createQueryEditorShortcutHarness();

    const event = keyEvent({ key: "f", code: "KeyF", keyCode: 70, ctrlKey: true, shiftKey: true });
    view.contentDOM.dispatchEvent(event);

    expect(commands.formatSql).toHaveBeenCalledOnce();
    expect(commands.find).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(true);
    view.destroy();
  });

  it("Caps Lock 关闭时 Shift+Ctrl+F 的既有行为不变", async () => {
    const { view, commands } = await createQueryEditorShortcutHarness();

    const event = keyEvent({ key: "F", code: "KeyF", keyCode: 70, ctrlKey: true, shiftKey: true });
    view.contentDOM.dispatchEvent(event);

    expect(commands.formatSql).toHaveBeenCalledOnce();
    expect(commands.find).not.toHaveBeenCalled();
    view.destroy();
  });

  it("不带 Shift 的 Ctrl+F 在 Caps Lock 下仍然是查找", async () => {
    const { view, commands } = await createQueryEditorShortcutHarness();

    const event = keyEvent({ key: "f", code: "KeyF", keyCode: 70, ctrlKey: true });
    view.contentDOM.dispatchEvent(event);

    expect(commands.find).toHaveBeenCalledOnce();
    expect(commands.formatSql).not.toHaveBeenCalled();
    view.destroy();
  });

  it("同类的 Shift+Ctrl+Z 在 Caps Lock 下执行重做而不是撤销", async () => {
    const { view, commands } = await createQueryEditorShortcutHarness();

    view.contentDOM.dispatchEvent(keyEvent({ key: "z", code: "KeyZ", keyCode: 90, ctrlKey: true, shiftKey: true }));

    expect(commands.redo).toHaveBeenCalledOnce();
    expect(commands.undo).not.toHaveBeenCalled();
    view.destroy();
  });

  it("未配置的 Shift+Ctrl 字母组合不被吞掉", async () => {
    const { view, commands } = await createQueryEditorShortcutHarness();

    const event = keyEvent({ key: "q", code: "KeyQ", keyCode: 81, ctrlKey: true, shiftKey: true });
    view.contentDOM.dispatchEvent(event);

    expect(commands.formatSql).not.toHaveBeenCalled();
    expect(commands.find).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
    view.destroy();
  });
});

describe("needsCapsLockShiftGuard", () => {
  it("只认 Shift + 单个字母的快捷键", async () => {
    const { needsCapsLockShiftGuard } = await import("../../editor/capsLockShiftShortcut");

    expect(needsCapsLockShiftGuard("Shift+Mod+F")).toBe(true);
    expect(needsCapsLockShiftGuard("Mod+Shift+X")).toBe(true);
    expect(needsCapsLockShiftGuard("Alt+Shift+i")).toBe(true);
    expect(needsCapsLockShiftGuard("Mod+F")).toBe(false);
    expect(needsCapsLockShiftGuard("Shift+Mod+1")).toBe(false);
    expect(needsCapsLockShiftGuard("Shift+Mod+Enter")).toBe(false);
    expect(needsCapsLockShiftGuard("")).toBe(false);
  });
});
