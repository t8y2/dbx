import { eventTargetUsesNativeClipboard } from "@/lib/common/clipboard";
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
  if (eventTargetUsesNativeClipboard({ target }) || isShortcutEditingKeydown(event) || target?.closest('select, [role="combobox"], [role="dialog"], [role="alertdialog"]') || hasOpenModalSurface()) return;
  return action;
}
