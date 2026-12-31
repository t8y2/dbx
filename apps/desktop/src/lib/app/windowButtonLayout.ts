export type WindowButton = "minimize" | "maximize" | "close";

export interface WindowButtonLayout {
  left: WindowButton[];
  right: WindowButton[];
}

const WINDOW_BUTTONS: readonly WindowButton[] = ["minimize", "maximize", "close"];

export const DEFAULT_WINDOW_BUTTON_LAYOUT: WindowButtonLayout = { left: [], right: [...WINDOW_BUTTONS] };

/**
 * Parses GTK's `gtk-decoration-layout` (`left:right`, e.g. `close,minimize,maximize:appmenu`).
 *
 * Side and order follow the desktop. Buttons the desktop hides (stock GNOME only shows `close`)
 * stay available next to the close button, because DBX has no other minimize/maximize controls.
 */
export function parseWindowButtonLayout(layout: string | null | undefined): WindowButtonLayout {
  if (!layout) return DEFAULT_WINDOW_BUTTON_LAYOUT;
  const seen = new Set<WindowButton>();
  const parseSide = (side = ""): WindowButton[] =>
    side
      .split(",")
      .map((name) => name.trim() as WindowButton)
      .filter((name) => WINDOW_BUTTONS.includes(name) && !seen.has(name) && seen.add(name));
  const [leftSide, rightSide] = layout.split(":");
  const left = parseSide(leftSide);
  const right = parseSide(rightSide);
  if (seen.size === 0) return DEFAULT_WINDOW_BUTTON_LAYOUT;

  const missing = WINDOW_BUTTONS.filter((name) => !seen.has(name));
  const closeOnLeft = left.includes("close") || (!right.includes("close") && left.length > 0);
  // Keep close on the outer edge: first on the left side, last on the right side.
  if (missing.includes("close")) {
    if (closeOnLeft) left.unshift("close");
    else right.push("close");
  }
  const others = missing.filter((name) => name !== "close");
  if (closeOnLeft) left.splice(left.indexOf("close") + 1, 0, ...others);
  else right.splice(right.indexOf("close"), 0, ...others);
  return { left, right };
}
