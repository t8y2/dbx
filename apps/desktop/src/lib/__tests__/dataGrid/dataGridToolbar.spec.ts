import { describe, expect, it, vi } from "vitest";
import {
  showTableOrderInput,
  DATA_GRID_CONDITION_TOOLBAR_MIN_WIDTH,
  DATA_GRID_TOOLBAR_ACTION_COLLAPSE_ORDER,
  dataGridDeleteRowToolbarState,
  dataGridToolbarActionCollapseCount,
  dataGridToolbarCompactBreakpoint,
  dataGridToolbarIntervalOptions,
  isDataGridToolbarActionCompact,
  isDataGridToolbarCompact,
  shouldCompactDataGridConditionInput,
  selectDataGridToolbarAddRowItem,
  selectDataGridToolbarAutoRefreshInterval,
  selectDataGridToolbarCopyItem,
  selectDataGridToolbarExportItem,
  toggleDataGridToolbarAutoRefresh,
  triggerDataGridToolbarAction,
  triggerDataGridToolbarCopy,
  type DataGridToolbarAutoRefreshCapability,
  type DataGridToolbarCopyCapability,
} from "@/lib/dataGrid/dataGridToolbar";

function autoRefreshCapability(overrides: Partial<DataGridToolbarAutoRefreshCapability> = {}): DataGridToolbarAutoRefreshCapability {
  return {
    label: "Auto-refresh",
    shortLabel: "Auto",
    startLabel: "Start auto-refresh",
    stopLabel: "Stop auto-refresh",
    enabled: false,
    intervalSeconds: 10,
    sweepKey: 0,
    intervalOptions: [5, 10, 30],
    intervalLabel: (seconds) => `${seconds}s`,
    onToggle: vi.fn(),
    onSelectInterval: vi.fn(),
    ...overrides,
  };
}

describe("data grid toolbar capabilities", () => {
  it("shows delete only for editable grids with a supported deletion path", () => {
    expect(dataGridDeleteRowToolbarState({ editable: false, canDeleteRows: true, canDeleteExistingRows: true, deletableTargetCount: 1, isSaving: false })).toEqual({ visible: false, disabled: false });
    expect(dataGridDeleteRowToolbarState({ editable: true, canDeleteRows: true, canDeleteExistingRows: true, deletableTargetCount: 0, isSaving: false })).toEqual({ visible: true, disabled: true });
    expect(dataGridDeleteRowToolbarState({ editable: true, canDeleteRows: true, canDeleteExistingRows: false, deletableTargetCount: 0, isSaving: false })).toEqual({ visible: false, disabled: true });
  });

  it("keeps unsaved deletable rows available when existing-row deletion is unsupported", () => {
    expect(dataGridDeleteRowToolbarState({ editable: true, canDeleteRows: true, canDeleteExistingRows: false, deletableTargetCount: 1, isSaving: false })).toEqual({ visible: true, disabled: false });
    expect(dataGridDeleteRowToolbarState({ editable: true, canDeleteRows: true, canDeleteExistingRows: true, deletableTargetCount: 2, isSaving: true })).toEqual({ visible: true, disabled: true });
  });

  it("uses a viewport-relative compact breakpoint within stable bounds", () => {
    expect(dataGridToolbarCompactBreakpoint(1920)).toBe(1050);
    expect(dataGridToolbarCompactBreakpoint(1280)).toBe(960);
    expect(dataGridToolbarCompactBreakpoint(1080)).toBe(900);
  });

  it("keeps a scaled 1080p workspace expanded while compacting a narrower pane", () => {
    expect(isDataGridToolbarCompact(1040, 1920)).toBe(true);
    expect(isDataGridToolbarCompact(1040, 1280)).toBe(false);
    expect(isDataGridToolbarCompact(900, 1280)).toBe(true);
    expect(isDataGridToolbarCompact(0, 1280)).toBe(false);
  });

  it("preserves condition input space in embedded data grids", () => {
    expect(dataGridToolbarCompactBreakpoint(1100, DATA_GRID_CONDITION_TOOLBAR_MIN_WIDTH)).toBe(1050);
    expect(isDataGridToolbarCompact(1000, 1100, DATA_GRID_CONDITION_TOOLBAR_MIN_WIDTH)).toBe(true);
    expect(isDataGridToolbarCompact(1000, 1100)).toBe(false);
  });

  it("reserves usable condition input width even when the flex row does not overflow", () => {
    expect(shouldCompactDataGridConditionInput(159)).toBe(true);
    expect(shouldCompactDataGridConditionInput(160)).toBe(false);
    expect(shouldCompactDataGridConditionInput(250)).toBe(false);
  });

  it("accounts for the hidden prefix before restoring condition labels", () => {
    expect(shouldCompactDataGridConditionInput(210, 60, true)).toBe(true);
    expect(shouldCompactDataGridConditionInput(235, 60, true)).toBe(true);
    expect(shouldCompactDataGridConditionInput(236, 60, true)).toBe(false);
    expect(shouldCompactDataGridConditionInput(Number.NaN)).toBe(false);
  });

  it("progressively compacts toolbar actions as the available width shrinks", () => {
    expect(dataGridToolbarActionCollapseCount(1050, 1440, DATA_GRID_CONDITION_TOOLBAR_MIN_WIDTH)).toBe(0);
    expect(dataGridToolbarActionCollapseCount(1049, 1440, DATA_GRID_CONDITION_TOOLBAR_MIN_WIDTH)).toBe(1);
    expect(dataGridToolbarActionCollapseCount(1010, 1440, DATA_GRID_CONDITION_TOOLBAR_MIN_WIDTH)).toBe(1);
    expect(dataGridToolbarActionCollapseCount(1009, 1440, DATA_GRID_CONDITION_TOOLBAR_MIN_WIDTH)).toBe(2);
    expect(dataGridToolbarActionCollapseCount(0, 1440, DATA_GRID_CONDITION_TOOLBAR_MIN_WIDTH)).toBe(0);
    expect(dataGridToolbarActionCollapseCount(100, 1440, DATA_GRID_CONDITION_TOOLBAR_MIN_WIDTH)).toBe(DATA_GRID_TOOLBAR_ACTION_COLLAPSE_ORDER.length);
  });

  it("compacts visible actions from left to right while skipping unavailable actions", () => {
    const visibleActions = ["refresh", "navigation", "addRow", "preview", "save", "rollback"] as const;

    expect(DATA_GRID_TOOLBAR_ACTION_COLLAPSE_ORDER.slice(-3)).toEqual(["preview", "save", "rollback"]);
    expect(DATA_GRID_TOOLBAR_ACTION_COLLAPSE_ORDER).not.toContain("deleteColumn");
    expect(isDataGridToolbarActionCompact("refresh", visibleActions, 3)).toBe(true);
    expect(isDataGridToolbarActionCompact("navigation", visibleActions, 3)).toBe(true);
    expect(isDataGridToolbarActionCompact("addRow", visibleActions, 3)).toBe(true);
    expect(isDataGridToolbarActionCompact("preview", visibleActions, 3)).toBe(false);
    expect(isDataGridToolbarActionCompact("save", visibleActions, 3)).toBe(false);
    expect(isDataGridToolbarActionCompact("rollback", visibleActions, 3)).toBe(false);
    expect(isDataGridToolbarActionCompact("autoRefresh", visibleActions, 3)).toBe(false);
    expect(isDataGridToolbarActionCompact("rollback", visibleActions, 0, true)).toBe(true);
  });

  it("does not invoke hidden or disabled actions", async () => {
    const onTrigger = vi.fn();

    await expect(triggerDataGridToolbarAction({ label: "Save", visible: false, onTrigger })).resolves.toBe(false);
    await expect(triggerDataGridToolbarAction({ label: "Save", disabled: true, onTrigger })).resolves.toBe(false);
    expect(onTrigger).not.toHaveBeenCalled();
  });

  it("invokes enabled save and rollback callbacks independently", async () => {
    const save = vi.fn();
    const rollback = vi.fn();

    await expect(triggerDataGridToolbarAction({ label: "Save", onTrigger: save })).resolves.toBe(true);
    await expect(triggerDataGridToolbarAction({ label: "Rollback", onTrigger: rollback })).resolves.toBe(true);
    expect(save).toHaveBeenCalledOnce();
    expect(rollback).toHaveBeenCalledOnce();
  });

  it("keeps preset intervals ordered and preserves a persisted custom interval", () => {
    expect(dataGridToolbarIntervalOptions([30, 5, 10, 10, 0, -1, 2.5], 15)).toEqual([5, 10, 15, 30]);
  });

  it("toggles auto-refresh and selects valid intervals", async () => {
    const onToggle = vi.fn();
    const onSelectInterval = vi.fn();
    const capability = autoRefreshCapability({ onToggle, onSelectInterval });

    await expect(toggleDataGridToolbarAutoRefresh(capability)).resolves.toBe(true);
    await expect(selectDataGridToolbarAutoRefreshInterval(capability, 30)).resolves.toBe(true);
    await expect(selectDataGridToolbarAutoRefreshInterval(capability, 99)).resolves.toBe(false);
    expect(onToggle).toHaveBeenCalledOnce();
    expect(onSelectInterval).toHaveBeenCalledOnce();
    expect(onSelectInterval).toHaveBeenCalledWith(30);
  });

  it("blocks auto-refresh changes while the capability is disabled", async () => {
    const onToggle = vi.fn();
    const onSelectInterval = vi.fn();
    const capability = autoRefreshCapability({ disabled: true, onToggle, onSelectInterval });

    await expect(toggleDataGridToolbarAutoRefresh(capability)).resolves.toBe(false);
    await expect(selectDataGridToolbarAutoRefreshInterval(capability, 10)).resolves.toBe(false);
    expect(onToggle).not.toHaveBeenCalled();
    expect(onSelectInterval).not.toHaveBeenCalled();
  });

  it("rejects disabled or unknown export items", async () => {
    const onSelect = vi.fn();
    const capability = {
      label: "Export",
      items: [
        { value: "csv", label: "CSV" },
        { value: "sql", label: "SQL", disabled: true },
      ],
      onSelect,
    };

    await expect(selectDataGridToolbarExportItem(capability, "csv")).resolves.toBe(true);
    await expect(selectDataGridToolbarExportItem(capability, "sql")).resolves.toBe(false);
    await expect(selectDataGridToolbarExportItem(capability, "xlsx")).resolves.toBe(false);
    expect(onSelect).toHaveBeenCalledOnce();
    expect(onSelect).toHaveBeenCalledWith("csv");
  });

  it("keeps copy format selection available when the current copy action is disabled", async () => {
    const onCopy = vi.fn();
    const onSelect = vi.fn();
    const capability: DataGridToolbarCopyCapability = {
      label: "SQL Updates",
      disabled: true,
      currentValue: "sql-updates",
      items: [
        { value: "tsv", label: "TSV" },
        { value: "sql-updates", label: "SQL Updates", disabled: true },
      ],
      onCopy,
      onSelect,
    };

    await expect(triggerDataGridToolbarCopy(capability)).resolves.toBe(false);
    await expect(selectDataGridToolbarCopyItem(capability, "tsv")).resolves.toBe(true);
    await expect(selectDataGridToolbarCopyItem(capability, "sql-updates")).resolves.toBe(false);
    expect(onCopy).not.toHaveBeenCalled();
    expect(onSelect).toHaveBeenCalledWith("tsv");
  });

  it("routes add-row menu selections and rejects disabled or unknown items", async () => {
    const onSelect = vi.fn();
    const capability = {
      label: "Add Row",
      items: [
        { value: "insert-multiple", label: "Insert Multiple Rows" },
        { value: "position-above", label: "Place above selected row", disabled: true },
        { value: "position-below", label: "Place below selected row", selected: true },
        { value: "position-end", label: "Place at the end of data" },
      ],
      onTrigger: vi.fn(),
      onSelect,
    };

    await expect(selectDataGridToolbarAddRowItem(capability, "position-below")).resolves.toBe(true);
    await expect(selectDataGridToolbarAddRowItem(capability, "position-above")).resolves.toBe(false);
    await expect(selectDataGridToolbarAddRowItem(capability, "unknown")).resolves.toBe(false);
    expect(onSelect).toHaveBeenCalledOnce();
    expect(onSelect).toHaveBeenCalledWith("position-below");
  });
});

it("only collapses empty inactive ORDER BY controls in a minimal table toolbar", () => {
  expect(showTableOrderInput(true, true, false, "", "", false)).toBe(false);
  expect(showTableOrderInput(true, false, false, "", "", false)).toBe(true);
  expect(showTableOrderInput(true, true, true, "", "", false)).toBe(true);
  expect(showTableOrderInput(true, true, false, "id", "", false)).toBe(true);
  expect(showTableOrderInput(true, true, false, "", "x desc", false)).toBe(true);
  expect(showTableOrderInput(true, true, false, "", "", true)).toBe(true);
  expect(showTableOrderInput(false, true, true, "id", "", true)).toBe(false);
});
