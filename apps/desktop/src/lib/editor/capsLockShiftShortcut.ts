import { matchesShortcut } from "@/lib/editor/keyboardShortcuts";
import { parseShortcutParts } from "@/lib/editor/shortcutDisplay";
// pi-lens-ignore: typescript:2307
import type { EditorView } from "@codemirror/view";

const LETTER_KEY_RE = /^[A-Za-z]$/;

/**
 * Shift + 单个字母的快捷键在开启 Caps Lock 时会失效（#16559）。
 *
 * Caps Lock 反转 Shift 对字母大小写的作用：Shift+F 的 `event.key` 从 "F" 变成 "f"。
 * CodeMirror 的 keymap 对字符键先按**去掉 Shift** 的名字探测
 * （`modifiers(name, event, !isChar)` → "Ctrl-f"），小写 f 正好命中不带 Shift 的同名
 * 绑定（Mod+F 查找），于是这次按键被查找吞掉，"Shift-Ctrl-f" 的格式化绑定再没机会。
 *
 * 这类组合改由 {@link createCapsLockShiftShortcutHandler} 在 keymap 之前按键位语义
 * 分派：`matchesShortcut` 归一化大小写并显式校验 shiftKey，不依赖 `event.key` 的大小写。
 */
export function needsCapsLockShiftGuard(shortcut: string): boolean {
  const trimmed = shortcut.trim();
  // 多段组合一次只处理一段按键，留给 keymap：否则 "Shift+K Ctrl+S" 会被切成
  // ["Shift", "K Ctrl", "S"]，单按 Shift+S 就命中。
  if (!trimmed || /\s/.test(trimmed)) return false;
  const parts = parseShortcutParts(trimmed);
  if (parts.length < 2) return false;
  if (!LETTER_KEY_RE.test(parts[parts.length - 1] ?? "")) return false;
  return parts.slice(0, -1).includes("Shift");
}

export interface CapsLockShiftShortcutBinding {
  shortcut: string;
  run: (view: EditorView) => boolean;
  /** 与 keymap 绑定的 `preventDefault` 一致：命令拒绝执行时是否吞掉按键。 */
  preventDefault: boolean;
}

/** 在 CodeMirror keymap 解析之前运行 Shift+字母绑定，避免 Caps Lock 下被无 Shift 的同名绑定抢先。 */
export function createCapsLockShiftShortcutHandler(bindings: readonly CapsLockShiftShortcutBinding[], platform = globalThis.navigator?.platform || ""): (event: KeyboardEvent, view: EditorView) => boolean {
  return (event, view) => {
    if (!event.shiftKey || event.defaultPrevented || event.isComposing) return false;
    for (const binding of bindings) {
      if (!matchesShortcut(event, binding.shortcut, platform)) continue;
      if (binding.run(view)) {
        event.preventDefault();
        return true;
      }
      // Caps Lock 开启时字母键的 `event.key` 是小写。命令拒绝执行时若放行，事件会回落到
      // keymap 的「去掉 Shift」名字探测，被无 Shift 的同名绑定抢走（Shift+Mod+Z → Mod+Z 撤销）。
      // 这里吞掉按键，对齐 Caps Lock 关闭时 keymap `preventDefault: true` 的语义。
      if (binding.preventDefault && /^[a-z]$/.test(event.key)) {
        event.preventDefault();
        return true;
      }
      return false;
    }
    return false;
  };
}
