import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { requiredWorkspaceMinWidth, shouldApplyWorkspaceMinimums, WORKSPACE_EDITOR_MIN_WIDTH, WORKSPACE_PANEL_MIN_WIDTH, WORKSPACE_SIDEBAR_MIN_WIDTH, workspaceEditorClasses, workspacePanelClasses, workspaceSidebarPanelClasses } from "../workspaceMinimums";

// The row's content box, i.e. what the panels share. On desktop the 760px Tauri
// floor leaves 752px after the panel gutter's 4px padding, and the Web build can
// be a phone at 390px.
const desktopMinimumWindowRow = 752;
const phoneRow = 390;

describe("workspace minimum width budget", () => {
  it("needs the documented 760px floor for sidebar + editor + one panel", () => {
    expect(requiredWorkspaceMinWidth(true, 1)).toBe(760);
    expect(WORKSPACE_SIDEBAR_MIN_WIDTH + WORKSPACE_EDITOR_MIN_WIDTH + WORKSPACE_PANEL_MIN_WIDTH).toBe(760);
    expect(requiredWorkspaceMinWidth(false, 1)).toBe(560);
    expect(requiredWorkspaceMinWidth(false, 0)).toBe(320);
  });

  it("never applies to the Web build, however wide the browser is", () => {
    for (const availableWidth of [phoneRow, 760, 1440, 2560]) {
      expect(shouldApplyWorkspaceMinimums({ availableWidth, sidebarInFlow: false, rightPanelCount: 1, desktop: false })).toBe(false);
      expect(shouldApplyWorkspaceMinimums({ availableWidth, sidebarInFlow: true, rightPanelCount: 1, desktop: false })).toBe(false);
    }
  });

  it("falls back to the original layout when a narrow desktop row cannot fit the minimums", () => {
    // A side-by-side editor + panel at phone width is exactly the case the review
    // rejected: 390 < 320 + 240, so the panels must keep their own layout.
    expect(shouldApplyWorkspaceMinimums({ availableWidth: phoneRow, sidebarInFlow: false, rightPanelCount: 1, desktop: true })).toBe(false);
    // Sidebar pushes it further over the budget.
    expect(shouldApplyWorkspaceMinimums({ availableWidth: 500, sidebarInFlow: true, rightPanelCount: 1, desktop: true })).toBe(false);
    // One pixel short of the budget is still short.
    expect(shouldApplyWorkspaceMinimums({ availableWidth: 559, sidebarInFlow: false, rightPanelCount: 1, desktop: true })).toBe(false);
  });

  it("applies once the visible panels fit", () => {
    expect(shouldApplyWorkspaceMinimums({ availableWidth: 560, sidebarInFlow: false, rightPanelCount: 1, desktop: true })).toBe(true);
    expect(shouldApplyWorkspaceMinimums({ availableWidth: desktopMinimumWindowRow, sidebarInFlow: true, rightPanelCount: 0, desktop: true })).toBe(true);
    expect(shouldApplyWorkspaceMinimums({ availableWidth: 1440, sidebarInFlow: true, rightPanelCount: 2, desktop: true })).toBe(true);
  });

  it("reserves the panel gaps and rendered shortcut rail before enabling minimums", () => {
    const panels = { sidebarInFlow: true, rightPanelCount: 1, desktop: true, columnGap: 4 };
    expect(shouldApplyWorkspaceMinimums({ ...panels, availableWidth: 760 })).toBe(false);
    expect(shouldApplyWorkspaceMinimums({ ...panels, availableWidth: 768 })).toBe(true);
    expect(shouldApplyWorkspaceMinimums({ ...panels, fixedColumnWidths: [40], availableWidth: 811 })).toBe(false);
    expect(shouldApplyWorkspaceMinimums({ ...panels, fixedColumnWidths: [40], availableWidth: 812 })).toBe(true);
  });

  it("falls back as soon as one more panel would overflow the row", () => {
    // 200 + 320 + 3 * 240 = 1240 > 1200: the fourth panel used to be pushed out.
    expect(shouldApplyWorkspaceMinimums({ availableWidth: 1200, sidebarInFlow: true, rightPanelCount: 3, desktop: true })).toBe(false);
    expect(shouldApplyWorkspaceMinimums({ availableWidth: 1240, sidebarInFlow: true, rightPanelCount: 3, desktop: true })).toBe(true);
    expect(shouldApplyWorkspaceMinimums({ availableWidth: 1440, sidebarInFlow: true, rightPanelCount: 4, desktop: true })).toBe(false);
  });

  it("stays off until the row has been measured", () => {
    expect(shouldApplyWorkspaceMinimums({ availableWidth: 0, sidebarInFlow: true, rightPanelCount: 0, desktop: true })).toBe(false);
    expect(shouldApplyWorkspaceMinimums({ availableWidth: Number.NaN, sidebarInFlow: true, rightPanelCount: 0, desktop: true })).toBe(false);
    expect(requiredWorkspaceMinWidth(true, Number.NaN)).toBe(520);
    expect(requiredWorkspaceMinWidth(true, -2)).toBe(520);
  });
});

describe("workspace minimum classes", () => {
  it("keeps the pre-#16570 shrink layout when the minimums are inactive", () => {
    expect(workspaceEditorClasses({ minimumsActive: false, classic: false, detached: false })).toBe("flex-1 min-w-0 overflow-hidden dbx-panel bg-background");
    expect(workspaceEditorClasses({ minimumsActive: false, classic: true, detached: false })).toBe("flex-1 min-w-0 overflow-hidden");
    expect(workspaceEditorClasses({ minimumsActive: false, classic: false, detached: true })).toBe("flex-1 min-w-0 overflow-hidden bg-background");
    expect(workspacePanelClasses({ minimumsActive: false })).toBe("h-full shrink-0 relative z-30 isolate");
    expect(workspaceSidebarPanelClasses({ minimumsActive: false })).toBe("h-full shrink-0");
  });

  it("swaps the flexible editor width for the reserved minimums when active", () => {
    expect(workspaceEditorClasses({ minimumsActive: true, classic: false, detached: false })).toBe("flex-1 min-w-[320px] overflow-hidden dbx-panel bg-background");
    expect(workspacePanelClasses({ minimumsActive: true })).toBe("h-full shrink min-w-[240px] relative z-30 isolate");
    expect(workspaceSidebarPanelClasses({ minimumsActive: true })).toBe("h-full shrink min-w-[200px]");
  });
});

// The layout rule is only worth its tests if the app actually uses it; the hard
// `min-w-[320px]` this replaces was the review's complaint.
describe("workspace minimum wiring", () => {
  const app = readFileSync(new URL("../../../App.vue", import.meta.url), "utf8");
  const sidebarReveal = readFileSync(new URL("../../../components/layout/SidebarReveal.vue", import.meta.url), "utf8");

  it("drives the editor column from the guard instead of a hard minimum", () => {
    expect(app).toContain(':class="workspaceEditorClass"');
    expect(app).toContain(":class=\"[workspacePanelClass, isClassicLayout ? 'bg-background' : 'dbx-panel bg-background']\"");
    expect(app).not.toContain("min-w-[320px]");
  });

  it("measures the workspace row and hands the guard to the sidebar", () => {
    expect(app).toContain('ref="workspaceLayoutRef"');
    expect(app).toContain("new ResizeObserver(");
    expect(app).toContain(':workspace-minimums="workspaceMinimumsActive"');
    expect(sidebarReveal).toContain("pinnedPanelClass");
  });
});
