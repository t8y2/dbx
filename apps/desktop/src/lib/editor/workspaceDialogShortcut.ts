import { hasOpenModalSurface } from "@/lib/ui/modalSurface";
import { matchesShortcut } from "./keyboardShortcuts";
import { isShortcutEditingKeydown } from "./shortcutRecorder";
import type { ShortcutSettings } from "./shortcutRegistry";

const dialogActions = ["newConnection", "openDataTransfer", "openDataCompare"] as const;

export function workspaceDialogShortcut(event: KeyboardEvent, shortcuts: ShortcutSettings, hasConnections: boolean) {
  if (event.defaultPrevented || event.repeat || event.isComposing) return;
  const action = dialogActions.find((id) => matchesShortcut(event, shortcuts[id]));
  if (!action || (!hasConnections && action !== "newConnection")) return;

  const target = event.target instanceof Element ? event.target : document.activeElement;
  if (isShortcutEditingKeydown(event) || target?.closest('input, textarea, select, [role="combobox"], [role="dialog"], [role="alertdialog"]') || hasOpenModalSurface()) return;
  // 仅放行查询编辑器的正文，嵌入其中的输入控件仍保留自己的按键。
  const editable = target?.closest('[contenteditable="true"], [contenteditable=""], [role="textbox"]');
  if (editable && !editable.matches("[data-query-editor-root] .cm-content")) return;
  return action;
}
