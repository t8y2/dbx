/**
 * Decides whether the desktop shell lets the WebView show its native context menu.
 *
 * Only genuinely editable surfaces and explicit opt-in subtrees keep the native
 * menu (copy/paste, spellcheck). Everything else stays suppressed by
 * `handleContextMenu` in App.vue.
 *
 * Do not reintroduce a reka "collection item" exemption here: reka stamps
 * `data-reka-collection-item` on every roving-focus item, so it matched every
 * `TabsTrigger` and right-clicking a plugin-center tab surfaced the native
 * menu, whose Reload entry wiped the whole client state (#15930). Custom
 * right-click menus built with CustomContextMenu call `preventDefault()`
 * themselves and do not need this exemption.
 */
export function allowsNativeContextMenu(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return true;
  if (target instanceof HTMLElement && (target.isContentEditable || target.closest("[contenteditable]"))) return true;
  // Explicit opt-in marker for hosts that want the native menu inside their subtree.
  if (target.closest("[data-context-menu]")) return true;
  return false;
}
