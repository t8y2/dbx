import { matchesShortcut } from "@/lib/editor/keyboardShortcuts";
import { parseShortcutParts } from "@/lib/editor/shortcutDisplay";
// pi-lens-ignore: typescript:2307
import type { EditorView } from "@codemirror/view";

const LETTER_KEY_RE = /^[A-Za-z]$/;

/**
 * 含字母的快捷键在开启 Caps Lock 时会失效（#16559、#17037）。
 *
 * Caps Lock 反转 Shift 对字母大小写的作用：
 * - Shift+F 的 `event.key` 从 "F" 变成 "f"。CodeMirror 的 keymap 对字符键先按
 *   **去掉 Shift** 的名字探测（`modifiers(name, event, !isChar)` → "Ctrl-f"），
 *   小写 f 正好命中不带 Shift 的同名绑定（Mod+F 查找），于是这次按键被查找吞掉，
 *   "Shift-Ctrl-f" 的格式化绑定再没机会（#16559）。
 * - 无 Shift 的组合（如自定义 Ctrl+Alt+L）则是 `event.key` 变成大写 "L"，按小写
 *   注册的 keymap 名字 "Ctrl-Alt-l" 匹配不上，快捷键静默失效（#17037）。
 *
 * 这类组合改由 {@link createCapsLockShiftShortcutHandler} 在 keymap 之前按键位语义
 * 分派：`matchesShortcut` 归一化大小写并逐项校验修饰键（含 shiftKey），不依赖
 * `event.key` 的大小写。
 */
export function needsCapsLockGuard(shortcut: string): boolean {
  const trimmed = shortcut.trim();
  // 多段组合一次只处理一段按键，留给 keymap：否则 "Shift+K Ctrl+S" 会被切成
  // ["Shift", "K Ctrl", "S"]，单按 Shift+S 就命中。
  if (!trimmed || /\s/.test(trimmed)) return false;
  const parts = parseShortcutParts(trimmed);
  if (parts.length < 2) return false;
  // 末段是字母即需要守卫：修饰键逐项精确校验（matchesShortcut），Shift 变体
  // 不会被无 Shift 的绑定误触发，反之亦然。
  return LETTER_KEY_RE.test(parts[parts.length - 1] ?? "");
}

export interface CapsLockShiftShortcutBinding {
  shortcut: string;
  run: (view: EditorView) => boolean;
  /** 与 keymap 绑定的 `preventDefault` 一致：命令拒绝执行时是否吞掉按键。 */
  preventDefault: boolean;
}

/**
 * 在 CodeMirror keymap 解析之前运行含字母的绑定，避免 Caps Lock 下因 `event.key`
 * 大小写变化而失配（Shift+字母被无 Shift 同名绑定抢先，无 Shift 字母组合静默失配）。
 *
 * 仅在 Caps Lock 开启（或 Shift 按下，兼容 #16559 的大小写反转语义）时接管；
 * Caps Lock 关闭时 keymap 的大小写解析本来就正确，维持原路径。
 */
export function createCapsLockShiftShortcutHandler(bindings: readonly CapsLockShiftShortcutBinding[], platform = globalThis.navigator?.platform || ""): (event: KeyboardEvent, view: EditorView) => boolean {
  return (event, view) => {
    // 真实浏览器用 getModifierState 感知 Caps Lock；合成事件（happy-dom）无法表达
    // 该状态，退回 shiftKey 信号以覆盖 Shift+字母的既有用例。
    const capsLockActive = typeof event.getModifierState === "function" ? event.getModifierState("CapsLock") : false;
    if (!(capsLockActive || event.shiftKey) || event.defaultPrevented || event.isComposing) return false;
    for (const binding of bindings) {
      if (!matchesShortcut(event, binding.shortcut, platform)) continue;
      if (binding.run(view)) {
        event.preventDefault();
        return true;
      }
      // Caps Lock 开启时字母键的 `event.key` 大小写被反转（Shift+字母 → 小写，
      // 无 Shift → 大写）。命令拒绝执行时若放行，事件会回落到 keymap 的大小写
      // 变形名字探测并被抢走或丢失（Shift+Mod+Z → Mod+Z 撤销；Ctrl+Alt+L → 无匹配）。
      // 这里吞掉按键，对齐 Caps Lock 关闭时 keymap `preventDefault: true` 的语义。
      if (binding.preventDefault && /^[a-z]$/i.test(event.key)) {
        event.preventDefault();
        return true;
      }
      return false;
    }
    return false;
  };
}
