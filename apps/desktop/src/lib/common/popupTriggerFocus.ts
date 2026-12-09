/**
 * Whether a press on body content must keep the current focus because it lands
 * on a popup trigger (Reka popover / dropdown-menu button).
 *
 * On macOS WebKit a mouse press on a <button> does not focus it: the nearest
 * focusable ancestor (the row, a virtual-scroll container, the tab panel) takes
 * focus instead. When that happens around the click that opened a Reka popover,
 * DismissableLayer reads the `focusin` as an outside focus and dismisses the
 * layer the same gesture had just opened — the picker flashes and the trigger
 * looks dead (#15585, #15596). Calling `preventDefault()` on the mousedown of
 * an `[aria-haspopup]` target stops that focus move and leaves the popup open.
 *
 * Only primary-button presses count: Ctrl+click is a context-menu gesture on
 * macOS and must keep its default.
 */
export function popupTriggerKeepsFocusOnMousedown(event: MouseEvent): boolean {
  if (event.button !== 0 || event.ctrlKey) return false;
  const target = event.target;
  if (!(target instanceof Element)) return false;
  return !!target.closest("[aria-haspopup]");
}
