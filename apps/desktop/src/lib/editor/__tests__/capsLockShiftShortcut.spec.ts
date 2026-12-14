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
  metaKey?: boolean;
  shiftKey?: boolean;
  /** 合成事件无法从 init 字典携带 Caps Lock 状态，按 #17037 的场景显式注入。 */
  capsLock?: boolean;
}

function keyEvent(init: KeyInit): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  // KeyboardEvent 的 init 字典不含 keyCode，但 CodeMirror 的字母回退分支读
  // `base[keyCode]`（真实 webview 一定提供），缺了它就无法复现 #16559。
  Object.defineProperty(event, "keyCode", { get: () => init.keyCode });
  // 同理，Caps Lock 状态只能显式注入（真实 KeyboardEvent.getModifierState 才能读到）。
  Object.defineProperty(event, "getModifierState", { value: (m: string) => m === "CapsLock" && init.capsLock === true });
  return event;
}

interface HarnessOptions {
  platform?: string;
  redo?: () => boolean;
  shortcuts?: Partial<Record<string, string>>;
}

async function createQueryEditorShortcutHarness(options: HarnessOptions = {}) {
  const platform = options.platform ?? "Win32";
  vi.stubGlobal("navigator", { ...winNavigator, platform });
  vi.resetModules();

  const [{ EditorState, Prec }, { EditorView, keymap }, { normalizeShortcutSettings, shortcutToCodeMirrorKey }, { createCapsLockShiftShortcutHandler, needsCapsLockGuard }] = await Promise.all([
    import("@codemirror/state"),
    import("@codemirror/view"),
    import("../../editor/shortcutRegistry"),
    import("../../editor/capsLockShiftShortcut"),
  ]);

  const shortcuts = normalizeShortcutSettings(options.shortcuts as never, platform);
  const commands = {
    find: vi.fn(() => true),
    formatSql: vi.fn(() => true),
    undo: vi.fn(() => true),
    redo: vi.fn(options.redo ?? (() => true)),
  };

  // 与 QueryEditor.vue 的 runKeymapExtension 同形：含字母绑定既进 keymap，
  // 也收进 Caps Lock 处理器的分派表。
  const capsLockShiftBindings: { shortcut: string; run: () => boolean; preventDefault: boolean }[] = [];
  const binding = (shortcut: string, run: () => boolean, preventDefault = true) => {
    if (!shortcut) return [];
    if (needsCapsLockGuard(shortcut)) capsLockShiftBindings.push({ shortcut, run, preventDefault });
    return [{ key: shortcutToCodeMirrorKey(shortcut), preventDefault, run }];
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

  it("命令拒绝执行时不回落到无 Shift 的同名绑定（重做到头再按一次不会变成撤销）", async () => {
    const { view, commands } = await createQueryEditorShortcutHarness({ redo: () => false });

    const event = keyEvent({ key: "z", code: "KeyZ", keyCode: 90, ctrlKey: true, shiftKey: true });
    view.contentDOM.dispatchEvent(event);

    expect(commands.redo).toHaveBeenCalledOnce();
    expect(commands.undo).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(true);
    view.destroy();
  });

  it("Caps Lock 关闭时命令拒绝执行仍交给 keymap 兜底，行为不变", async () => {
    const { view, commands } = await createQueryEditorShortcutHarness({ redo: () => false });

    view.contentDOM.dispatchEvent(keyEvent({ key: "Z", code: "KeyZ", keyCode: 90, ctrlKey: true, shiftKey: true }));

    expect(commands.redo).toHaveBeenCalled();
    expect(commands.undo).not.toHaveBeenCalled();
    view.destroy();
  });

  it("只按 Shift+字母（无 Ctrl / Alt）是普通输入：不触发命令也不被吞掉", async () => {
    const { view, commands } = await createQueryEditorShortcutHarness();

    for (const key of ["F", "f"]) {
      const event = keyEvent({ key, code: "KeyF", keyCode: 70, shiftKey: true });
      view.contentDOM.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
    }
    expect(commands.formatSql).not.toHaveBeenCalled();
    expect(commands.find).not.toHaveBeenCalled();
    view.destroy();
  });

  it("Caps Lock 开启时 Ctrl+F 的 key 是大写，仍然是查找", async () => {
    const { view, commands } = await createQueryEditorShortcutHarness();

    view.contentDOM.dispatchEvent(keyEvent({ key: "F", code: "KeyF", keyCode: 70, ctrlKey: true }));

    expect(commands.find).toHaveBeenCalledOnce();
    expect(commands.formatSql).not.toHaveBeenCalled();
    view.destroy();
  });

  it("macOS 上 Shift+Cmd+F 走同一条分派", async () => {
    const { view, commands } = await createQueryEditorShortcutHarness({ platform: "MacIntel" });

    view.contentDOM.dispatchEvent(keyEvent({ key: "f", code: "KeyF", keyCode: 70, metaKey: true, shiftKey: true }));

    expect(commands.formatSql).toHaveBeenCalledOnce();
    expect(commands.find).not.toHaveBeenCalled();
    view.destroy();
  });

  it("带 Alt 的 Shift+字母绑定同样先于 keymap 的同名无 Shift 绑定", async () => {
    vi.stubGlobal("navigator", winNavigator);
    vi.resetModules();
    const [{ EditorState, Prec }, { EditorView, keymap }, { createCapsLockShiftShortcutHandler }] = await Promise.all([import("@codemirror/state"), import("@codemirror/view"), import("../../editor/capsLockShiftShortcut")]);
    const uppercase = vi.fn(() => true);
    const redoSelection = vi.fn(() => true);
    const view = new EditorView({
      parent: document.createElement("div"),
      state: EditorState.create({
        extensions: [Prec.high(EditorView.domEventHandlers({ keydown: createCapsLockShiftShortcutHandler([{ shortcut: "Alt+Shift+U", run: uppercase, preventDefault: true }]) })), Prec.high(keymap.of([{ key: "Alt-u", run: redoSelection }]))],
      }),
    });

    view.contentDOM.dispatchEvent(keyEvent({ key: "u", code: "KeyU", keyCode: 85, altKey: true, shiftKey: true }));

    expect(uppercase).toHaveBeenCalledOnce();
    expect(redoSelection).not.toHaveBeenCalled();
    view.destroy();
  });
});

describe("needsCapsLockGuard", () => {
  it("认所有带修饰键的单段字母快捷键（含无 Shift，#17037）", async () => {
    const { needsCapsLockGuard } = await import("../../editor/capsLockShiftShortcut");

    expect(needsCapsLockGuard("Shift+Mod+F")).toBe(true);
    expect(needsCapsLockGuard("Mod+Shift+X")).toBe(true);
    expect(needsCapsLockGuard("Alt+Shift+i")).toBe(true);
    // #17037：自定义 Ctrl+Alt+L（无 Shift）在 Caps Lock 下同样失配。
    expect(needsCapsLockGuard("Ctrl+Alt+L")).toBe(true);
    expect(needsCapsLockGuard("Mod+F")).toBe(true);
    expect(needsCapsLockGuard("Shift+Mod+1")).toBe(false);
    expect(needsCapsLockGuard("Shift+Mod+Enter")).toBe(false);
    expect(needsCapsLockGuard("")).toBe(false);
    // 多段组合一次只处理一段按键，否则单按最后一段就会命中。
    expect(needsCapsLockGuard("Shift+K Ctrl+S")).toBe(false);
  });
});

describe("Caps Lock 下的自定义无 Shift 字母快捷键 (#17037)", () => {
  it("Caps Lock 开启时 Ctrl+Alt+L（key 为大写 L）仍执行格式化", async () => {
    const { view, commands } = await createQueryEditorShortcutHarness({ shortcuts: { formatSql: "Ctrl+Alt+L" } });

    const event = keyEvent({ key: "L", code: "KeyL", keyCode: 76, ctrlKey: true, altKey: true, capsLock: true });
    view.contentDOM.dispatchEvent(event);

    expect(commands.formatSql).toHaveBeenCalledOnce();
    expect(commands.find).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(true);
    view.destroy();
  });

  it("Caps Lock 关闭时 Ctrl+Alt+L（key 小写）走 keymap 正常执行", async () => {
    const { view, commands } = await createQueryEditorShortcutHarness({ shortcuts: { formatSql: "Ctrl+Alt+L" } });

    view.contentDOM.dispatchEvent(keyEvent({ key: "l", code: "KeyL", keyCode: 76, ctrlKey: true, altKey: true }));

    expect(commands.formatSql).toHaveBeenCalledOnce();
    view.destroy();
  });

  it("按下 Shift 的 Shift+Ctrl+Alt+L 不会误触无 Shift 的 Ctrl+Alt+L 绑定", async () => {
    const { view, commands } = await createQueryEditorShortcutHarness({ shortcuts: { formatSql: "Ctrl+Alt+L" } });

    view.contentDOM.dispatchEvent(keyEvent({ key: "L", code: "KeyL", keyCode: 76, ctrlKey: true, altKey: true, shiftKey: true, capsLock: true }));

    expect(commands.formatSql).not.toHaveBeenCalled();
    expect(commands.find).not.toHaveBeenCalled();
    view.destroy();
  });

  it("Caps Lock 开启且命令拒绝执行时吞掉按键，避免大小写变形名字回落", async () => {
    const { view, commands } = await createQueryEditorShortcutHarness({ shortcuts: { redo: "Ctrl+Y" }, redo: () => false });

    const event = keyEvent({ key: "Y", code: "KeyY", keyCode: 89, ctrlKey: true, capsLock: true });
    view.contentDOM.dispatchEvent(event);

    expect(commands.redo).toHaveBeenCalledOnce();
    expect(commands.undo).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(true);
    view.destroy();
  });
});
