import { isToggleActiveConnectionFilterShortcut } from "@/lib/editor/keyboardShortcuts";
import type { ShortcutSettings } from "@/lib/editor/shortcutRegistry";

export function nextActiveConnectionFilter(current: boolean, connectedCount: number) {
  return !current && connectedCount > 0;
}

export function dispatchActiveConnectionFilterShortcut(event: KeyboardEvent, shortcuts: ShortcutSettings, connectedCount: number, sidebar: { toggleActiveConnectionFilter: () => void } | null | undefined) {
  if (!sidebar || !connectedCount || event.defaultPrevented || !isToggleActiveConnectionFilterShortcut(event, shortcuts)) return false;
  const target = event.target instanceof Element ? event.target : null;
  if (target?.closest('[role="dialog"], [role="alertdialog"], dialog')) return false;
  // The global binding should also work from search. Never consume typing,
  // including layout-specific AltGr input, for an unmodified character binding.
  if (target?.closest('input, textarea, [contenteditable]:not([contenteditable="false"])')) {
    if (event.getModifierState?.("AltGraph")) return false;
    if (!event.metaKey && !event.ctrlKey && !event.altKey && !/^F(?:[1-9]|1[0-9]|2[0-4])$/i.test(event.key)) return false;
  }
  event.preventDefault();
  event.stopPropagation();
  if (!event.repeat) sidebar.toggleActiveConnectionFilter();
  return true;
}
