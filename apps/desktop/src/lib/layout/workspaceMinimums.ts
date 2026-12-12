/**
 * Width budget for the workspace row: sidebar | editor | right-hand panels.
 *
 * 760 CSS px is the Tauri window floor (`src-tauri/tauri.conf.json` minWidth) and
 * the arithmetic behind it is 200 sidebar + 320 editor + 240 right panel. That
 * floor is a desktop-only guarantee: App.vue also renders the Web build, which
 * can be a phone (≈390 px) and where the sidebar is an overlay instead of a
 * column. On top of that, the desktop can open several right panels at once, so
 * a hard min-width either squeezes the editor to nothing or pushes the last
 * panel out of the window.
 *
 * The minimums therefore only apply while they still fit in the row, and only in
 * the desktop shell; otherwise the row keeps its original layout (the flexible
 * editor absorbs the missing width, the panels keep their stored width).
 */
export const WORKSPACE_SIDEBAR_MIN_WIDTH = 200;
export const WORKSPACE_EDITOR_MIN_WIDTH = 320;
export const WORKSPACE_PANEL_MIN_WIDTH = 240;

export interface WorkspaceRowWidths {
  /** Content-box width of the workspace row measured from the DOM; 0 while unmeasured. */
  availableWidth: number;
  /** The sidebar is pinned in the flex row (not the narrow-Web overlay). */
  sidebarInFlow: boolean;
  /** Right-hand panels visible next to the editor. */
  rightPanelCount: number;
  /** Flex gap between columns, in CSS pixels. */
  columnGap?: number;
  /** Rendered widths of additional fixed columns, such as the shortcut rail. */
  fixedColumnWidths?: readonly number[];
  /** Tauri shell, i.e. the only place the 760px floor exists. */
  desktop: boolean;
}

/** Smallest row width the minimums need, given what is currently visible. */
export function requiredWorkspaceMinWidth(sidebarInFlow: boolean, rightPanelCount: number): number {
  const panels = Number.isFinite(rightPanelCount) ? Math.max(0, Math.trunc(rightPanelCount)) : 0;
  return (sidebarInFlow ? WORKSPACE_SIDEBAR_MIN_WIDTH : 0) + WORKSPACE_EDITOR_MIN_WIDTH + panels * WORKSPACE_PANEL_MIN_WIDTH;
}

export function shouldApplyWorkspaceMinimums({ availableWidth, sidebarInFlow, rightPanelCount, columnGap = 0, fixedColumnWidths = [], desktop }: WorkspaceRowWidths): boolean {
  if (!desktop) return false;
  if (!Number.isFinite(availableWidth) || availableWidth <= 0) return false;
  const panels = Number.isFinite(rightPanelCount) ? Math.max(0, Math.trunc(rightPanelCount)) : 0;
  const fixedColumns = fixedColumnWidths.filter((width) => Number.isFinite(width) && width > 0);
  const gapCount = panels + fixedColumns.length + Number(sidebarInFlow);
  const overhead = gapCount * columnGap + fixedColumns.reduce((sum, width) => sum + width, 0);
  return availableWidth >= requiredWorkspaceMinWidth(sidebarInFlow, panels) + overhead;
}

/**
 * `data-editor-content` classes. `minimumsActive` off keeps the pre-#16570
 * layout: `min-w-0` lets the editor give its width to the panels.
 */
export function workspaceEditorClasses({ minimumsActive, classic, detached }: { minimumsActive: boolean; classic: boolean; detached: boolean }): string {
  const sizing = `flex-1 ${minimumsActive ? "min-w-[320px]" : "min-w-0"} overflow-hidden`;
  if (detached) return `${sizing} bg-background`;
  return classic ? sizing : `${sizing} dbx-panel bg-background`;
}

/**
 * Right-hand panel classes without the surface background, which differs
 * between the classic layout and the panel layout. `shrink-0` is the original
 * behaviour and is what the fallback returns to.
 */
export function workspacePanelClasses({ minimumsActive }: { minimumsActive: boolean }): string {
  return `h-full ${minimumsActive ? "shrink min-w-[240px]" : "shrink-0"} relative z-30 isolate`;
}

/** Pinned `SidebarReveal` panel classes; the overlay branch is untouched. */
export function workspaceSidebarPanelClasses({ minimumsActive }: { minimumsActive: boolean }): string {
  return minimumsActive ? "h-full shrink min-w-[200px]" : "h-full shrink-0";
}
