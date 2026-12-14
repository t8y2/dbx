// @vitest-environment happy-dom

import { createApp, defineComponent, h, nextTick, shallowRef } from "vue";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { dispatch, findAll, findOne, hostText, mountComponent } from "./vueHostHarness";
import type { HostNode } from "./vueHostHarness";
import type { DataGridCellDetail } from "@/lib/dataGrid/dataGridDetail";

const settingsMock = vi.hoisted(() => ({ store: null as any }));
const mocks = vi.hoisted(() => ({
  editor: { create: vi.fn(), destroy: vi.fn(), setValue: vi.fn(), openSearch: vi.fn() },
  updateSettings: vi.fn(),
  renderWkt: vi.fn(),
  panelCancel: vi.fn(),
  panelOpenSearch: vi.fn(),
  copyToClipboard: vi.fn(),
  toast: vi.fn(),
}));

vi.mock("vue-i18n", () => ({
  useI18n: () => ({ t: (key: string) => key, locale: { value: "en" } }),
  // DataGrid.vue's import graph reaches @/i18n, which builds a real i18n instance at module scope.
  createI18n: () => ({ install: () => {}, global: { t: (key: string) => key, locale: { value: "en" } } }),
}));
vi.mock("@lucide/vue", async () => {
  const { createPassthroughStub } = await import("./vueHostHarness");
  const icon = createPassthroughStub("Icon", "i");
  return new Proxy({}, { get: (_target, key) => (key === "__esModule" ? false : icon), has: () => true });
});

vi.mock("@/components/ui/button", async () => ({ Button: (await import("./vueHostHarness")).createPassthroughStub("Button", "button") }));
vi.mock("@/components/ui/input", async () => ({ Input: (await import("./vueHostHarness")).createPassthroughStub("Input", "input") }));
vi.mock("@/components/ui/dialog", async () => {
  const { createPassthroughStub } = await import("./vueHostHarness");
  return {
    Dialog: createPassthroughStub("Dialog"),
    DialogContent: createPassthroughStub("DialogContent"),
    DialogDescription: createPassthroughStub("DialogDescription"),
    DialogFooter: createPassthroughStub("DialogFooter"),
    DialogHeader: createPassthroughStub("DialogHeader"),
    DialogTitle: createPassthroughStub("DialogTitle"),
    DialogTrigger: createPassthroughStub("DialogTrigger"),
  };
});
vi.mock("@/components/ui/dropdown-menu", async () => {
  const { createPassthroughStub } = await import("./vueHostHarness");
  return { DropdownMenu: createPassthroughStub("DropdownMenu"), DropdownMenuContent: createPassthroughStub("DropdownMenuContent"), DropdownMenuItem: createPassthroughStub("DropdownMenuItem", "button"), DropdownMenuTrigger: createPassthroughStub("DropdownMenuTrigger") };
});
vi.mock("@/components/ui/popover", async () => {
  const { createPassthroughStub } = await import("./vueHostHarness");
  return { Popover: createPassthroughStub("Popover"), PopoverAnchor: createPassthroughStub("PopoverAnchor"), PopoverContent: createPassthroughStub("PopoverContent"), PopoverTrigger: createPassthroughStub("PopoverTrigger") };
});
vi.mock("@/components/ui/tooltip", async () => {
  const { createPassthroughStub } = await import("./vueHostHarness");
  return { Tooltip: createPassthroughStub("Tooltip"), TooltipContent: createPassthroughStub("TooltipContent"), TooltipTrigger: createPassthroughStub("TooltipTrigger") };
});
vi.mock("@/components/ui/select", async () => {
  const { createPassthroughStub } = await import("./vueHostHarness");
  return { Select: createPassthroughStub("Select"), SelectContent: createPassthroughStub("SelectContent"), SelectItem: createPassthroughStub("SelectItem"), SelectTrigger: createPassthroughStub("SelectTrigger"), SelectValue: createPassthroughStub("SelectValue") };
});
vi.mock("@/components/ui/tabs", async () => ({ TabsContent: (await import("./vueHostHarness")).createPassthroughStub("TabsContent") }));
vi.mock("@/components/ui/switch", async () => ({ Switch: (await import("./vueHostHarness")).createPassthroughStub("Switch", "button") }));
vi.mock("@/components/ui/label", async () => ({ Label: (await import("./vueHostHarness")).createPassthroughStub("Label", "label") }));
vi.mock("@/components/ui/LightDropdown.vue", async () => ({ default: (await import("./vueHostHarness")).createPassthroughStub("LightDropdown") }));
vi.mock("@/components/ui/LightTooltip.vue", async () => ({ default: (await import("./vueHostHarness")).createPassthroughStub("LightTooltip") }));
vi.mock("@/components/grid/TemporalCellEditor.vue", async () => ({ default: (await import("./vueHostHarness")).createPassthroughStub("TemporalCellEditor") }));
vi.mock("@/components/grid/DataGridValueTransform.vue", async () => ({ default: (await import("./vueHostHarness")).createPassthroughStub("DataGridValueTransform") }));
vi.mock("@/composables/useCellDetailEditor", () => ({ useCellDetailEditor: () => mocks.editor }));
vi.mock("@/composables/useTheme", async () => {
  const { ref } = await import("vue");
  // Real refs: DataGrid.vue both watches isDark and binds it to a Boolean prop.
  const isDark = ref(false);
  const themePalette = ref({});
  return { useTheme: () => ({ isDark, themePalette }) };
});
vi.mock("@/stores/settingsStore", async () => {
  const actual = await vi.importActual<typeof import("@/stores/settingsStore")>("@/stores/settingsStore");
  const { reactive } = await import("vue");
  // Reactive and complete: DataGrid.vue reads dozens of editor settings and must
  // re-render when a test flips one.
  settingsMock.store = {
    editorSettings: reactive({ ...actual.DEFAULT_EDITOR_SETTINGS, cellDetailJsonFormatted: true, theme: "default", fontSize: 13, fontFamily: "monospace" }),
    updateEditorSettings: mocks.updateSettings,
  };
  return { ...actual, useSettingsStore: () => settingsMock.store };
});
vi.mock("@/lib/dataGrid/geometryPreview", () => ({ isHexGeometry: () => false, looksLikeWkt: () => false, parseWktGeometry: () => null, renderWktOnCanvas: mocks.renderWkt }));
vi.mock("@/lib/common/clipboard", () => ({ copyToClipboard: mocks.copyToClipboard }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock("@/composables/useDataGridCellDetail", async () => {
  const { ref } = await import("vue");
  return {
    useDataGridCellDetail: ({ onCancel }: { onCancel: () => void }) => {
      mocks.panelCancel.mockImplementation(onCancel);
      return { geometryPreviewOpen: ref(false), geometryCanvas: ref(), detailsEditorContainer: ref(), sideJsonPreviewContainer: ref(), openSearch: mocks.panelOpenSearch };
    },
  };
});

import DataGridCellDetailDialog from "@/components/grid/DataGridCellDetailDialog.vue";
import DataGridCellDetailPanel from "@/components/grid/DataGridCellDetailPanel.vue";
import DataGrid from "@/components/grid/DataGrid.vue";
import DataGridColumnHeader from "@/components/grid/DataGridColumnHeader.vue";
import DataGridCopyColumnNamesDialog from "@/components/grid/DataGridCopyColumnNamesDialog.vue";
import DataGridDistinctValuePopover from "@/components/grid/DataGridDistinctValuePopover.vue";
import DataGridFilterBuilder from "@/components/grid/DataGridFilterBuilder.vue";
import DataGridFilterWorkbench from "@/components/grid/DataGridFilterWorkbench.vue";
import DataGridTextFilterWorkbench from "@/components/grid/DataGridTextFilterWorkbench.vue";
import DataGridPagination from "@/components/grid/DataGridPagination.vue";
import DataGridQueryControls from "@/components/grid/DataGridQueryControls.vue";
import DataGridSearchBar from "@/components/grid/DataGridSearchBar.vue";
import DataGridSortBuilder from "@/components/grid/DataGridSortBuilder.vue";
import DataGridSortWorkbench from "@/components/grid/DataGridSortWorkbench.vue";
import DataGridTextSortWorkbench from "@/components/grid/DataGridTextSortWorkbench.vue";
import EnumCellEditor from "@/components/grid/EnumCellEditor.vue";

function detail(patch: Partial<DataGridCellDetail> = {}): DataGridCellDetail {
  return {
    rowNumber: 1,
    rowId: 0,
    colIndex: 0,
    column: "payload",
    type: "JSON",
    comment: "",
    value: '{"a":1}',
    rawValue: '{"a":1}',
    rawValuePreview: '{"a":1}',
    displayValue: '{"a":1}',
    displayValuePreview: '{"a":1}',
    isValuePreviewTruncated: false,
    imagePreviewUrl: null,
    length: 7,
    formattedJson: '{\n  "a": 1\n}',
    isEditable: true,
    ...patch,
  };
}

function localDateKey() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.removeItem("dbx-filter-builder-value-shortcut-hint-days");
});

describe("DataGridSearchBar", () => {
  it("focuses/selects the input and forwards keyboard, navigation, and suggestion interactions", async () => {
    const keydown = vi.fn();
    const acceptSuggestion = vi.fn();
    const hoverSuggestion = vi.fn();
    const navigate = vi.fn();
    const close = vi.fn();
    const mounted = mountComponent(DataGridSearchBar, {
      open: true,
      text: "pay",
      suggestions: ["payload"],
      suggestionIndex: 0,
      matchCount: 2,
      currentMatchIndex: 0,
      hasDeferredSearchText: false,
      onKeydown: keydown,
      onAcceptSuggestion: acceptSuggestion,
      onHoverSuggestion: hoverSuggestion,
      onNavigate: navigate,
      onClose: close,
    });
    const input = findOne(mounted.root, (node) => node.type === "input");

    mounted.exposed.value.focus(true);
    expect(input.focused).toBe(true);
    expect(input.selected).toBe(true);
    dispatch(input, "keydown", { key: "Enter" });
    expect(keydown).toHaveBeenCalledWith(expect.objectContaining({ key: "Enter" }));

    const suggestion = findOne(mounted.root, (node) => hostText(node) === "payload" && !!node.props.onMousedown);
    const mouseDown = dispatch(suggestion, "mousedown");
    expect(mouseDown.defaultPrevented).toBe(true);
    expect(acceptSuggestion).toHaveBeenCalledWith(0);
    dispatch(suggestion, "mouseenter");
    expect(hoverSuggestion).toHaveBeenCalledWith(0);

    const previousButton = findOne(mounted.root, (node) => node.props["aria-label"] === "editor.search.prevMatch");
    const nextButton = findOne(mounted.root, (node) => node.props["aria-label"] === "editor.search.nextMatch");
    expect(dispatch(previousButton, "mousedown").defaultPrevented).toBe(true);
    dispatch(previousButton, "click");
    dispatch(nextButton, "click");
    expect(navigate.mock.calls).toEqual([[-1], [1]]);

    const closeButton = findOne(mounted.root, (node) => node.props["aria-label"] === "editor.search.close");
    dispatch(closeButton, "click");
    expect(close).toHaveBeenCalledOnce();

    await mounted.setProps({ matchCount: 0 });
    expect(previousButton.props.disabled).toBe(true);
    expect(nextButton.props.disabled).toBe(true);
  });
});

describe("DataGridPagination", () => {
  beforeEach(() => {
    settingsMock.store.editorSettings.dataGridSelectionSummaryMetric = "sum";
  });
  it("defaults the compact footer to sum and keeps other metrics in the popover", () => {
    const mounted = mountComponent(DataGridPagination, {
      selectionSummary: { cellCount: 4, rowCount: 2 },
      selectionSummarySumText: "10",
      selectionSummaryAverageText: "2.5",
      selectionSummaryMedianText: "2.5",
      loading: false,
      infiniteScrollEnabled: false,
      infiniteScrollAllLoaded: false,
      pageSize: 100,
      customPageSizeInput: "",
      pageSizeMenuItems: [],
      exportMenuItems: [],
      currentPage: 1,
      canGoNextPage: false,
      canJumpLastPage: false,
    });

    const summaryText = hostText(mounted.root);
    expect(summaryText).toContain("grid.selectionStatisticsSum");
    expect(summaryText).toContain("grid.selectionStatisticsAverage");
    expect(summaryText).toContain("grid.selectionStatisticsCells");
    expect(summaryText).toContain("grid.selectionStatisticsRows");
  });

  it("saves the chosen footer metric and shares it with newly mounted grids", async () => {
    const props = {
      selectionSummary: { cellCount: 4, rowCount: 2 },
      selectionSummarySumText: "10",
      selectionSummaryAverageText: "2.5",
      selectionSummaryMedianText: "2.5",
      selectionSummaryMinText: "1",
      selectionSummaryMaxText: "4",
      loadAllRowsActive: false,
      loadAllRowsEnabled: true,
      canLoadAllRows: true,
      defaultPageSize: 100,
      loading: false,
      infiniteScrollEnabled: false,
      infiniteScrollAllLoaded: false,
      pageSize: 100,
      pageSizeMenuItems: [],
      exportMenuItems: [],
      currentPage: 1,
      canGoNextPage: false,
      canJumpLastPage: false,
    };
    const mounted = mountComponent(DataGridPagination, props);
    const trigger = findOne(mounted.root, (node) => node.props["data-selection-summary-trigger"] === "");
    expect(hostText(trigger)).toBe("grid.selectionStatisticsSum: 10");

    const displaySelect = findOne(mounted.root, (node) => node.props["data-selection-summary-display-control"] === "");
    mocks.updateSettings.mockImplementationOnce((partial) => Object.assign(settingsMock.store.editorSettings, partial));
    displaySelect.props["onUpdate:modelValue"]("average");
    await nextTick();
    expect(mocks.updateSettings).toHaveBeenCalledWith({ dataGridSelectionSummaryMetric: "average" });
    expect(displaySelect.props["model-value"]).toBe("average");
    expect(hostText(trigger)).toBe("grid.selectionStatisticsAverage: 2.5");

    const secondGrid = mountComponent(DataGridPagination, props);
    const secondTrigger = findOne(secondGrid.root, (node) => node.props["data-selection-summary-trigger"] === "");
    expect(hostText(secondTrigger)).toBe("grid.selectionStatisticsAverage: 2.5");
  });

  it("shows all metrics as labeled rows inside the statistics popover (#13286)", () => {
    const mounted = mountComponent(DataGridPagination, {
      selectionSummary: { cellCount: 4, rowCount: 2 },
      selectionSummarySumText: "10",
      selectionSummaryAverageText: "2.5",
      selectionSummaryMedianText: "2.5",
      selectionSummaryMinText: "1",
      selectionSummaryMaxText: "4",
      selectionSummaryCount: 4,
      selectionSummaryDistinctCount: 3,
      loading: false,
      infiniteScrollEnabled: false,
      infiniteScrollAllLoaded: false,
      pageSize: 100,
      customPageSizeInput: "",
      pageSizeMenuItems: [],
      exportMenuItems: [],
      currentPage: 1,
      canGoNextPage: false,
      canJumpLastPage: false,
    });

    const summaryText = hostText(mounted.root);
    expect(summaryText).toContain("grid.selectionStatisticsMin");
    expect(summaryText).toContain("grid.selectionStatisticsMax");
    expect(summaryText).toContain("grid.selectionStatisticsCount");
    expect(summaryText).toContain("grid.selectionStatisticsDistinct");
  });

  it("keeps the loading icon mounted with a constant footprint and only animates while loading", async () => {
    const mounted = mountComponent(DataGridPagination, {
      selectionSummary: null,
      selectionSummarySumText: "",
      selectionSummaryAverageText: "",
      selectionSummaryMedianText: "",
      loading: false,
      infiniteScrollEnabled: false,
      infiniteScrollAllLoaded: false,
      pageSize: 100,
      customPageSizeInput: "",
      pageSizeMenuItems: [],
      exportMenuItems: [],
      currentPage: 1,
      canGoNextPage: false,
      canJumpLastPage: false,
    });
    // Stable within this file's mountComponent+findAll format: Loader2 is the only Icon
    // combining text-muted-foreground with w-3 h-3 in the pagination bar. Filtering by
    // both avoids matching a future muted icon without introducing data-testid.
    const findLoader = () => findAll(mounted.root, (node) => node.props["data-stub"] === "Icon" && String(node.props.class).includes("text-muted-foreground") && String(node.props.class).includes("w-3 h-3"));

    const idleLoaders = findLoader();
    expect(idleLoaders).toHaveLength(1);
    expect(String(idleLoaders[0].props.class)).toContain("invisible");
    expect(String(idleLoaders[0].props.class)).not.toContain("animate-spin");
    expect(String(idleLoaders[0].props["aria-hidden"])).toContain("true");

    await mounted.setProps({ loading: true });
    const busyLoaders = findLoader();
    expect(busyLoaders).toHaveLength(1);
    expect(String(busyLoaders[0].props.class)).toContain("animate-spin");
    expect(String(busyLoaders[0].props.class)).not.toContain("invisible");
    expect(String(busyLoaders[0].props["aria-hidden"])).toContain("true");
  });

  it("enforces first/previous/next/last disabled boundaries", async () => {
    const firstPage = vi.fn();
    const previousPage = vi.fn();
    const nextPage = vi.fn();
    const lastPage = vi.fn();
    const mounted = mountComponent(DataGridPagination, {
      selectionSummary: null,
      selectionSummarySumText: "",
      selectionSummaryAverageText: "",
      selectionSummaryMedianText: "",
      loading: false,
      infiniteScrollEnabled: false,
      infiniteScrollAllLoaded: false,
      pageSize: 100,
      customPageSizeInput: "",
      pageSizeMenuItems: [],
      exportMenuItems: [],
      currentPage: 1,
      canGoNextPage: false,
      canJumpLastPage: false,
      onFirstPage: firstPage,
      onPreviousPage: previousPage,
      onNextPage: nextPage,
      onLastPage: lastPage,
    });
    const navigation = findAll(mounted.root, (node) => node.props["data-stub"] === "Button" && node.props.class === "h-5 w-5 shrink-0" && node.props["aria-label"] !== "grid.loadAllAndGoToLastRow");

    expect(navigation.map((node) => node.props.disabled)).toEqual([true, true, true, true]);
    navigation.forEach((node) => dispatch(node, "click"));
    expect(firstPage).not.toHaveBeenCalled();
    expect(previousPage).not.toHaveBeenCalled();
    expect(nextPage).not.toHaveBeenCalled();
    expect(lastPage).not.toHaveBeenCalled();

    await mounted.setProps({ currentPage: 2, canGoNextPage: true, canJumpLastPage: true });
    const enabledNavigation = findAll(mounted.root, (node) => node.props["data-stub"] === "Button" && node.props.class === "h-5 w-5 shrink-0" && node.props["aria-label"] !== "grid.loadAllAndGoToLastRow");
    expect(enabledNavigation.map((node) => node.props.disabled)).toEqual([false, false, false, false]);
    enabledNavigation.forEach((node) => dispatch(node, "click"));
    expect(firstPage).toHaveBeenCalledOnce();
    expect(previousPage).toHaveBeenCalledOnce();
    expect(nextPage).toHaveBeenCalledOnce();
    expect(lastPage).toHaveBeenCalledOnce();

    await mounted.setProps({ loading: true });
    const busyNavigation = findAll(mounted.root, (node) => node.props["data-stub"] === "Button" && node.props.class === "h-5 w-5 shrink-0" && node.props["aria-label"] !== "grid.loadAllAndGoToLastRow");
    expect(busyNavigation.map((node) => node.props.disabled)).toEqual([true, true, true, true]);
    expect(findOne(mounted.root, (node) => node.props["aria-label"] === "grid.jumpToPage").props.disabled).toBe(true);
  });

  it("jumps to an entered page and enforces page input boundaries", async () => {
    const jumpPage = vi.fn();
    const mounted = mountComponent(DataGridPagination, {
      selectionSummary: null,
      selectionSummarySumText: "",
      selectionSummaryAverageText: "",
      selectionSummaryMedianText: "",
      loading: false,
      infiniteScrollEnabled: false,
      infiniteScrollAllLoaded: false,
      pageSize: 100,
      customPageSizeInput: "",
      pageSizeMenuItems: [],
      exportMenuItems: [],
      currentPage: 3,
      maxPage: 12,
      canGoNextPage: true,
      canJumpLastPage: true,
      onJumpPage: jumpPage,
    });
    const pageInput = findOne(mounted.root, (node) => node.props["aria-label"] === "grid.jumpToPage");

    expect(pageInput.props.modelValue).toBe("3");
    pageInput.props["onUpdate:modelValue"]("8");
    await nextTick();
    const enter = dispatch(pageInput, "keydown", { key: "Enter" });
    expect(enter.defaultPrevented).toBe(true);
    expect(enter.propagationStopped).toBe(true);
    expect(jumpPage).toHaveBeenLastCalledWith(8);

    pageInput.props["onUpdate:modelValue"]("99");
    await nextTick();
    dispatch(pageInput, "keydown", { key: "Enter" });
    expect(jumpPage).toHaveBeenLastCalledWith(12);

    pageInput.props["onUpdate:modelValue"]("0");
    await nextTick();
    dispatch(pageInput, "keydown", { key: "Enter" });
    await nextTick();
    const resetPageInput = findOne(mounted.root, (node) => node.props["aria-label"] === "grid.jumpToPage");
    expect(jumpPage).toHaveBeenCalledTimes(2);
    expect(resetPageInput.props.modelValue).toBe("3");
  });

  it("navigates past page 100 via Next button and direct page input when maxPage exceeds 100 or is unknown (#16521)", async () => {
    const nextPage = vi.fn();
    const jumpPage = vi.fn();
    const mounted = mountComponent(DataGridPagination, {
      selectionSummary: null,
      selectionSummarySumText: "",
      selectionSummaryAverageText: "",
      selectionSummaryMedianText: "",
      loading: false,
      infiniteScrollEnabled: false,
      infiniteScrollAllLoaded: false,
      pageSize: 1000,
      customPageSizeInput: "",
      pageSizeMenuItems: [],
      exportMenuItems: [],
      currentPage: 100,
      maxPage: 250,
      canGoNextPage: true,
      canJumpLastPage: true,
      onNextPage: nextPage,
      onJumpPage: jumpPage,
    });

    const navigation = findAll(mounted.root, (node) => node.props["data-stub"] === "Button" && node.props.class === "h-5 w-5 shrink-0" && node.props["aria-label"] !== "grid.loadAllAndGoToLastRow");
    expect(navigation[2]!.props.disabled).toBe(false);
    dispatch(navigation[2]!, "click");
    expect(nextPage).toHaveBeenCalledOnce();

    const pageInput = findOne(mounted.root, (node) => node.props["aria-label"] === "grid.jumpToPage");
    expect(pageInput.props.max).toBe(250);
    pageInput.props["onUpdate:modelValue"]("105");
    await nextTick();
    dispatch(pageInput, "keydown", { key: "Enter" });
    expect(jumpPage).toHaveBeenLastCalledWith(105);

    // Unknown total count still accepts page numbers above 100.
    await mounted.setProps({ maxPage: undefined });
    const unboundedInput = findOne(mounted.root, (node) => node.props["aria-label"] === "grid.jumpToPage");
    unboundedInput.props["onUpdate:modelValue"]("180");
    await nextTick();
    dispatch(unboundedInput, "keydown", { key: "Enter" });
    expect(jumpPage).toHaveBeenLastCalledWith(180);
  });

  it("hides pagination controls when the data source does not support paging", () => {
    const mounted = mountComponent(DataGridPagination, {
      paginationEnabled: false,
      selectionSummary: null,
      selectionSummarySumText: "",
      selectionSummaryAverageText: "",
      selectionSummaryMedianText: "",
      loading: false,
      infiniteScrollEnabled: false,
      infiniteScrollAllLoaded: false,
      pageSize: 100,
      customPageSizeInput: "",
      pageSizeMenuItems: [],
      exportMenuItems: [],
      currentPage: 1,
      canGoNextPage: false,
      canJumpLastPage: false,
    });

    expect(findAll(mounted.root, (node) => node.props["data-stub"] === "Button" && node.props.class === "h-5 w-5 shrink-0")).toHaveLength(0);
  });

  it("loads all paginated rows and moves to the last row", async () => {
    const loadAllRows = vi.fn();
    const mounted = mountComponent(DataGridPagination, {
      selectionSummary: null,
      selectionSummarySumText: "",
      loading: false,
      infiniteScrollEnabled: false,
      infiniteScrollAllLoaded: false,
      canLoadAllRows: true,
      pageSize: 100,
      customPageSizeInput: "",
      pageSizeMenuItems: [],
      exportMenuItems: [],
      currentPage: 1,
      canGoNextPage: true,
      canJumpLastPage: true,
      onLoadAllRows: loadAllRows,
    });
    const loadAllButton = findOne(mounted.root, (node) => node.props["aria-label"] === "grid.loadAllAndGoToLastRow");

    expect(loadAllButton.props.disabled).toBe(false);
    dispatch(loadAllButton, "click");
    expect(loadAllRows).toHaveBeenCalledOnce();

    await mounted.setProps({ loading: true });
    expect(findOne(mounted.root, (node) => node.props["aria-label"] === "grid.loadAllAndGoToLastRow").props.disabled).toBe(true);
    await mounted.setProps({ loading: false, canLoadAllRows: false });
    expect(findOne(mounted.root, (node) => node.props["aria-label"] === "grid.loadAllAndGoToLastRow").props.disabled).toBe(true);
  });

  it("gates the bottom export menu based on canExport", async () => {
    const mounted = mountComponent(DataGridPagination, {
      selectionSummary: null,
      selectionSummarySumText: "",
      selectionSummaryAverageText: "",
      selectionSummaryMedianText: "",
      loading: false,
      infiniteScrollEnabled: false,
      infiniteScrollAllLoaded: false,
      pageSize: 100,
      customPageSizeInput: "",
      pageSizeMenuItems: [],
      exportMenuItems: [{ value: "csv", label: "CSV" }],
      currentPage: 1,
      canGoNextPage: false,
      canJumpLastPage: false,
      canExport: true,
    });

    const findExportMenu = () => findAll(mounted.root, (node) => node.props["aria-label"] === "grid.export");
    expect(findExportMenu()).toHaveLength(1);

    await mounted.setProps({ canExport: false });
    expect(findExportMenu()).toHaveLength(0);

    await mounted.setProps({ canExport: true });
    expect(findExportMenu()).toHaveLength(1);
  });

  it("renders export menu by default when canExport is not specified", () => {
    const mounted = mountComponent(DataGridPagination, {
      selectionSummary: null,
      selectionSummarySumText: "",
      selectionSummaryAverageText: "",
      selectionSummaryMedianText: "",
      loading: false,
      infiniteScrollEnabled: false,
      infiniteScrollAllLoaded: false,
      pageSize: 100,
      customPageSizeInput: "",
      pageSizeMenuItems: [],
      exportMenuItems: [{ value: "csv", label: "CSV" }],
      currentPage: 1,
      canGoNextPage: false,
      canJumpLastPage: false,
    });

    const exportMenus = findAll(mounted.root, (node) => node.props["aria-label"] === "grid.export");
    expect(exportMenus).toHaveLength(1);
  });

  it("keeps metric selection separate from full-width copy rows", () => {
    const copySelectionSummary = vi.fn();
    const mounted = mountComponent(DataGridPagination, {
      selectionSummary: { cellCount: 4, rowCount: 2 },
      selectionSummarySumText: "10",
      selectionSummaryAverageText: "2.5",
      selectionSummaryMedianText: "2.5",
      selectionSummaryMinText: "1",
      selectionSummaryMaxText: "4",
      selectionSummaryCount: 4,
      selectionSummaryDistinctCount: 3,
      loading: false,
      infiniteScrollEnabled: false,
      infiniteScrollAllLoaded: false,
      pageSize: 100,
      customPageSizeInput: "",
      pageSizeMenuItems: [],
      exportMenuItems: [],
      currentPage: 1,
      canGoNextPage: false,
      canJumpLastPage: false,
      onCopySelectionSummary: copySelectionSummary,
    });

    const sum = findOne(mounted.root, (node) => node.props["data-selection-summary-sum"] === "");
    const average = findOne(mounted.root, (node) => node.props["data-selection-summary-average"] === "");
    // Native buttons provide tab focus plus Enter/Space activation without recreating
    // the complete button interaction model on a clickable text span.
    expect(sum.type).toBe("button");
    expect(average.type).toBe("button");
    expect(sum.props.title).toBe("grid.copyValue: grid.selectionStatisticsSum: 10");
    expect(hostText(sum)).toContain("grid.copyValue");

    const expectedValues = { sum: "10", average: "2.5", median: "2.5", min: "1", max: "4", count: "4", distinct: "3", cells: "4", rows: "2" };
    for (const [key, value] of Object.entries(expectedValues)) {
      const row = findOne(mounted.root, (node) => node.props["data-selection-summary-copy"] === key);
      expect(row.type).toBe("button");
      dispatch(row, "click");
      expect(copySelectionSummary).toHaveBeenLastCalledWith(value);
    }
    expect(copySelectionSummary).toHaveBeenCalledTimes(9);
    expect(findAll(mounted.root, (node) => node.props.type === "radio")).toHaveLength(0);
    const displaySelect = findOne(mounted.root, (node) => node.props["data-selection-summary-display-control"] === "");
    expect(findAll(mounted.root, (node) => node.type === "select")).toHaveLength(0);
    displaySelect.props["onUpdate:modelValue"]("sum");
    expect(copySelectionSummary).toHaveBeenCalledTimes(9);
  });

  it("caps the chosen aggregate width and keeps full values readable in the popover (#13468)", () => {
    const longValue = "2026102710000008194";
    const mounted = mountComponent(DataGridPagination, {
      selectionSummary: { cellCount: 1, rowCount: 1 },
      selectionSummarySumText: longValue,
      selectionSummaryAverageText: longValue,
      selectionSummaryMedianText: longValue,
      selectionSummaryMinText: longValue,
      selectionSummaryMaxText: longValue,
      selectionSummaryCount: 1,
      selectionSummaryDistinctCount: 1,
      loading: false,
      infiniteScrollEnabled: false,
      infiniteScrollAllLoaded: false,
      canLoadAllRows: true,
      pageSize: 100,
      customPageSizeInput: "",
      pageSizeMenuItems: [],
      exportMenuItems: [],
      currentPage: 1,
      canGoNextPage: true,
      canJumpLastPage: true,
    });

    const trigger = findOne(mounted.root, (node) => node.props["data-selection-summary-trigger"] === "");
    expect(hostText(trigger)).toBe(`grid.selectionStatisticsSum: ${longValue}`);
    expect(hostText(trigger)).not.toContain("grid.selectionStatisticsAverage");
    expect(trigger.props.title).toContain(longValue);
    expect(trigger.props["aria-label"]).toBe("grid.selectionStatistics");

    const details = findOne(mounted.root, (node) => node.props["data-selection-summary-details"] === "");
    expect(details.props.side).toBe("top");
    expect(findAll(details, (node) => node.type === "dt")).toHaveLength(9);
    expect(findAll(details, (node) => node.type === "dd")).toHaveLength(9);
    const aggregates = ["sum", "average", "median", "min", "max"].map((key) => findOne(details, (node) => node.props[`data-selection-summary-${key}`] === ""));
    for (const aggregate of aggregates) {
      expect(hostText(aggregate)).toContain(longValue);
    }

    const loadAll = findOne(mounted.root, (node) => node.props["aria-label"] === "grid.loadAllAndGoToLastRow");
    expect(loadAll.props.disabled).toBe(false);
  });

  it("keeps the aggregate values non-copyable while the selection drag is pending", () => {
    const copySelectionSummary = vi.fn();
    const mounted = mountComponent(DataGridPagination, {
      selectionSummary: { cellCount: 4, rowCount: 2 },
      selectionSummarySumText: "…",
      selectionSummaryAverageText: "…",
      selectionSummaryMedianText: "…",
      selectionSummaryPending: true,
      loading: false,
      infiniteScrollEnabled: false,
      infiniteScrollAllLoaded: false,
      pageSize: 100,
      customPageSizeInput: "",
      pageSizeMenuItems: [],
      exportMenuItems: [],
      currentPage: 1,
      canGoNextPage: false,
      canJumpLastPage: false,
      onCopySelectionSummary: copySelectionSummary,
    });

    const sum = findOne(mounted.root, (node) => node.props["data-selection-summary-sum"] === "");
    // Pending aggregate placeholders retain their layout but expose no copy action.
    expect(sum.props.title).toBeUndefined();
    expect(sum.props.disabled).toBe(true);
    const count = findOne(mounted.root, (node) => node.props["data-selection-summary-value"] === "count");
    const distinct = findOne(mounted.root, (node) => node.props["data-selection-summary-value"] === "distinct");
    expect(hostText(count)).toBe("…");
    expect(hostText(distinct)).toBe("…");

    dispatch(sum, "click");
    expect(copySelectionSummary).not.toHaveBeenCalled();
  });
});

describe("DataGridColumnHeader", () => {
  it("uses a compact formatter marker with an accessible explanation", () => {
    const mounted = mountComponent(DataGridColumnHeader, {
      name: "created_at",
      actualColumnIndex: 0,
      visibleColumnIndex: 0,
      formatterActive: true,
      formatterLabel: "Formatted display is active",
      copyColumnNameLabel: "copy",
      columnNameLabel: "name",
      columnTypeLabel: "type",
      columnCommentLabel: "comment",
    });
    const indicator = findOne(mounted.root, (node) => node.props["data-column-formatter-indicator"] === "");
    const trigger = findOne(mounted.root, (node) => node.props["data-column-tooltip-trigger"] === "");

    expect(hostText(indicator)).toBe("F");
    expect(String(indicator.props.class)).toContain("h-4 w-4");
    expect(indicator.props.title).toBe("Formatted display is active");
    expect(indicator.props["aria-label"]).toBe("Formatted display is active");
    expect(indicator.parent).not.toBe(trigger);
  });

  it("limits the metadata tooltip trigger to the column text block", () => {
    const mounted = mountComponent(DataGridColumnHeader, {
      name: "status",
      actualColumnIndex: 0,
      visibleColumnIndex: 0,
      copyColumnNameLabel: "copy",
      columnNameLabel: "name",
      columnTypeLabel: "type",
      columnCommentLabel: "comment",
    });
    const tooltip = findOne(mounted.root, (node) => node.props["data-stub"] === "LightTooltip");
    const trigger = findOne(mounted.root, (node) => node.props["data-column-tooltip-trigger"] === "");
    const actions = findOne(mounted.root, (node) => node.props["data-column-header-actions"] === "");
    const resizeHandle = findOne(mounted.root, (node) => node.props["data-column-resize-handle"] === "");

    expect(trigger.parent).toBe(tooltip);
    expect(actions.parent).not.toBe(tooltip);
    expect(resizeHandle.parent).not.toBe(tooltip);
  });

  it("renders the metadata tooltip type value with the softened type palette", () => {
    const mounted = mountComponent(DataGridColumnHeader, {
      name: "title",
      actualColumnIndex: 0,
      visibleColumnIndex: 0,
      showTypeLine: true,
      columnType: "varchar(255)",
      typeClass: "data-grid-type-string",
      copyColumnNameLabel: "copy",
      columnNameLabel: "name",
      columnTypeLabel: "type",
      columnCommentLabel: "comment",
    });
    // The vivid 300-level dark-mode type palette is tuned for grid cells and
    // glares on the popover surface. The tooltip container re-defines the type
    // CSS variables with softer 400-level values while keeping the per-kind hue.
    const tooltipContent = findOne(mounted.root, (node) => String(node.props?.class ?? "").includes("dbx-column-info-tooltip"));
    expect(tooltipContent).toBeDefined();
    const tooltipType = findOne(mounted.root, (node) => hostText(node) === "varchar(255)" && node.props["data-grid-header-type-line"] === undefined);
    expect(String(tooltipType.props.class ?? "")).toContain("data-grid-type-string");
    const headerTypeLine = findOne(mounted.root, (node) => hostText(node) === "varchar(255)" && node.props["data-grid-header-type-line"] === "");
    expect(String(headerTypeLine.props.class)).toContain("data-grid-type-string");
  });

  it("cancels resize-handle clicks without leaking header click events", () => {
    const click = vi.fn();
    const clickCapture = vi.fn();
    const resizeStart = vi.fn();
    const autoFit = vi.fn();
    const mounted = mountComponent(DataGridColumnHeader, {
      name: "id",
      actualColumnIndex: 0,
      visibleColumnIndex: 0,
      dark: true,
      copyColumnNameLabel: "copy",
      columnNameLabel: "name",
      columnTypeLabel: "type",
      columnCommentLabel: "comment",
      onClick: click,
      onClickCapture: clickCapture,
      onResizeStart: resizeStart,
      onAutoFit: autoFit,
    });
    const handle = findOne(mounted.root, (node) => node.props["data-column-resize-handle"] === "");
    const header = findOne(mounted.root, (node) => node.props["data-grid-column-index"] === 0);
    expect(String(header.props.class)).toContain("data-grid-header-cell--dark");

    const down = dispatch(handle, "mousedown");
    expect(down.propagationStopped).toBe(true);
    expect(resizeStart).toHaveBeenCalledOnce();
    const handleClick = dispatch(handle, "click");
    expect(handleClick.propagationStopped).toBe(true);
    expect(handleClick.defaultPrevented).toBe(true);
    expect(click).not.toHaveBeenCalled();
    expect(clickCapture).not.toHaveBeenCalled();
    dispatch(handle, "dblclick");
    expect(autoFit).toHaveBeenCalledOnce();
  });

  it("reserves space for configured type and comment lines without values", () => {
    const headerProps = {
      showTypeLine: true,
      showCommentLine: true,
      copyColumnNameLabel: "copy",
      columnNameLabel: "name",
      columnTypeLabel: "type",
      columnCommentLabel: "comment",
      columnSourceLabel: "source",
      columnIndexLabel: "index",
      columnPrimaryIndexLabel: "primary",
      columnUniqueIndexLabel: "unique",
      columnRegularIndexLabel: "regular",
    };
    const empty = mountComponent(DataGridColumnHeader, {
      ...headerProps,
      name: "id",
      actualColumnIndex: 0,
      visibleColumnIndex: 0,
    });
    const emptyType = findOne(empty.root, (node) => node.props["data-grid-header-type-line"] === "");
    const emptyComment = findOne(empty.root, (node) => node.props["data-grid-header-comment-line"] === "");

    expect(hostText(emptyType)).toBe("\u00a0");
    expect(String(emptyType.props.class)).toContain("invisible");
    expect(emptyType.props["aria-hidden"]).toBe(true);
    expect(emptyType.props.title).toBeUndefined();
    expect(hostText(emptyComment)).toBe("\u00a0");
    expect(String(emptyComment.props.class)).toContain("invisible");
    expect(emptyComment.props["aria-hidden"]).toBe(true);
    expect(emptyComment.props.title).toBeUndefined();

    const populated = mountComponent(DataGridColumnHeader, {
      ...headerProps,
      name: "status",
      actualColumnIndex: 1,
      visibleColumnIndex: 1,
      columnType: "varchar",
      columnComment: "Current status",
    });
    const populatedType = findOne(populated.root, (node) => node.props["data-grid-header-type-line"] === "");
    const populatedComment = findOne(populated.root, (node) => node.props["data-grid-header-comment-line"] === "");

    expect(String(populatedType.props.class)).not.toContain("invisible");
    expect(hostText(populatedType)).toBe("varchar");
    expect(populatedType.props.title).toBe("varchar");
    expect(String(populatedComment.props.class)).not.toContain("invisible");
    expect(hostText(populatedComment)).toBe("Current status");
    expect(populatedComment.props.title).toBe("Current status");
  });

  it("omits optional header lines when both display settings are off", () => {
    const mounted = mountComponent(DataGridColumnHeader, {
      name: "id",
      actualColumnIndex: 0,
      visibleColumnIndex: 0,
      columnType: "number",
      columnComment: "Identifier",
      copyColumnNameLabel: "copy",
      columnNameLabel: "name",
      columnTypeLabel: "type",
      columnCommentLabel: "comment",
    });

    expect(findAll(mounted.root, (node) => node.props["data-grid-header-type-line"] === "")).toHaveLength(0);
    expect(findAll(mounted.root, (node) => node.props["data-grid-header-comment-line"] === "")).toHaveLength(0);
  });

  it("shows column nullability in the header tooltip without an inline badge", () => {
    const baseProps = {
      name: "nickname",
      actualColumnIndex: 1,
      visibleColumnIndex: 1,
      copyColumnNameLabel: "copy",
      columnNameLabel: "name",
      columnTypeLabel: "type",
      columnCommentLabel: "comment",
      nullableLabel: "nullable",
      yesLabel: "yes",
      noLabel: "no",
      columnIndexLabel: "index",
      columnPrimaryIndexLabel: "primary",
      columnUniqueIndexLabel: "unique",
      columnRegularIndexLabel: "regular",
    };
    const nullable = mountComponent(DataGridColumnHeader, { ...baseProps, columnNullability: "nullable" });
    const required = mountComponent(DataGridColumnHeader, { ...baseProps, columnNullability: "required" });

    expect(findAll(nullable.root, (node) => node.props["data-grid-header-nullable"] === "")).toHaveLength(0);
    expect(findAll(required.root, (node) => node.props["data-grid-header-nullable"] === "")).toHaveLength(0);
    expect(hostText(nullable.root)).toContain("nullableyes");
    expect(hostText(required.root)).toContain("nullableno");
  });
});

describe("DataGridFilterBuilder", () => {
  it.each(["popover", "panel", "text"])("offers apply-only for disabled rules in the %s layout only when enabled", async (layout) => {
    const applyOnly = vi.fn();
    const mounted = mountComponent(DataGridFilterBuilder, {
      rules: [{ id: "r1", columnName: "id", mode: "equals", rawValue: "7", rawEndValue: "", conjunction: "AND", disabled: true }],
      columns: ["id"],
      filteredColumns: ["id"],
      modeOptions: [{ value: "equals", labelKey: "equals" }],
      columnSearch: "",
      layout,
      onApplyOnly: applyOnly,
    });
    const buttons = () => findAll(mounted.root, (node) => node.props["aria-label"] === "grid.filterBuilderApplyOnly");
    expect(buttons()).toHaveLength(0);
    await mounted.setProps({ showApplyOnly: true });
    expect(buttons()).toHaveLength(1);
    expect(buttons()[0].props.disabled).toBeFalsy();
    dispatch(buttons()[0], "click");
    expect(applyOnly).toHaveBeenCalledWith("r1");
    await mounted.setProps({ applyOnlyBusy: true });
    expect(buttons()[0].props.disabled).toBe(true);
    await mounted.setProps({ applyOnlyBusy: false });
    expect(buttons()[0].props.disabled).toBeFalsy();
    dispatch(buttons()[0], "click");
    expect(applyOnly).toHaveBeenCalledTimes(2);
    await mounted.setProps({ disabled: true });
    expect(buttons()[0].props.disabled).toBe(true);
  });

  // #16039: a disabled rule's value editors used to be `disabled`, so clicking
  // them could not move focus and typing kept landing in the grid's active cell
  // editor below, silently editing query results. They must stay focusable but
  // readonly instead, and their Enter shortcuts must stay inert.
  it.each(["popover", "panel", "text"])("keeps a disabled rule's value editor focusable but inert (%s layout)", async (layout) => {
    const apply = vi.fn();
    const mounted = mountComponent(DataGridFilterBuilder, {
      rules: [
        { id: "off", columnName: "id", mode: "equals", rawValue: "7", rawEndValue: "", conjunction: "AND", disabled: true },
        { id: "on", columnName: "id", mode: "equals", rawValue: "8", rawEndValue: "", conjunction: "AND" },
      ],
      columns: ["id"],
      filteredColumns: ["id"],
      modeOptions: [{ value: "equals", labelKey: "equals" }],
      columnSearch: "",
      layout,
      onApply: apply,
    });
    // DOM order follows the rules array: the disabled rule is rendered first.
    const editors = () => findAll(mounted.root, (node) => node.props["data-filter-value-editor"] === "");
    const offEditor = editors()[0];
    const onEditor = editors()[1];

    expect(offEditor.props.readonly).toBe(true);
    expect(offEditor.props.disabled).toBeFalsy();
    expect(offEditor.props["aria-disabled"]).toBe(true);
    expect(onEditor.props.readonly).toBeFalsy();

    dispatch(offEditor, "keydown", { key: "Enter" });
    expect(apply).not.toHaveBeenCalled();
    dispatch(onEditor, "keydown", { key: "Enter" });
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it("keeps the disabled list editor a readonly textarea (panel layout)", async () => {
    const apply = vi.fn();
    const mounted = mountComponent(DataGridFilterBuilder, {
      rules: [{ id: "off", columnName: "id", mode: "in", rawValue: "1, 2", rawEndValue: "", conjunction: "AND", disabled: true }],
      columns: ["id"],
      filteredColumns: ["id"],
      modeOptions: [{ value: "in", labelKey: "in" }],
      columnSearch: "",
      layout: "panel",
      onApply: apply,
    });
    const textarea = findOne(mounted.root, (node) => node.type === "textarea");

    expect(textarea.props.readonly).toBe(true);
    expect(textarea.props.disabled).toBeFalsy();
    expect(textarea.props["aria-disabled"]).toBe(true);
    dispatch(textarea, "keydown", { key: "Enter", ctrlKey: true });
    expect(apply).not.toHaveBeenCalled();
    dispatch(textarea, "keydown", { key: "Enter", metaKey: true });
    expect(apply).not.toHaveBeenCalled();
  });

  it("labels panel rule actions and allows removing the final rule", async () => {
    const updateRule = vi.fn();
    const remove = vi.fn();
    const mounted = mountComponent(DataGridFilterBuilder, {
      rules: [{ id: "r1", columnName: "id", mode: "equals", rawValue: "7", rawEndValue: "", conjunction: "AND" }],
      columns: ["id"],
      filteredColumns: ["id"],
      modeOptions: [{ value: "equals", labelKey: "equals" }],
      columnSearch: "",
      layout: "panel",
      showApplyOnly: true,
      onUpdateRule: updateRule,
      onRemove: remove,
    });

    const tooltips = () => findAll(mounted.root, (node) => node.props["data-stub"] === "LightTooltip");
    const tooltipTexts = () => tooltips().map((node) => node.props.text);
    const applyOnlyButton = findOne(mounted.root, (node) => node.props["aria-label"] === "grid.filterBuilderApplyOnly");
    const toggleButton = findOne(mounted.root, (node) => node.props["aria-label"] === "grid.filterBuilderDisableRule");
    const removeButton = findOne(mounted.root, (node) => node.props["aria-label"] === "common.remove");

    expect(tooltipTexts()).toEqual(["grid.filterBuilderApplyOnly", "grid.filterBuilderDisableRule", "common.remove"]);
    expect(tooltips().every((tooltip) => tooltip.props.side === "top")).toBe(true);
    expect(removeButton.props.disabled).toBeFalsy();
    dispatch(toggleButton, "click");
    dispatch(removeButton, "click");
    expect(updateRule).toHaveBeenCalledWith("r1", { disabled: true });
    expect(remove).toHaveBeenCalledWith("r1");

    await mounted.setProps({ rules: [{ id: "r1", columnName: "id", mode: "equals", rawValue: "7", rawEndValue: "", conjunction: "AND", disabled: true }] });
    expect(findOne(mounted.root, (node) => node.props["aria-label"] === "grid.filterBuilderEnableRule")).toBeTruthy();
    expect(tooltipTexts()).toEqual(["grid.filterBuilderApplyOnly", "grid.filterBuilderEnableRule", "common.remove"]);
    expect(applyOnlyButton.props["aria-label"]).toBe("grid.filterBuilderApplyOnly");
  });

  it("renders a compact text rule without framed form controls", async () => {
    const updateRule = vi.fn();
    const add = vi.fn();
    const mounted = mountComponent(DataGridFilterBuilder, {
      rules: [{ id: "r1", columnName: "account_id", mode: "equals", rawValue: "7", rawEndValue: "", conjunction: "AND" }],
      columns: ["account_id"],
      filteredColumns: ["account_id"],
      modeOptions: [{ value: "equals", labelKey: "equals" }],
      columnSearch: "",
      layout: "text",
      showHeader: false,
      showFooter: false,
      onUpdateRule: updateRule,
      onAdd: add,
    });
    const ruleGrid = findOne(mounted.root, (node) => String(node.props.class).includes("grid-cols-[18px_22px_var(--filter-builder-column-width)_92px_minmax(140px,1fr)_auto]"));
    const enabledCheckbox = findOne(mounted.root, (node) => node.props.role === "checkbox");
    const triggers = findAll(mounted.root, (node) => node.props["data-stub"] === "SelectTrigger");
    const valueEditor = findOne(mounted.root, (node) => node.props["data-filter-value-editor"] === "");
    const addButton = findOne(mounted.root, (node) => node.props["aria-label"] === "grid.filterBuilderAddRule");

    expect(enabledCheckbox.props["aria-checked"]).toBe(true);
    expect(triggers.every((trigger) => String(trigger.props.class).includes("border-0"))).toBe(true);
    expect(valueEditor.props.placeholder).toBe("grid.filterBuilderTextValue");
    expect(String(ruleGrid.props.class)).toContain("border-b");

    dispatch(enabledCheckbox, "click");
    dispatch(addButton, "click");
    dispatch(valueEditor, "keydown", { key: "Enter", shiftKey: true });
    await mounted.setProps({
      rules: [
        { id: "r1", columnName: "account_id", mode: "equals", rawValue: "7", rawEndValue: "", conjunction: "AND" },
        { id: "r2", columnName: "", mode: "equals", rawValue: "", rawEndValue: "", conjunction: "AND" },
      ],
    });
    await nextTick();

    expect(updateRule).toHaveBeenCalledWith("r1", { disabled: true });
    expect(add).toHaveBeenCalledTimes(2);
    expect(findAll(mounted.root, (node) => node.props["data-stub"] === "Select")[2].props.open).toBe(false);
    const ruleItems = findAll(mounted.root, (node) => node.props["data-filter-rule-item"] === "");
    const conjunction = findOne(mounted.root, (node) => node.props["data-filter-conjunction"] === "");
    expect(ruleItems).toHaveLength(2);
    expect(ruleItems[1].props["data-connected"]).toBe("");
    expect(hostText(conjunction)).toBe("AND");
    dispatch(conjunction, "click");
    expect(updateRule).toHaveBeenCalledWith("r2", { conjunction: "OR" });
  });

  it("opens the first empty rule column search on request", async () => {
    const mounted = mountComponent(DataGridFilterBuilder, {
      rules: [{ id: "r1", columnName: "", mode: "equals", rawValue: "", rawEndValue: "", conjunction: "AND" }],
      columns: ["id"],
      filteredColumns: ["id"],
      modeOptions: [{ value: "equals", labelKey: "equals" }],
      columnSearch: "",
    });

    await mounted.exposed.value.openFirstEmptyRuleColumnSearch();

    const columnSelect = findAll(mounted.root, (node) => node.props["data-stub"] === "Select")[0];
    expect(columnSelect.props.open).toBe(true);
  });

  it("keeps selected columns and values readable without stretching the controls", () => {
    const mounted = mountComponent(DataGridFilterBuilder, {
      rules: [{ id: "r1", columnName: "appointmentStatusWithAnExceptionallyLongName", mode: "equals", rawValue: "", rawEndValue: "", conjunction: "AND" }],
      columns: ["appointmentStatusWithAnExceptionallyLongName", "name"],
      filteredColumns: ["name"],
      modeOptions: [{ value: "equals", labelKey: "equals" }],
      columnSearch: "",
    });
    const selects = findAll(mounted.root, (node) => node.props["data-stub"] === "Select");
    const selectContents = findAll(mounted.root, (node) => node.props["data-stub"] === "SelectContent");
    const triggers = findAll(mounted.root, (node) => node.props["data-stub"] === "SelectTrigger");
    const selectValues = findAll(mounted.root, (node) => node.props["data-stub"] === "SelectValue");
    const items = findAll(mounted.root, (node) => node.props["data-stub"] === "SelectItem");
    const filterBuilder = findOne(mounted.root, (node) => String(node.props.class).includes("w-fit max-w-full"));
    const ruleGrid = findOne(mounted.root, (node) => String(node.props.class).includes("grid-cols-[18px_var(--filter-builder-column-width)_92px_var(--filter-builder-value-width)_auto]"));
    const searchInput = findOne(mounted.root, (node) => node.type === "input" && node.props.placeholder === "grid.filterBuilderSearchColumns");
    const columnSearch = findOne(mounted.root, (node) => node.props["data-filter-column-search"] === "");
    const valueEditor = findOne(mounted.root, (node) => node.props["data-filter-value-editor"] === "");

    expect(selects).toHaveLength(2);
    expect(selects[0].props["onUpdate:open"]).toEqual(expect.any(Function));
    expect(selects[0].props["onUpdate:modelValue"]).toEqual(expect.any(Function));
    expect(selectContents[0].props.onCloseAutoFocus).toEqual(expect.any(Function));
    expect(triggers).toHaveLength(2);
    expect(hostText(selectValues[0])).toBe("appointmentStatusWithAnExceptionallyLongName");
    expect(items).toHaveLength(2);
    expect(items.every((item) => String(item.props.class).includes("rounded-none"))).toBe(true);
    expect(searchInput.props.placeholder).toBe("grid.filterBuilderSearchColumns");
    expect(searchInput.props["aria-label"]).toBe("grid.filterBuilderSearchColumns");
    expect(String(columnSearch.props.class)).toContain("border-b");
    expect(valueEditor.props.placeholder).toBe("grid.filterBuilderValue");
    expect(filterBuilder.props.style).toEqual({ "--filter-builder-column-width": "178px", "--filter-builder-value-width": "178px" });
    expect(String(ruleGrid.props.class)).toContain("grid-cols-[18px_var(--filter-builder-column-width)_92px_var(--filter-builder-value-width)_auto]");
    expect(String(ruleGrid.props.class)).toContain("justify-start");
    for (const trigger of triggers) {
      expect(String(trigger.props.class)).toContain("w-full");
      expect(String(trigger.props.class)).toContain("overflow-hidden");
      expect(String(trigger.props.class)).toContain("[&_[data-slot=select-value]]:min-w-0");
      expect(String(trigger.props.class)).toContain("[&_[data-slot=select-value]]:truncate");
    }
  });

  it("sizes the column control from the longest available column", () => {
    const mounted = mountComponent(DataGridFilterBuilder, {
      rules: [{ id: "r1", columnName: "id", mode: "equals", rawValue: "", rawEndValue: "", conjunction: "AND" }],
      columns: ["id", "name"],
      filteredColumns: ["id", "name"],
      modeOptions: [{ value: "equals", labelKey: "equals" }],
      columnSearch: "",
    });
    const filterBuilder = findOne(mounted.root, (node) => String(node.props.class).includes("w-fit max-w-full"));

    expect(filterBuilder.props.style).toEqual({ "--filter-builder-column-width": "88px", "--filter-builder-value-width": "178px" });
  });

  it("renders reorder handles and supports keyboard condition moves", () => {
    const move = vi.fn();
    const mounted = mountComponent(DataGridFilterBuilder, {
      rules: [
        { id: "r1", columnName: "id", mode: "equals", rawValue: "1", rawEndValue: "", conjunction: "AND" },
        { id: "r2", columnName: "name", mode: "equals", rawValue: "Alice", rawEndValue: "", conjunction: "AND", disabled: true },
      ],
      columns: ["id", "name"],
      filteredColumns: ["id", "name"],
      modeOptions: [{ value: "equals", labelKey: "equals" }],
      columnSearch: "",
      onMove: move,
    });
    const handles = findAll(mounted.root, (node) => node.props["data-filter-drag-handle"] === "");

    expect(handles).toHaveLength(2);
    expect(handles.every((handle) => handle.props.draggable === undefined)).toBe(true);
    expect(handles.every((handle) => typeof handle.props.onPointerdown === "function")).toBe(true);
    expect(handles.every((handle) => String(handle.props.class).includes("touch-none"))).toBe(true);
    expect(handles[0].props["aria-label"]).toBe("grid.filterBuilderReorderRule");
    const arrowDown = dispatch(handles[0], "keydown", { key: "ArrowDown" });
    expect(arrowDown.defaultPrevented).toBe(true);
    expect(move).toHaveBeenCalledWith("r1", 1);
    dispatch(handles[1], "keydown", { key: "ArrowUp" });
    expect(move).toHaveBeenLastCalledWith("r2", 0);
  });

  it("keeps search focus while navigating and selecting filtered columns", async () => {
    const onUpdateRule = vi.fn();
    const onAdd = vi.fn();
    const mounted = mountComponent(DataGridFilterBuilder, {
      rules: [{ id: "r1", columnName: "", mode: "equals", rawValue: "", rawEndValue: "", conjunction: "AND" }],
      columns: ["id", "image_size_bytes"],
      filteredColumns: ["id", "image_size_bytes"],
      modeOptions: [{ value: "equals", labelKey: "equals" }],
      columnSearch: "",
      onUpdateRule,
      onAdd,
    });
    const columnSelect = findAll(mounted.root, (node) => node.props["data-stub"] === "Select")[0];
    const searchInput = findOne(mounted.root, (node) => node.type === "input" && node.props.placeholder === "grid.filterBuilderSearchColumns");

    columnSelect.props["onUpdate:open"](true);
    await nextTick();

    let columnItems = findAll(mounted.root, (node) => node.props["data-stub"] === "SelectItem").slice(0, 2);
    expect(columnItems[0].props["data-filter-active"]).toBe("");
    const imeKeyCodeEnter = dispatch(searchInput, "keydown", { key: "Enter", keyCode: 229 });
    expect(imeKeyCodeEnter.defaultPrevented).toBe(false);
    expect(imeKeyCodeEnter.propagationStopped).toBe(true);
    dispatch(searchInput, "compositionstart");
    dispatch(searchInput, "compositionend");
    const imeCompositionEndEnter = dispatch(searchInput, "keydown", { key: "Enter", keyCode: 13 });
    expect(imeCompositionEndEnter.defaultPrevented).toBe(false);
    expect(imeCompositionEndEnter.propagationStopped).toBe(true);
    expect(onUpdateRule).not.toHaveBeenCalled();
    expect(dispatch(searchInput, "keydown", { key: "a" }).propagationStopped).toBe(true);
    expect(dispatch(searchInput, "keydown", { key: "Backspace" }).propagationStopped).toBe(true);

    const arrowDown = dispatch(searchInput, "keydown", { key: "ArrowDown" });
    expect(arrowDown.defaultPrevented).toBe(true);
    expect(arrowDown.propagationStopped).toBe(true);
    await nextTick();
    columnItems = findAll(mounted.root, (node) => node.props["data-stub"] === "SelectItem").slice(0, 2);
    expect(columnItems[1].props["data-filter-active"]).toBe("");

    const leftInput = { value: "image_", selectionStart: 4, selectionEnd: 4, setSelectionRange: vi.fn() };
    const leftArrow = dispatch(searchInput, "keydown", { key: "ArrowLeft", currentTarget: leftInput });
    expect(leftArrow.defaultPrevented).toBe(true);
    expect(leftArrow.propagationStopped).toBe(true);
    expect(leftInput.setSelectionRange).toHaveBeenCalledWith(3, 3);

    const rightInput = { value: "image_", selectionStart: 1, selectionEnd: 4, setSelectionRange: vi.fn() };
    const rightArrow = dispatch(searchInput, "keydown", { key: "ArrowRight", currentTarget: rightInput });
    expect(rightArrow.defaultPrevented).toBe(true);
    expect(rightArrow.propagationStopped).toBe(true);
    expect(rightInput.setSelectionRange).toHaveBeenCalledWith(4, 4);

    const enter = dispatch(searchInput, "keydown", { key: "Enter" });
    expect(enter.defaultPrevented).toBe(true);
    expect(enter.propagationStopped).toBe(true);
    expect(onUpdateRule).toHaveBeenCalledWith("r1", { columnName: "image_size_bytes" });
    expect(onAdd).not.toHaveBeenCalled();
    expect(dispatch(searchInput, "keydown", { key: "Process", isComposing: true }).propagationStopped).toBe(true);
  });

  it("adds another rule after selecting a column with shift-enter", async () => {
    const onUpdateRule = vi.fn();
    const secondRule = { id: "r2", columnName: "id", mode: "equals" as const, rawValue: "", rawEndValue: "", conjunction: "AND" as const };
    let mounted: ReturnType<typeof mountComponent>;
    const onAdd = vi.fn(() => {
      void mounted.setProps({ rules: [{ id: "r1", columnName: "", mode: "equals", rawValue: "", rawEndValue: "", conjunction: "AND" }, secondRule] });
    });
    mounted = mountComponent(DataGridFilterBuilder, {
      rules: [{ id: "r1", columnName: "", mode: "equals", rawValue: "", rawEndValue: "", conjunction: "AND" }],
      columns: ["id"],
      filteredColumns: ["id"],
      modeOptions: [{ value: "equals", labelKey: "equals" }],
      columnSearch: "",
      onUpdateRule,
      onAdd,
    });
    const columnSelect = findAll(mounted.root, (node) => node.props["data-stub"] === "Select")[0];
    const searchInput = findOne(mounted.root, (node) => node.type === "input" && node.props.placeholder === "grid.filterBuilderSearchColumns");

    columnSelect.props["onUpdate:open"](true);
    await nextTick();
    const shiftEnter = dispatch(searchInput, "keydown", { key: "Enter", shiftKey: true });

    expect(shiftEnter.defaultPrevented).toBe(true);
    expect(shiftEnter.propagationStopped).toBe(true);
    expect(onUpdateRule).toHaveBeenCalledWith("r1", { columnName: "id" });
    expect(onAdd).toHaveBeenCalledOnce();
    await nextTick();
    const columnSelects = findAll(mounted.root, (node) => node.props["data-stub"] === "Select").filter((_node, index) => index % 2 === 0);
    const firstSelectContent = findAll(mounted.root, (node) => node.props["data-stub"] === "SelectContent")[0];
    const closeAutoFocus = dispatch(firstSelectContent, "closeAutoFocus");
    expect(closeAutoFocus.defaultPrevented).toBe(true);
    expect(columnSelects).toHaveLength(2);
    expect(columnSelects[0].props.open).toBe(false);
    expect(columnSelects[1].props.open).toBe(true);
  });

  it("shows the value editor shortcut hint from the second rule twice per day for up to three days and adds a rule on shift-enter", async () => {
    const onAdd = vi.fn();
    const onApply = vi.fn();
    const mountFilterBuilder = () =>
      mountComponent(DataGridFilterBuilder, {
        rules: [
          { id: "r1", columnName: "id", mode: "equals", rawValue: "1", rawEndValue: "", conjunction: "AND" },
          { id: "r2", columnName: "name", mode: "equals", rawValue: "n", rawEndValue: "", conjunction: "AND" },
        ],
        columns: ["id"],
        filteredColumns: ["id"],
        modeOptions: [{ value: "equals", labelKey: "equals" }],
        columnSearch: "",
        onAdd,
        onApply,
      });
    const mounted = mountFilterBuilder();
    const valueEditors = findAll(mounted.root, (node) => node.props["data-filter-value-editor"] === "");
    const valueEditor = valueEditors[0];
    const secondValueEditor = valueEditors[1];

    expect(hostText(mounted.root)).not.toContain("grid.filterBuilderValueShortcutHint");
    dispatch(valueEditor, "focus");
    await nextTick();
    expect(hostText(mounted.root)).not.toContain("grid.filterBuilderValueShortcutHint");

    dispatch(secondValueEditor, "focus");
    await nextTick();
    expect(hostText(mounted.root)).toContain("grid.filterBuilderValueShortcutHint");
    dispatch(secondValueEditor, "blur");
    await nextTick();
    expect(hostText(mounted.root)).not.toContain("grid.filterBuilderValueShortcutHint");
    expect(JSON.parse(localStorage.getItem("dbx-filter-builder-value-shortcut-hint-days") ?? "[]")).toEqual([{ date: localDateKey(), count: 1 }]);

    dispatch(secondValueEditor, "focus");
    await nextTick();
    expect(hostText(mounted.root)).toContain("grid.filterBuilderValueShortcutHint");
    expect(JSON.parse(localStorage.getItem("dbx-filter-builder-value-shortcut-hint-days") ?? "[]")).toEqual([{ date: localDateKey(), count: 2 }]);
    dispatch(secondValueEditor, "blur");
    dispatch(secondValueEditor, "focus");
    await nextTick();
    expect(hostText(mounted.root)).not.toContain("grid.filterBuilderValueShortcutHint");

    localStorage.setItem(
      "dbx-filter-builder-value-shortcut-hint-days",
      JSON.stringify([
        { date: "2026-01-01", count: 2 },
        { date: "2026-01-02", count: 2 },
      ]),
    );
    const thirdDayMounted = mountFilterBuilder();
    const thirdDaySecondValueEditor = findAll(thirdDayMounted.root, (node) => node.props["data-filter-value-editor"] === "")[1];
    dispatch(thirdDaySecondValueEditor, "focus");
    await nextTick();
    expect(hostText(thirdDayMounted.root)).toContain("grid.filterBuilderValueShortcutHint");
    expect(JSON.parse(localStorage.getItem("dbx-filter-builder-value-shortcut-hint-days") ?? "[]")).toHaveLength(3);

    localStorage.setItem(
      "dbx-filter-builder-value-shortcut-hint-days",
      JSON.stringify([
        { date: "2026-01-01", count: 2 },
        { date: "2026-01-02", count: 2 },
        { date: "2026-01-03", count: 2 },
      ]),
    );
    const exhaustedMounted = mountFilterBuilder();
    const exhaustedSecondValueEditor = findAll(exhaustedMounted.root, (node) => node.props["data-filter-value-editor"] === "")[1];
    dispatch(exhaustedSecondValueEditor, "focus");
    await nextTick();
    expect(hostText(exhaustedMounted.root)).not.toContain("grid.filterBuilderValueShortcutHint");

    const imeKeyCodeEnter = dispatch(secondValueEditor, "keydown", { key: "Enter", keyCode: 229 });
    expect(imeKeyCodeEnter.defaultPrevented).toBe(false);
    expect(imeKeyCodeEnter.propagationStopped).toBe(true);
    dispatch(secondValueEditor, "compositionstart");
    dispatch(secondValueEditor, "compositionend");
    const imeCompositionEndEnter = dispatch(secondValueEditor, "keydown", { key: "Enter", keyCode: 13 });
    expect(imeCompositionEndEnter.defaultPrevented).toBe(false);
    expect(imeCompositionEndEnter.propagationStopped).toBe(true);
    expect(onAdd).not.toHaveBeenCalled();
    expect(onApply).not.toHaveBeenCalled();

    const shiftEnter = dispatch(secondValueEditor, "keydown", { key: "Enter", shiftKey: true, repeat: false });
    expect(shiftEnter.defaultPrevented).toBe(true);
    expect(shiftEnter.propagationStopped).toBe(true);
    expect(onAdd).toHaveBeenCalledOnce();
    expect(onApply).not.toHaveBeenCalled();

    dispatch(secondValueEditor, "keydown", { key: "Enter", shiftKey: false });
    expect(onApply).toHaveBeenCalledOnce();
  });

  it("does not show the value editor shortcut hint for list value editors", async () => {
    const mounted = mountComponent(DataGridFilterBuilder, {
      rules: [
        { id: "r1", columnName: "id", mode: "equals", rawValue: "1", rawEndValue: "", conjunction: "AND" },
        { id: "r2", columnName: "name", mode: "in", rawValue: "n", rawEndValue: "", conjunction: "AND" },
      ],
      columns: ["id"],
      filteredColumns: ["id"],
      modeOptions: [
        { value: "equals", labelKey: "equals" },
        { value: "in", labelKey: "in" },
      ],
      columnSearch: "",
    });
    dispatch(
      findOne(mounted.root, (node) => node.type === "textarea"),
      "focus",
    );
    await nextTick();
    expect(hostText(mounted.root)).not.toContain("grid.filterBuilderValueShortcutHint");
  });
});

describe("DataGridSortBuilder", () => {
  const rules = [
    { id: "r1", columnName: "id", direction: "asc" as const },
    { id: "r2", columnName: "created_at", direction: "desc" as const, disabled: true },
  ];

  it("edits, reorders, disables, removes, adds, resets, and applies sort rules", () => {
    const add = vi.fn();
    const remove = vi.fn();
    const move = vi.fn();
    const updateRule = vi.fn();
    const applyOnly = vi.fn();
    const reset = vi.fn();
    const clear = vi.fn();
    const apply = vi.fn();
    const mounted = mountComponent(DataGridSortBuilder, {
      rules,
      columns: ["id", "created_at", "name"],
      onAdd: add,
      onRemove: remove,
      onMove: move,
      onUpdateRule: updateRule,
      onApplyOnly: applyOnly,
      onReset: reset,
      onClear: clear,
      onApply: apply,
    });

    const selects = findAll(mounted.root, (node) => node.props["data-stub"] === "Select");
    const updateColumn = selects[0]!.props["onUpdate:modelValue"];
    for (const callback of Array.isArray(updateColumn) ? updateColumn : [updateColumn]) callback("name");
    expect(updateRule).toHaveBeenCalledWith("r1", { columnName: "name" });

    dispatch(
      findOne(mounted.root, (node) => node.type === "button" && node.props["aria-label"] === "grid.sortBuilderReorderRule"),
      "keydown",
      { key: "ArrowDown" },
    );
    dispatch(
      findOne(mounted.root, (node) => node.type === "button" && node.props["aria-label"] === "grid.sortBuilderApplyOnly"),
      "click",
    );
    dispatch(
      findOne(mounted.root, (node) => node.type === "button" && node.props["aria-label"] === "grid.sortBuilderDisableRule"),
      "click",
    );
    dispatch(
      findOne(mounted.root, (node) => node.type === "button" && node.props["aria-label"] === "common.remove"),
      "click",
    );
    dispatch(
      findOne(mounted.root, (node) => node.type === "button" && hostText(node) === "grid.sortBuilderAddRule"),
      "click",
    );
    dispatch(
      findOne(mounted.root, (node) => node.type === "button" && hostText(node) === "grid.sortBuilderReset"),
      "click",
    );
    dispatch(
      findOne(mounted.root, (node) => node.type === "button" && hostText(node) === "grid.clearSort"),
      "click",
    );
    dispatch(
      findOne(mounted.root, (node) => node.type === "button" && hostText(node) === "grid.sortBuilderApply"),
      "click",
    );

    expect(move).toHaveBeenCalledWith("r1", 1);
    expect(applyOnly).toHaveBeenCalledWith("r1");
    expect(updateRule).toHaveBeenCalledWith("r1", { disabled: true });
    expect(remove).toHaveBeenCalledWith("r1");
    expect(add).toHaveBeenCalledOnce();
    expect(reset).toHaveBeenCalledOnce();
    expect(clear).toHaveBeenCalledOnce();
    expect(apply).toHaveBeenCalledOnce();
  });

  it("filters fields from the searchable selector", async () => {
    const mounted = mountComponent(DataGridSortBuilder, {
      rules: [{ id: "r1", columnName: "", direction: "asc" }],
      columns: ["id", "created_at", "display_name"],
    });

    const searchInput = findOne(mounted.root, (node) => node.type === "input" && node.props.placeholder === "grid.filterBuilderSearchColumns");
    dispatch(searchInput, "input", { target: { value: "created" } });
    await nextTick();

    const options = findAll(mounted.root, (node) => node.props["data-stub"] === "SelectItem").map((option) => option.props.value);
    expect(options).toContain("created_at");
    expect(options).not.toContain("display_name");
  });

  it("matches fields by column comment from the searchable selector", async () => {
    const mounted = mountComponent(DataGridSortBuilder, {
      rules: [{ id: "r1", columnName: "", direction: "asc" }],
      columns: ["customer_name", "created_at"],
      commentByColumn: new Map([["customer_name", "客户名称 / Customer Name"]]),
    });

    const searchInput = findOne(mounted.root, (node) => node.type === "input" && node.props.placeholder === "grid.filterBuilderSearchColumns");
    dispatch(searchInput, "input", { target: { value: "客户" } });
    await nextTick();

    const options = findAll(mounted.root, (node) => node.props["data-stub"] === "SelectItem").map((option) => option.props.value);
    expect(options).toContain("customer_name");
    expect(options).not.toContain("created_at");
  });

  it("keeps an already selected field available for another sort rule", () => {
    const mounted = mountComponent(DataGridSortBuilder, {
      rules: [
        { id: "r1", columnName: "name", direction: "asc" },
        { id: "r2", columnName: "", direction: "desc" },
      ],
      columns: ["name"],
    });

    const nameOptions = findAll(mounted.root, (node) => node.props["data-stub"] === "SelectItem" && node.props.value === "name");
    expect(nameOptions).toHaveLength(2);
    expect(nameOptions.every((option) => option.props.disabled !== true)).toBe(true);

    const addButton = findOne(mounted.root, (node) => node.type === "button" && hostText(node) === "grid.sortBuilderAddRule");
    expect(addButton.props.disabled).not.toBe(true);
  });
});

describe("DataGrid sort workbenches", () => {
  const rules = [
    { id: "r1", columnName: "tenant_id", direction: "asc" as const },
    { id: "r2", columnName: "created_at", direction: "desc" as const },
  ];

  it("renders the conditions layout with SQL preview and explicit actions", () => {
    const addRule = vi.fn();
    const apply = vi.fn();
    const reset = vi.fn();
    const clear = vi.fn();
    const copySql = vi.fn();
    const mounted = mountComponent(DataGridSortWorkbench, {
      sqlPreview: "ORDER BY tenant_id ASC, created_at DESC",
      rules,
      columns: ["id", "tenant_id", "created_at"],
      onAddRule: addRule,
      onApply: apply,
      onReset: reset,
      onClear: clear,
      onCopySql: copySql,
    });

    expect(findOne(mounted.root, (node) => node.props["data-grid-sort-workbench"] === "")).toBeTruthy();
    expect(hostText(mounted.root)).toContain("ORDER BY tenant_id ASC, created_at DESC");
    dispatch(
      findOne(mounted.root, (node) => node.props["aria-label"] === "grid.copySortSql"),
      "click",
    );
    dispatch(
      findOne(mounted.root, (node) => node.type === "button" && hostText(node) === "grid.sortBuilderAddRule"),
      "click",
    );
    dispatch(
      findOne(mounted.root, (node) => node.type === "button" && hostText(node) === "grid.sortBuilderReset"),
      "click",
    );
    dispatch(
      findOne(mounted.root, (node) => node.type === "button" && hostText(node) === "grid.clearSort"),
      "click",
    );
    dispatch(
      findOne(mounted.root, (node) => node.type === "button" && hostText(node) === "grid.sortBuilderApply"),
      "click",
    );

    expect(copySql).toHaveBeenCalledOnce();
    expect(addRule).toHaveBeenCalledOnce();
    expect(reset).toHaveBeenCalledOnce();
    expect(clear).toHaveBeenCalledOnce();
    expect(apply).toHaveBeenCalledOnce();
  });

  it("renders the compact resizable text layout", async () => {
    const addRule = vi.fn();
    const updateRule = vi.fn();
    const updateHeight = vi.fn();
    const mounted = mountComponent(DataGridTextSortWorkbench, {
      height: 168,
      sqlPreview: "ORDER BY tenant_id ASC, created_at DESC",
      rules,
      columns: ["id", "tenant_id", "created_at"],
      onAddRule: addRule,
      onUpdateRule: updateRule,
      "onUpdate:height": updateHeight,
    });

    const panel = findOne(mounted.root, (node) => node.props["data-grid-text-sort-workbench"] === "");
    const rulesArea = findOne(mounted.root, (node) => node.props["data-sort-rules-scroll"] === "") as any;
    const resizeHandle = findOne(mounted.root, (node) => node.props.role === "separator");
    expect(panel.props.style).toEqual({ height: "168px", maxHeight: "55vh" });
    expect(findAll(mounted.root, (node) => node.props.role === "checkbox")).toHaveLength(2);

    dispatch(
      findOne(mounted.root, (node) => node.props.role === "checkbox"),
      "click",
    );
    expect(updateRule).toHaveBeenCalledWith("r1", { disabled: true });
    const addShortcut = dispatch(rulesArea, "keydown", { key: "Enter", shiftKey: true });
    expect(addShortcut.defaultPrevented).toBe(true);
    expect(addRule).toHaveBeenCalledOnce();

    dispatch(resizeHandle, "keydown", { key: "ArrowDown" });
    await nextTick();
    expect(updateHeight).toHaveBeenCalledWith(176);
  });
});

describe("DataGridQueryControls", () => {
  it("opens column search when the filter button creates the first rule", async () => {
    let mounted: ReturnType<typeof mountComponent>;
    const firstRule = { id: "r1", columnName: "", mode: "equals" as const, rawValue: "", rawEndValue: "", conjunction: "AND" as const };
    const ensureRule = vi.fn(() => {
      void mounted.setProps({ rules: [firstRule], filterBuilderOpen: true });
    });
    mounted = mountComponent(DataGridQueryControls, {
      whereInput: "",
      orderByInput: "",
      columns: ["id"],
      conditionColumns: ["id"],
      historyScope: {},
      canUseWhereSearch: true,
      compact: false,
      leadingBorder: false,
      filterBuilderOpen: false,
      filterEditorView: "quick",
      filterButtonActive: false,
      filterButtonCount: 0,
      hasLocalColumnFilters: false,
      localFilterCount: 0,
      localFilterSummaries: [],
      rules: [],
      filteredColumns: ["id"],
      modeOptions: [{ value: "equals", labelKey: "equals" }],
      columnSearch: "",
      applyWhere: vi.fn(),
      applyOrderBy: vi.fn(),
      clearOrderBy: vi.fn(),
      onEnsureRule: ensureRule,
    });

    const filterButton = findOne(mounted.root, (node) => node.type === "button" && String(node.props.class).includes("-translate-x-1"));
    dispatch(filterButton, "click");
    await nextTick();
    await nextTick();
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    await nextTick();

    const columnSelect = findAll(mounted.root, (node) => node.props["data-stub"] === "Select")[0];
    expect(ensureRule).toHaveBeenCalledOnce();
    expect(columnSelect.props.open).toBe(true);
  });

  it("does not open column search when filter rules already exist", async () => {
    let mounted: ReturnType<typeof mountComponent>;
    const ensureRule = vi.fn(() => {
      void mounted.setProps({ filterBuilderOpen: true });
    });
    mounted = mountComponent(DataGridQueryControls, {
      whereInput: "id = 1",
      orderByInput: "",
      columns: ["id"],
      conditionColumns: ["id"],
      historyScope: {},
      canUseWhereSearch: true,
      compact: false,
      leadingBorder: false,
      filterBuilderOpen: false,
      filterEditorView: "quick",
      filterButtonActive: true,
      filterButtonCount: 1,
      hasLocalColumnFilters: false,
      localFilterCount: 0,
      localFilterSummaries: [],
      rules: [{ id: "r1", columnName: "id", mode: "equals", rawValue: "1", rawEndValue: "", conjunction: "AND" }],
      filteredColumns: ["id"],
      modeOptions: [{ value: "equals", labelKey: "equals" }],
      columnSearch: "",
      applyWhere: vi.fn(),
      applyOrderBy: vi.fn(),
      clearOrderBy: vi.fn(),
      onEnsureRule: ensureRule,
    });

    const filterButton = findOne(mounted.root, (node) => node.type === "button" && String(node.props.class).includes("-translate-x-1"));
    dispatch(filterButton, "click");
    await nextTick();

    const columnSelect = findAll(mounted.root, (node) => node.props["data-stub"] === "Select")[0];
    expect(ensureRule).toHaveBeenCalledOnce();
    expect(columnSelect.props.open).toBe(false);
  });

  it("gives filter rules enough horizontal space for longer column names", () => {
    const mounted = mountComponent(DataGridQueryControls, {
      whereInput: "",
      orderByInput: "",
      columns: ["appointmentStatusWithAnExceptionallyLongName"],
      conditionColumns: ["appointmentStatusWithAnExceptionallyLongName"],
      historyScope: {},
      canUseWhereSearch: true,
      compact: false,
      leadingBorder: false,
      filterBuilderOpen: true,
      filterEditorView: "quick",
      filterButtonActive: false,
      filterButtonCount: 0,
      hasLocalColumnFilters: false,
      localFilterCount: 0,
      localFilterSummaries: [],
      rules: [{ id: "r1", columnName: "appointmentStatusWithAnExceptionallyLongName", mode: "equals", rawValue: "", rawEndValue: "", conjunction: "AND" }],
      filteredColumns: ["appointmentStatusWithAnExceptionallyLongName"],
      modeOptions: [{ value: "equals", labelKey: "equals" }],
      columnSearch: "",
      applyWhere: vi.fn(),
      applyOrderBy: vi.fn(),
      clearOrderBy: vi.fn(),
    });
    const popoverContent = findOne(mounted.root, (node) => node.props["data-stub"] === "PopoverContent");

    expect(String(popoverContent.props.class)).toContain("w-fit");
    expect(String(popoverContent.props.class)).toContain("max-w-[calc(100vw-16px)]");
    expect(String(popoverContent.props.class)).toContain("max-h-[var(--reka-popover-content-available-height)]");
    expect(String(popoverContent.props.class)).toContain("overflow-y-auto");
    expect(popoverContent.props["data-filter-rules-scroll"]).toBe("");
    expect(popoverContent.props["collision-padding"]).toBe(8);
  });

  it("shows editable rules without repeating them in the quick filter popover", () => {
    const mounted = mountComponent(DataGridQueryControls, {
      whereInput: "",
      orderByInput: "",
      columns: ["order_no", "status"],
      conditionColumns: ["order_no", "status"],
      historyScope: {},
      canUseWhereSearch: true,
      compact: false,
      leadingBorder: false,
      filterBuilderOpen: true,
      filterEditorView: "quick",
      filterButtonActive: true,
      filterButtonCount: 2,
      hasLocalColumnFilters: false,
      localFilterCount: 0,
      localFilterSummaries: [],
      rules: [
        { id: "r1", columnName: "order_no", mode: "equals", rawValue: "1001", rawEndValue: "", conjunction: "AND" },
        { id: "r2", columnName: "status", mode: "between", rawValue: "1", rawEndValue: "9", conjunction: "AND" },
        { id: "r3", columnName: "status", mode: "equals", rawValue: "", rawEndValue: "", conjunction: "AND" },
        { id: "r4", columnName: "order_no", mode: "equals", rawValue: "x", rawEndValue: "", conjunction: "AND", disabled: true },
      ],
      filteredColumns: ["order_no", "status"],
      modeOptions: [
        { value: "equals", labelKey: "grid.filterBuilderEquals" },
        { value: "between", labelKey: "grid.filterBuilderBetween" },
      ],
      columnSearch: "",
      applyWhere: vi.fn(),
      applyOrderBy: vi.fn(),
      clearOrderBy: vi.fn(),
    });

    expect(hostText(mounted.root)).not.toContain("grid.structuredFiltersActive");
    expect(findAll(mounted.root, (node) => node.props["data-filter-rule-item"] === "")).toHaveLength(4);
  });

  it("omits the structured summary block when no rule is active (#14969)", () => {
    const mounted = mountComponent(DataGridQueryControls, {
      whereInput: "",
      orderByInput: "",
      columns: ["id"],
      conditionColumns: ["id"],
      historyScope: {},
      canUseWhereSearch: true,
      compact: false,
      leadingBorder: false,
      filterBuilderOpen: true,
      filterEditorView: "quick",
      filterButtonActive: false,
      filterButtonCount: 0,
      hasLocalColumnFilters: false,
      localFilterCount: 0,
      localFilterSummaries: [],
      rules: [],
      filteredColumns: ["id"],
      modeOptions: [{ value: "equals", labelKey: "grid.filterBuilderEquals" }],
      columnSearch: "",
      applyWhere: vi.fn(),
      applyOrderBy: vi.fn(),
      clearOrderBy: vi.fn(),
    });

    expect(hostText(mounted.root)).not.toContain("grid.structuredFiltersActive");
  });

  it("forwards database value suggestions in the quick filter popover", () => {
    const openValueSuggestions = vi.fn();
    const closeValueSuggestions = vi.fn();
    const mounted = mountComponent(DataGridQueryControls, {
      whereInput: "",
      orderByInput: "",
      columns: ["status"],
      conditionColumns: ["status"],
      historyScope: {},
      canUseWhereSearch: true,
      compact: false,
      leadingBorder: false,
      filterBuilderOpen: true,
      filterEditorView: "quick",
      filterButtonActive: false,
      filterButtonCount: 0,
      hasLocalColumnFilters: false,
      localFilterCount: 0,
      localFilterSummaries: [],
      rules: [{ id: "r1", columnName: "status", mode: "equals", rawValue: "", rawEndValue: "", conjunction: "AND" }],
      filteredColumns: ["status"],
      modeOptions: [{ value: "equals", labelKey: "equals" }],
      columnSearch: "",
      valueSuggestions: { search: "", options: [], loading: false, error: "", limited: false, limit: 1000, selectedKeys: new Set<string>() },
      applyWhere: vi.fn(),
      applyOrderBy: vi.fn(),
      clearOrderBy: vi.fn(),
      onOpenValueSuggestions: openValueSuggestions,
      onCloseValueSuggestions: closeValueSuggestions,
    });

    expect(findAll(mounted.root, (node) => node.type === "button" && node.props.title === "grid.databaseValueFilter")).toHaveLength(1);
    const suggestionPopover = findOne(mounted.root, (node) => node.props["data-stub"] === "Popover" && node.props.open === false);
    const openHandler = suggestionPopover.props["onUpdate:open"];
    for (const callback of Array.isArray(openHandler) ? openHandler : [openHandler]) callback(true);

    expect(openValueSuggestions).toHaveBeenCalledWith("r1", "value");

    const quickFilterPopover = findOne(mounted.root, (node) => node.props["data-stub"] === "Popover" && node.props.open === true);
    const closeHandler = quickFilterPopover.props["onUpdate:open"];
    for (const callback of Array.isArray(closeHandler) ? closeHandler : [closeHandler]) callback(false);
    expect(closeValueSuggestions).toHaveBeenCalledOnce();
  });

  it("keeps filter actions available in the popover", () => {
    const addRule = vi.fn();
    const clearFilters = vi.fn();
    const applyFilters = vi.fn();
    const resetFilters = vi.fn();
    const mounted = mountComponent(DataGridQueryControls, {
      whereInput: "id = 1",
      orderByInput: "",
      columns: ["id"],
      conditionColumns: ["id"],
      historyScope: {},
      canUseWhereSearch: true,
      compact: false,
      leadingBorder: false,
      filterBuilderOpen: true,
      filterEditorView: "quick",
      filterButtonActive: true,
      filterButtonCount: 1,
      hasLocalColumnFilters: false,
      localFilterCount: 0,
      localFilterSummaries: [],
      rules: [{ id: "r1", columnName: "id", mode: "equals", rawValue: "1", rawEndValue: "", conjunction: "AND" }],
      filteredColumns: ["id"],
      modeOptions: [{ value: "equals", labelKey: "equals" }],
      columnSearch: "",
      applyWhere: vi.fn(),
      applyOrderBy: vi.fn(),
      clearOrderBy: vi.fn(),
      onAddRule: addRule,
      onClearFilters: clearFilters,
      onApplyFilters: applyFilters,
      onResetFilters: resetFilters,
    });

    dispatch(
      findOne(mounted.root, (node) => node.type === "button" && hostText(node) === "grid.clearFilter"),
      "click",
    );
    dispatch(
      findOne(mounted.root, (node) => node.type === "button" && hostText(node) === "grid.filterBuilderAddRule"),
      "click",
    );
    dispatch(
      findOne(mounted.root, (node) => node.type === "button" && hostText(node) === "grid.resetFilterBuilder"),
      "click",
    );
    dispatch(
      findOne(mounted.root, (node) => node.type === "button" && hostText(node) === "grid.applyFilter"),
      "click",
    );
    const whereInput = findOne(mounted.root, (node) => node.type === "textarea" && node.props.placeholder === "WHERE");
    const whereControl = whereInput.parent?.parent;
    expect(whereControl).toBeTruthy();
    const whereButtons = findAll(whereControl!, (node) => node.type === "button");
    dispatch(whereButtons[whereButtons.length - 1], "click");

    expect(addRule).toHaveBeenCalledOnce();
    expect(clearFilters).toHaveBeenCalledTimes(2);
    expect(resetFilters).toHaveBeenCalledOnce();
    expect(applyFilters).toHaveBeenCalledOnce();
  });

  it("keeps the filter toggle available when switching filter views", async () => {
    const updateFilterBuilderOpen = vi.fn();
    const ensureRule = vi.fn();
    const mounted = mountComponent(DataGridQueryControls, {
      whereInput: "",
      orderByInput: "",
      columns: ["id"],
      conditionColumns: ["id"],
      historyScope: {},
      canUseWhereSearch: true,
      compact: false,
      leadingBorder: false,
      filterBuilderOpen: true,
      filterEditorView: "quick",
      filterButtonActive: false,
      filterButtonCount: 0,
      sortButtonCount: 2,
      hasLocalColumnFilters: false,
      localFilterCount: 0,
      localFilterSummaries: [],
      rules: [{ id: "r1", columnName: "", mode: "equals", rawValue: "", rawEndValue: "", conjunction: "AND" }],
      filteredColumns: ["id"],
      modeOptions: [{ value: "equals", labelKey: "equals" }],
      columnSearch: "",
      applyWhere: vi.fn(),
      applyOrderBy: vi.fn(),
      clearOrderBy: vi.fn(),
      "onUpdate:filterBuilderOpen": updateFilterBuilderOpen,
      onEnsureRule: ensureRule,
    });

    expect(hostText(mounted.root)).not.toContain("grid.filterQuickView");
    expect(hostText(mounted.root)).not.toContain("grid.filterConditionView");
    const quickFilterButtons = findAll(mounted.root, (node) => node.type === "button" && node.props["aria-label"] === "grid.filter");
    expect(quickFilterButtons).toHaveLength(1);
    expect(quickFilterButtons[0].props["aria-label"]).toBe("grid.filter");
    const sortButton = findOne(mounted.root, (node) => node.type === "button" && node.props["aria-label"] === "grid.sortBuilderTitle");
    expect(hostText(sortButton)).toContain("2");

    await mounted.setProps({ filterEditorView: "conditions", filterBuilderOpen: false });
    await nextTick();
    expect(findOne(mounted.root, (node) => node.type === "textarea" && node.props.placeholder === "WHERE")).toBeTruthy();
    const filterButtons = findAll(mounted.root, (node) => node.type === "button" && node.props["aria-label"] === "grid.filter");
    expect(filterButtons).toHaveLength(1);
    expect(filterButtons[0].props["aria-label"]).toBe("grid.filter");
    expect(filterButtons[0].props["aria-expanded"]).toBe(false);
    dispatch(filterButtons[0], "click");
    expect(updateFilterBuilderOpen).toHaveBeenCalledWith(true);
    expect(ensureRule).toHaveBeenCalledOnce();
  });

  it("hides order by pane and expands where pane when showOrderBy is false", async () => {
    const mounted = mountComponent(DataGridQueryControls, {
      whereInput: "",
      orderByInput: "",
      columns: ["id"],
      conditionColumns: ["id"],
      historyScope: {},
      canUseWhereSearch: true,
      compact: false,
      leadingBorder: false,
      filterBuilderOpen: false,
      filterEditorView: "quick",
      filterButtonActive: false,
      filterButtonCount: 0,
      hasLocalColumnFilters: false,
      localFilterCount: 0,
      localFilterSummaries: [],
      rules: [],
      filteredColumns: ["id"],
      modeOptions: [{ value: "equals", labelKey: "equals" }],
      columnSearch: "",
      showOrderBy: false,
      applyWhere: vi.fn(),
      applyOrderBy: vi.fn(),
      clearOrderBy: vi.fn(),
    });

    const wherePane = findOne(mounted.root, (node) => String(node.props.class).includes("flex flex-1 items-center gap-1"));
    expect(wherePane.props.style).toEqual({ flex: "1 1 100%", width: "100%" });
    const resizeButton = findAll(mounted.root, (node) => node.type === "button" && node.props["aria-label"] === "Resize WHERE and ORDER BY");
    expect(resizeButton).toHaveLength(0);
    const sortButtons = findAll(mounted.root, (node) => node.type === "button" && node.props["aria-label"] === "grid.sortBuilderTitle");
    expect(sortButtons).toHaveLength(0);
    const orderInputs = findAll(mounted.root, (node) => node.props["data-stub"] === "DataGridConditionEditor" && node.props.kind === "orderBy");
    expect(orderInputs).toHaveLength(0);
  });

  it("applies custom wherePaneRatio to where pane style", async () => {
    const mounted = mountComponent(DataGridQueryControls, {
      whereInput: "",
      orderByInput: "",
      columns: ["id"],
      conditionColumns: ["id"],
      historyScope: {},
      canUseWhereSearch: true,
      compact: false,
      leadingBorder: false,
      filterBuilderOpen: false,
      filterEditorView: "quick",
      filterButtonActive: false,
      filterButtonCount: 0,
      hasLocalColumnFilters: false,
      localFilterCount: 0,
      localFilterSummaries: [],
      rules: [],
      filteredColumns: ["id"],
      modeOptions: [{ value: "equals", labelKey: "equals" }],
      columnSearch: "",
      showOrderBy: true,
      wherePaneRatio: 0.6,
      applyWhere: vi.fn(),
      applyOrderBy: vi.fn(),
      clearOrderBy: vi.fn(),
    });

    const wherePane = findOne(mounted.root, (node) => String(node.props.class).includes("flex flex-1 items-center gap-1"));
    expect(String(wherePane.props.style?.flex)).toContain("60%");
  });
});

describe("DataGridDistinctValuePopover", () => {
  it("renders counts and distinct loading, error, and limit states", async () => {
    const mounted = mountComponent(DataGridDistinctValuePopover, {
      open: true,
      search: "",
      options: [{ key: "str:open", label: "open", count: 12, value: "open" }],
      loading: true,
      error: "",
      limited: false,
      limit: 1000,
    });
    expect(hostText(mounted.root)).toContain("grid.loadingValues");
    expect(hostText(mounted.root)).toContain("open");
    expect(hostText(mounted.root)).toContain("12");

    await mounted.setProps({ loading: false, error: "query failed", options: [] });
    expect(hostText(mounted.root)).toContain("query failed");
    expect(hostText(mounted.root)).not.toContain("grid.noSearchResults");

    await mounted.setProps({ error: "", limited: true });
    expect(hostText(mounted.root)).toContain("grid.serverValuesLimited");
  });

  it("selects all displayed candidates and matches the database-value filter checkbox state", async () => {
    const toggleAll = vi.fn();
    const options = [
      { key: "str:open", label: "open", count: 12, value: "open" },
      { key: "str:closed", label: "closed", count: 4, value: "closed" },
    ];
    const mounted = mountComponent(DataGridDistinctValuePopover, {
      open: true,
      search: "",
      options,
      loading: false,
      error: "",
      limited: false,
      limit: 1000,
      multiple: true,
      selectedKeys: new Set<string>(),
      onToggleAll: toggleAll,
    });
    const findSelectAll = () => findOne(mounted.root, (node) => node.props["data-distinct-value-select-all"] === "");

    expect(findSelectAll().props["aria-checked"]).toBe(false);
    dispatch(findSelectAll(), "click");
    expect(toggleAll).toHaveBeenCalledOnce();

    await mounted.setProps({ selectedKeys: new Set(["str:open"]) });
    expect(findSelectAll().props["aria-checked"]).toBe(false);

    await mounted.setProps({ selectedKeys: new Set(options.map((option) => option.key)) });
    expect(findSelectAll().props["aria-checked"]).toBe(true);
  });

  it("renders the current page value switch and emits update:source", async () => {
    const updateSource = vi.fn();
    const mounted = mountComponent(DataGridDistinctValuePopover, {
      open: true,
      search: "",
      options: [{ key: "str:open", label: "open", count: 12, value: "open" }],
      loading: false,
      error: "",
      limited: false,
      limit: 1000,
      source: "database",
      "onUpdate:source": updateSource,
    });

    expect(hostText(mounted.root)).toContain("grid.filterFromCurrentPage");
    const switchEl = findOne(mounted.root, (node) => node.props["data-distinct-value-page-switch"] === "");
    expect(switchEl.props["model-value"] ?? switchEl.props.modelValue).toBe(false);

    (switchEl.props["onUpdate:model-value"] ?? switchEl.props["onUpdate:modelValue"])(true);
    expect(updateSource).toHaveBeenCalledWith("page");

    await mounted.setProps({ source: "page" });
    const switchElPage = findOne(mounted.root, (node) => node.props["data-distinct-value-page-switch"] === "");
    expect(switchElPage.props["model-value"] ?? switchElPage.props.modelValue).toBe(true);

    (switchElPage.props["onUpdate:model-value"] ?? switchElPage.props["onUpdate:modelValue"])(false);
    expect(updateSource).toHaveBeenCalledWith("database");
  });

  it("disables source switch when server filter is not supported", () => {
    const mounted = mountComponent(DataGridDistinctValuePopover, {
      open: true,
      search: "",
      options: [{ key: "str:open", label: "open", count: 12, value: "open" }],
      loading: false,
      error: "",
      limited: false,
      limit: 1000,
      canUseServerFilter: false,
    });
    const switchEl = findOne(mounted.root, (node) => node.props["data-distinct-value-page-switch"] === "");
    expect(switchEl.props.disabled).toBe(true);
    expect(switchEl.props["model-value"] ?? switchEl.props.modelValue).toBe(true);
  });
});

describe("DataGridFilterWorkbench", () => {
  it("shows database value suggestions only for enabled value rules in the conditions panel", async () => {
    const openSuggestions = vi.fn();
    const valueSuggestions = {
      ruleId: undefined,
      target: undefined,
      search: "",
      options: [],
      loading: false,
      error: "",
      limited: false,
      limit: 1000,
      selectedKeys: new Set<string>(),
    };
    const mounted = mountComponent(DataGridFilterWorkbench, {
      sqlPreview: "",
      rules: [{ id: "r1", columnName: "status", mode: "equals", rawValue: "", rawEndValue: "", conjunction: "AND" }],
      columns: ["status"],
      filteredColumns: ["status"],
      modeOptions: [
        { value: "equals", labelKey: "equals" },
        { value: "is-null", labelKey: "is-null" },
      ],
      columnSearch: "",
      valueSuggestions,
      onOpenValueSuggestions: openSuggestions,
    });

    expect(findAll(mounted.root, (node) => node.type === "button" && node.props.title === "grid.databaseValueFilter")).toHaveLength(1);
    const openHandler = findOne(mounted.root, (node) => node.props["data-stub"] === "Popover").props["onUpdate:open"];
    for (const callback of Array.isArray(openHandler) ? openHandler : [openHandler]) callback(true);
    expect(openSuggestions).toHaveBeenCalledWith("r1", "value");

    await mounted.setProps({ rules: [{ id: "r1", columnName: "status", mode: "equals", rawValue: "", rawEndValue: "", conjunction: "AND", disabled: true }] });
    expect(findAll(mounted.root, (node) => node.type === "button" && node.props.title === "grid.databaseValueFilter")).toHaveLength(0);

    await mounted.setProps({ rules: [{ id: "r1", columnName: "status", mode: "is-null", rawValue: "", rawEndValue: "", conjunction: "AND" }] });
    expect(findAll(mounted.root, (node) => node.type === "button" && node.props.title === "grid.databaseValueFilter")).toHaveLength(0);

    await mounted.setProps({ rules: [{ id: "r1", columnName: "status", mode: "between", rawValue: "", rawEndValue: "", conjunction: "AND" }] });
    expect(findAll(mounted.root, (node) => node.type === "button" && node.props.title === "grid.databaseValueFilter")).toHaveLength(2);

    await mounted.setProps({ rules: [{ id: "r1", columnName: "status", mode: "in", rawValue: "", rawEndValue: "", conjunction: "AND" }] });
    expect(findAll(mounted.root, (node) => node.type === "button" && node.props.title === "grid.databaseValueFilter")).toHaveLength(1);
  });

  it("shows active local column filters in the conditions workbench and forwards clears", () => {
    const clearLocalFilter = vi.fn();
    const mounted = mountComponent(DataGridFilterWorkbench, {
      sqlPreview: "",
      rules: [],
      columns: ["department"],
      filteredColumns: [],
      modeOptions: [{ value: "equals", labelKey: "equals" }],
      columnSearch: "",
      hasLocalColumnFilters: true,
      localFilterCount: 1,
      localFilterSummaries: [{ columnIndex: 0, columnName: "department", values: ["Engineering", "HR"], hiddenValueCount: 3 }],
      onClearLocalFilter: clearLocalFilter,
    });

    const summary = findOne(mounted.root, (node) => node.props["data-grid-local-filter-summary"] === "");
    expect(hostText(summary)).toContain("grid.localFiltersActive");
    expect(hostText(summary)).toContain("department");
    expect(hostText(summary)).toContain("Engineering");
    expect(hostText(summary)).toContain("grid.localFilterMoreValues");

    const withinSummary = (node: HostNode) => {
      let current: HostNode | null = node;
      while (current) {
        if (current.props["data-grid-local-filter-summary"] === "") return true;
        current = current.parent;
      }
      return false;
    };
    const clearColumnButton = findOne(mounted.root, (node) => node.type === "button" && node.props.title === "grid.clearFilter" && withinSummary(node));
    dispatch(clearColumnButton, "click");
    expect(clearLocalFilter).toHaveBeenCalledWith(0);
    const clearAllButton = findOne(mounted.root, (node) => node.type === "button" && hostText(node) === "grid.clearLocalFiltersShort");
    dispatch(clearAllButton, "click");
    expect(clearLocalFilter).toHaveBeenCalledWith();
  });

  it("hides the local filter summary when no local column filters are active", () => {
    const mounted = mountComponent(DataGridFilterWorkbench, {
      sqlPreview: "",
      rules: [],
      columns: ["department"],
      filteredColumns: [],
      modeOptions: [{ value: "equals", labelKey: "equals" }],
      columnSearch: "",
    });

    expect(findAll(mounted.root, (node) => node.props["data-grid-local-filter-summary"] === "")).toHaveLength(0);
  });

  it("exposes value suggestions in the reusable popover builder when provided", () => {
    const mounted = mountComponent(DataGridFilterBuilder, {
      rules: [{ id: "r1", columnName: "status", mode: "equals", rawValue: "", rawEndValue: "", conjunction: "AND" }],
      columns: ["status"],
      filteredColumns: ["status"],
      modeOptions: [{ value: "equals", labelKey: "equals" }],
      columnSearch: "",
      layout: "popover",
      valueSuggestions: { search: "", options: [], loading: false, error: "", limited: false, limit: 1000, selectedKeys: new Set<string>() },
    });

    expect(findAll(mounted.root, (node) => node.type === "button" && node.props.title === "grid.databaseValueFilter")).toHaveLength(1);
  });

  it("forwards distinct value source updates in the conditions workbench", () => {
    const updateSource = vi.fn();
    const mounted = mountComponent(DataGridFilterWorkbench, {
      sqlPreview: "",
      rules: [{ id: "r1", columnName: "status", mode: "equals", rawValue: "", rawEndValue: "", conjunction: "AND" }],
      columns: ["status"],
      filteredColumns: ["status"],
      modeOptions: [{ value: "equals", labelKey: "equals" }],
      columnSearch: "",
      valueSuggestions: { ruleId: "r1", target: "value", source: "database", search: "", options: [], loading: false, error: "", limited: false, limit: 1000, selectedKeys: new Set<string>() },
      onUpdateValueSuggestionSource: updateSource,
    });

    const switchEl = findOne(mounted.root, (node) => node.props["data-distinct-value-page-switch"] === "");
    (switchEl.props["onUpdate:model-value"] ?? switchEl.props["onUpdate:modelValue"])(true);
    expect(updateSource).toHaveBeenCalledWith("page");
  });

  it("scrolls to the newest rule when a condition is added", async () => {
    const requestAnimationFrame = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      callback(0);
      return 1;
    });
    const firstRule = { id: "r1", columnName: "id", mode: "equals" as const, rawValue: "1", rawEndValue: "", conjunction: "AND" as const };
    const mounted = mountComponent(DataGridFilterWorkbench, {
      sqlPreview: "WHERE id = 1",
      rules: [firstRule],
      columns: ["id", "name"],
      filteredColumns: ["id", "name"],
      modeOptions: [{ value: "equals", labelKey: "equals" }],
      columnSearch: "",
    });
    const scroller = findOne(mounted.root, (node) => node.props["data-filter-rules-scroll"] === "") as any;
    scroller.scrollTop = 0;
    scroller.scrollHeight = 480;

    await mounted.setProps({ rules: [firstRule, { ...firstRule, id: "r2", columnName: "name" }] });
    await nextTick();

    expect(scroller.scrollTop).toBe(480);
    requestAnimationFrame.mockRestore();
  });

  it("does not auto-open field search in the conditions view", async () => {
    const mounted = mountComponent(DataGridFilterWorkbench, {
      sqlPreview: "",
      rules: [{ id: "r1", columnName: "", mode: "equals", rawValue: "", rawEndValue: "", conjunction: "AND" }],
      columns: ["id", "name"],
      filteredColumns: ["id", "name"],
      modeOptions: [{ value: "equals", labelKey: "equals" }],
      columnSearch: "",
    });
    await nextTick();

    expect(findOne(mounted.root, (node) => node.props["data-stub"] === "Select").props.open).toBe(false);
  });

  it("exposes persistent condition editing, SQL preview, and explicit actions", async () => {
    const ensureRule = vi.fn();
    const addRule = vi.fn();
    const apply = vi.fn();
    const reset = vi.fn();
    const clear = vi.fn();
    const copySql = vi.fn();
    const updateRule = vi.fn();
    const mounted = mountComponent(DataGridFilterWorkbench, {
      sqlPreview: "WHERE (tenant_id = 7) AND (status = 'open')",
      rules: [
        { id: "r1", columnName: "tenant_id", mode: "equals", rawValue: "7", rawEndValue: "", conjunction: "AND" },
        { id: "r2", columnName: "status", mode: "equals", rawValue: "open", rawEndValue: "", conjunction: "AND" },
      ],
      columns: ["id", "tenant_id", "status"],
      filteredColumns: ["id", "tenant_id", "status"],
      modeOptions: [{ value: "equals", labelKey: "equals" }],
      columnSearch: "",
      onEnsureRule: ensureRule,
      onAddRule: addRule,
      onApply: apply,
      onReset: reset,
      onClear: clear,
      onCopySql: copySql,
      onUpdateRule: updateRule,
    });
    await nextTick();

    expect(ensureRule).toHaveBeenCalledOnce();
    expect(hostText(mounted.root)).not.toContain("grid.filterQuickView");
    expect(hostText(mounted.root)).not.toContain("grid.filterConditionView");
    expect(hostText(mounted.root)).toContain("grid.clearFilter");
    expect(hostText(mounted.root)).toContain("WHERE (tenant_id = 7) AND (status = 'open')");
    const ruleScroller = findOne(mounted.root, (node) => node.props["data-filter-rules-scroll"] === "");
    expect(String(ruleScroller.props.class)).toContain("overflow-auto");
    const conjunctions = findAll(mounted.root, (node) => node.props["data-filter-conjunction"] === "");
    const ruleItems = findAll(mounted.root, (node) => node.props["data-filter-rule-item"] === "");
    expect(conjunctions).toHaveLength(1);
    expect(hostText(conjunctions[0])).toBe("AND");
    expect(ruleItems[1].props["data-connected"]).toBe("");
    dispatch(conjunctions[0], "click");
    expect(updateRule).toHaveBeenCalledWith("r2", { conjunction: "OR" });

    dispatch(
      findOne(mounted.root, (node) => node.props["aria-label"] === "grid.copyFilterSql"),
      "click",
    );
    dispatch(
      findOne(mounted.root, (node) => node.type === "button" && hostText(node) === "grid.filterBuilderAddRule"),
      "click",
    );
    const resetButton = findOne(mounted.root, (node) => node.type === "button" && hostText(node) === "grid.resetFilterBuilder");
    expect(resetButton.props.variant).toBe("outline");
    dispatch(resetButton, "click");
    dispatch(
      findOne(mounted.root, (node) => node.type === "button" && hostText(node) === "grid.applyFilter"),
      "click",
    );
    dispatch(
      findOne(mounted.root, (node) => node.type === "button" && hostText(node) === "grid.clearFilter"),
      "click",
    );

    expect(copySql).toHaveBeenCalledOnce();
    expect(addRule).toHaveBeenCalledOnce();
    expect(reset).toHaveBeenCalledOnce();
    expect(apply).toHaveBeenCalledOnce();
    expect(clear).toHaveBeenCalledOnce();
  });

  it("shows the empty preview state without enabling copy", () => {
    const mounted = mountComponent(DataGridFilterWorkbench, {
      sqlPreview: "",
      rules: [],
      columns: [],
      filteredColumns: [],
      modeOptions: [],
      columnSearch: "",
    });

    expect(hostText(mounted.root)).toContain("grid.filterSqlPreviewEmpty");
    expect(findOne(mounted.root, (node) => node.props["aria-label"] === "grid.copyFilterSql").props.disabled).toBe(true);
  });
});

describe("DataGridTextFilterWorkbench", () => {
  it("shows active local column filters in the text workbench and forwards clears", () => {
    const clearLocalFilter = vi.fn();
    const mounted = mountComponent(DataGridTextFilterWorkbench, {
      height: 168,
      sqlPreview: "",
      rules: [],
      columns: ["department"],
      filteredColumns: [],
      modeOptions: [{ value: "equals", labelKey: "equals" }],
      columnSearch: "",
      hasLocalColumnFilters: true,
      localFilterCount: 1,
      localFilterSummaries: [{ columnIndex: 0, columnName: "department", values: ["Engineering"], hiddenValueCount: 0 }],
      onClearLocalFilter: clearLocalFilter,
    });

    const summary = findOne(mounted.root, (node) => node.props["data-grid-local-filter-summary"] === "");
    expect(hostText(summary)).toContain("grid.localFiltersActive");
    expect(hostText(summary)).toContain("department");

    const withinSummary = (node: HostNode) => {
      let current: HostNode | null = node;
      while (current) {
        if (current.props["data-grid-local-filter-summary"] === "") return true;
        current = current.parent;
      }
      return false;
    };
    const clearColumnButton = findOne(mounted.root, (node) => node.type === "button" && node.props.title === "grid.clearFilter" && withinSummary(node));
    dispatch(clearColumnButton, "click");
    expect(clearLocalFilter).toHaveBeenCalledWith(0);
    const clearAllButton = findOne(mounted.root, (node) => node.type === "button" && hostText(node) === "grid.clearLocalFiltersShort");
    dispatch(clearAllButton, "click");
    expect(clearLocalFilter).toHaveBeenCalledWith();
  });

  it("shows and forwards database value suggestions in the text filter panel", async () => {
    const openValueSuggestions = vi.fn();
    const closeValueSuggestions = vi.fn();
    const valueSuggestions = {
      ruleId: undefined,
      target: undefined,
      search: "",
      options: [],
      loading: false,
      error: "",
      limited: false,
      limit: 1000,
      selectedKeys: new Set<string>(),
    };
    const mounted = mountComponent(DataGridTextFilterWorkbench, {
      height: 168,
      sqlPreview: "",
      rules: [{ id: "r1", columnName: "status", mode: "equals", rawValue: "", rawEndValue: "", conjunction: "AND" }],
      columns: ["status"],
      filteredColumns: ["status"],
      modeOptions: [
        { value: "equals", labelKey: "equals" },
        { value: "between", labelKey: "between" },
        { value: "in", labelKey: "in" },
      ],
      columnSearch: "",
      valueSuggestions,
      onOpenValueSuggestions: openValueSuggestions,
      onCloseValueSuggestions: closeValueSuggestions,
    });

    const suggestionButtons = () => findAll(mounted.root, (node) => node.type === "button" && node.props.title === "grid.databaseValueFilter");
    expect(suggestionButtons()).toHaveLength(1);
    expect(String(suggestionButtons()[0].props.class)).toContain("h-6");

    const suggestionPopover = findOne(mounted.root, (node) => node.props["data-stub"] === "Popover" && node.props.open === false);
    const openHandler = suggestionPopover.props["onUpdate:open"];
    for (const callback of Array.isArray(openHandler) ? openHandler : [openHandler]) callback(true);
    expect(openValueSuggestions).toHaveBeenCalledWith("r1", "value");

    await mounted.setProps({ rules: [{ id: "r1", columnName: "status", mode: "between", rawValue: "", rawEndValue: "", conjunction: "AND" }] });
    expect(suggestionButtons()).toHaveLength(2);

    await mounted.setProps({ rules: [{ id: "r1", columnName: "status", mode: "in", rawValue: "", rawEndValue: "", conjunction: "AND" }] });
    expect(suggestionButtons()).toHaveLength(1);
    expect(findAll(mounted.root, (node) => node.props["data-distinct-value-select-all"] === "")).toHaveLength(1);

    mounted.unmount();
    expect(closeValueSuggestions).toHaveBeenCalledOnce();
  });

  it("exposes a persisted keyboard-resizable text filter panel", async () => {
    const ensureRule = vi.fn();
    const updateHeight = vi.fn();
    const addRule = vi.fn();
    const mounted = mountComponent(DataGridTextFilterWorkbench, {
      height: 168,
      sqlPreview: "WHERE account_id = 7",
      rules: [{ id: "r1", columnName: "account_id", mode: "equals", rawValue: "7", rawEndValue: "", conjunction: "AND" }],
      columns: ["account_id"],
      filteredColumns: ["account_id"],
      modeOptions: [{ value: "equals", labelKey: "equals" }],
      columnSearch: "",
      onEnsureRule: ensureRule,
      onAddRule: addRule,
      "onUpdate:height": updateHeight,
    });
    await nextTick();
    const panel = findOne(mounted.root, (node) => node.props["data-grid-text-filter-workbench"] === "");
    const rulesArea = findOne(mounted.root, (node) => node.props["data-filter-rules-scroll"] === "") as any;
    const resizeHandle = findOne(mounted.root, (node) => node.props.role === "separator");
    const resetButton = findOne(mounted.root, (node) => node.type === "button" && hostText(node) === "grid.resetFilterBuilder");

    expect(ensureRule).toHaveBeenCalledOnce();
    expect(panel.props.style).toEqual({ height: "168px", maxHeight: "55vh" });
    expect(resizeHandle.props["aria-valuenow"]).toBe(168);
    const addTooltip = findOne(mounted.root, (node) => node.props["data-stub"] === "Tooltip");
    expect(addTooltip.props.delayDuration ?? addTooltip.props["delay-duration"]).toBe(800);
    expect(hostText(addTooltip)).toContain("Shift+Enter");
    expect(resetButton.props.variant).toBe("outline");

    rulesArea.focus = vi.fn();
    dispatch(rulesArea, "pointerdown");
    const addShortcut = dispatch(rulesArea, "keydown", { key: "Enter", shiftKey: true });
    dispatch(rulesArea, "keydown", { key: "Enter", shiftKey: false });
    expect(rulesArea.focus).toHaveBeenCalledOnce();
    expect(addShortcut.defaultPrevented).toBe(true);
    expect(addShortcut.propagationStopped).toBe(true);
    expect(addRule).toHaveBeenCalledOnce();

    dispatch(resizeHandle, "keydown", { key: "ArrowDown" });
    await nextTick();
    expect(updateHeight).toHaveBeenCalledWith(176);
  });
});

describe("cell detail surfaces", () => {
  it("presents printable LONG BLOB bytes as text and copies the presented value", async () => {
    const copyText = vi.fn();
    const blobDetail = detail({
      type: "LONGBLOB",
      value: "0x2332303035383035",
      rawValue: "0x2332303035383035",
      rawValuePreview: "0x2332303035383035",
      displayValue: "#2005805",
      displayValuePreview: "#2005",
      formattedJson: "",
    });
    const dialog = mountComponent(DataGridCellDetailDialog, {
      open: true,
      detail: blobDetail,
      typeColorClass: () => "",
      openImagePreview: vi.fn(),
      copyText,
      canDownloadBinaryValue: () => true,
      downloadBinaryValue: vi.fn(),
      canImportBinaryValue: () => false,
      importBinaryValue: vi.fn(),
      databaseType: "mysql",
    });
    const panel = mountComponent(DataGridCellDetailPanel, {
      detail: blobDetail,
      panelIsBottom: true,
      metadataCollapsed: false,
      valueFillsHeight: false,
      editing: false,
      sideJsonView: false,
      showCompactJson: false,
      canCompactJson: false,
      typeColorClass: () => "",
      canDownloadBinaryValue: () => true,
      downloadBinaryValue: vi.fn(),
      canImportBinaryValue: () => false,
      importBinaryValue: vi.fn(),
      openImagePreview: vi.fn(),
      canCopySqlCondition: () => true,
      databaseType: "mysql",
    });

    expect(hostText(dialog.root)).toContain("#2005");
    expect(hostText(dialog.root)).not.toContain("#2005805");
    expect(hostText(panel.root)).toContain("#2005");
    expect(hostText(panel.root)).not.toContain("#2005805");
    dispatch(
      findOne(dialog.root, (node) => node.props.title === "grid.copyValue"),
      "click",
    );
    expect(copyText).toHaveBeenCalledWith("#2005805");
  });

  it("presents printable Oracle BLOB bytes as text and copies the presented value", async () => {
    const copyText = vi.fn();
    const blobDetail = detail({
      type: "BLOB",
      value: "0x48656c6c6f",
      rawValue: "0x48656c6c6f",
      rawValuePreview: "0x48656c6c6f",
      displayValue: "Hello",
      displayValuePreview: "Hello",
      formattedJson: "",
    });
    const dialog = mountComponent(DataGridCellDetailDialog, {
      open: true,
      detail: blobDetail,
      typeColorClass: () => "",
      openImagePreview: vi.fn(),
      copyText,
      canDownloadBinaryValue: () => true,
      downloadBinaryValue: vi.fn(),
      canImportBinaryValue: () => false,
      importBinaryValue: vi.fn(),
      databaseType: "oracle",
    });
    const panel = mountComponent(DataGridCellDetailPanel, {
      detail: blobDetail,
      panelIsBottom: true,
      metadataCollapsed: false,
      valueFillsHeight: false,
      editing: false,
      sideJsonView: false,
      showCompactJson: false,
      canCompactJson: false,
      typeColorClass: () => "",
      canDownloadBinaryValue: () => true,
      downloadBinaryValue: vi.fn(),
      canImportBinaryValue: () => false,
      importBinaryValue: vi.fn(),
      openImagePreview: vi.fn(),
      canCopySqlCondition: () => true,
      databaseType: "oracle",
    });

    expect(hostText(dialog.root)).toContain("Hello");
    expect(hostText(panel.root)).toContain("Hello");
    dispatch(
      findOne(dialog.root, (node) => node.props.title === "grid.copyValue"),
      "click",
    );
    expect(copyText).toHaveBeenCalledWith("Hello");
  });

  it("presents printable PostgreSQL BYTEA bytes as text and copies the presented value (#11987)", async () => {
    const copyText = vi.fn();
    const byteaDetail = detail({
      type: "BYTEA",
      value: "0x48656c6c6f",
      rawValue: "0x48656c6c6f",
      rawValuePreview: "0x48656c6c6f",
      displayValue: "Hello",
      displayValuePreview: "Hello",
      formattedJson: "",
    });
    const dialog = mountComponent(DataGridCellDetailDialog, {
      open: true,
      detail: byteaDetail,
      typeColorClass: () => "",
      openImagePreview: vi.fn(),
      copyText,
      canDownloadBinaryValue: () => true,
      downloadBinaryValue: vi.fn(),
      canImportBinaryValue: () => true,
      importBinaryValue: vi.fn(),
      databaseType: "postgres",
    });
    const panel = mountComponent(DataGridCellDetailPanel, {
      detail: byteaDetail,
      panelIsBottom: true,
      metadataCollapsed: false,
      valueFillsHeight: false,
      editing: false,
      sideJsonView: false,
      showCompactJson: false,
      canCompactJson: false,
      typeColorClass: () => "",
      canDownloadBinaryValue: () => true,
      downloadBinaryValue: vi.fn(),
      canImportBinaryValue: () => true,
      importBinaryValue: vi.fn(),
      openImagePreview: vi.fn(),
      canCopySqlCondition: () => true,
      databaseType: "postgres",
    });

    expect(hostText(dialog.root)).toContain("Hello");
    expect(hostText(panel.root)).toContain("Hello");
    dispatch(
      findOne(dialog.root, (node) => node.props.title === "grid.copyValue"),
      "click",
    );
    expect(copyText).toHaveBeenCalledWith("Hello");
  });

  it("keeps non-MySQL BLOB detail previews in hex", () => {
    const panel = mountComponent(DataGridCellDetailPanel, {
      detail: detail({ type: "BLOB", value: "0x2332303035383035", rawValue: "0x2332303035383035", rawValuePreview: "0x2332303035383035", displayValue: "BLOB [8 bytes]", displayValuePreview: "BLOB [8 bytes]", formattedJson: "" }),
      panelIsBottom: true,
      metadataCollapsed: false,
      valueFillsHeight: false,
      editing: false,
      sideJsonView: false,
      showCompactJson: false,
      canCompactJson: false,
      typeColorClass: () => "",
      canDownloadBinaryValue: () => true,
      downloadBinaryValue: vi.fn(),
      canImportBinaryValue: () => false,
      importBinaryValue: vi.fn(),
      openImagePreview: vi.fn(),
      canCopySqlCondition: () => true,
      databaseType: "sqlite",
    });

    expect(hostText(panel.root)).toContain("0x2332303035383035");
  });

  it("keeps non-text LONG BLOB values in hex", () => {
    const panel = mountComponent(DataGridCellDetailPanel, {
      detail: detail({ type: "LONGBLOB", value: "0x89504e470d0a1a0a", rawValue: "0x89504e470d0a1a0a", rawValuePreview: "0x89504e470d0a1a0a", formattedJson: "" }),
      panelIsBottom: true,
      metadataCollapsed: false,
      valueFillsHeight: false,
      editing: false,
      sideJsonView: false,
      showCompactJson: false,
      canCompactJson: false,
      typeColorClass: () => "",
      canDownloadBinaryValue: () => true,
      downloadBinaryValue: vi.fn(),
      canImportBinaryValue: () => false,
      importBinaryValue: vi.fn(),
      openImagePreview: vi.fn(),
      canCopySqlCondition: () => true,
      databaseType: "mysql",
    });

    expect(hostText(panel.root)).toContain("0x89504e470d0a1a0a");
  });

  // issue #9505：GaussDB（ZenithDriver）的 BLOB 已经以 `0x<hex>` 到达前端，缺的是详情里显式、只读的文本查看入口。
  it("offers an explicit read-only binary text preview in the dialog and the panel", () => {
    const blobDetail = detail({
      type: "BLOB",
      value: "0x5b5b68656164657273203d207b7d",
      rawValue: "0x5b5b68656164657273203d207b7d",
      rawValuePreview: "0x5b5b68656164657273203d207b7d",
      displayValue: "BLOB [14 bytes]",
      displayValuePreview: "BLOB [14 bytes]",
      formattedJson: "",
    });
    const dialog = mountComponent(DataGridCellDetailDialog, {
      open: true,
      detail: blobDetail,
      typeColorClass: () => "",
      openImagePreview: vi.fn(),
      copyText: vi.fn(),
      canDownloadBinaryValue: () => true,
      downloadBinaryValue: vi.fn(),
      canImportBinaryValue: () => false,
      importBinaryValue: vi.fn(),
      databaseType: "gaussdb",
    });
    const panel = mountComponent(DataGridCellDetailPanel, {
      detail: blobDetail,
      panelIsBottom: true,
      metadataCollapsed: false,
      valueFillsHeight: false,
      editing: false,
      sideJsonView: false,
      showCompactJson: false,
      canCompactJson: false,
      typeColorClass: () => "",
      canDownloadBinaryValue: () => true,
      downloadBinaryValue: vi.fn(),
      canImportBinaryValue: () => false,
      importBinaryValue: vi.fn(),
      openImagePreview: vi.fn(),
      canCopySqlCondition: () => true,
      databaseType: "gaussdb",
    });

    for (const mounted of [dialog, panel]) {
      // canonical 值仍是 0x 十六进制，解码文本只出现在只读预览里。
      expect(hostText(mounted.root)).toContain("0x5b5b68656164657273203d207b7d");
      expect(hostText(mounted.root)).toContain("grid.binaryTextPreview");
      // binary 列不再渲染 timestamp/radix 这类对 hex 无意义的文本转换；只有插件解码（收原始字节）可用。
      const transforms = findAll(mounted.root, (node) => node.props["data-stub"] === "DataGridValueTransform");
      expect(transforms.every((node) => node.props["plugin-only"] !== undefined)).toBe(true);
      expect(findOne(mounted.root, (node) => node.type === "textarea").value).toBe("[[headers = {}");
    }
    expect(findAll(dialog.root, (node) => node.props["data-stub"] === "DataGridValueTransform")).toHaveLength(1);
  });

  it("re-decodes the binary text preview with GBK only after the user picks it", async () => {
    const panel = mountComponent(DataGridCellDetailPanel, {
      detail: detail({ type: "BLOB", value: "0xd6d0cec4", rawValue: "0xd6d0cec4", rawValuePreview: "0xd6d0cec4", displayValue: "BLOB [4 bytes]", displayValuePreview: "BLOB [4 bytes]", formattedJson: "" }),
      panelIsBottom: true,
      metadataCollapsed: false,
      valueFillsHeight: false,
      editing: false,
      sideJsonView: false,
      showCompactJson: false,
      canCompactJson: false,
      typeColorClass: () => "",
      canDownloadBinaryValue: () => true,
      downloadBinaryValue: vi.fn(),
      canImportBinaryValue: () => false,
      importBinaryValue: vi.fn(),
      openImagePreview: vi.fn(),
      canCopySqlCondition: () => true,
      databaseType: "gaussdb",
    });

    // 默认 UTF-8：GBK 字节严格解码失败时给出失败提示，而不是替换字符。
    expect(hostText(panel.root)).toContain("grid.binaryTextPreviewErrors.undecodable");
    dispatch(
      findOne(panel.root, (node) => node.type === "button" && hostText(node).trim() === "grid.binaryTextPreviewEncodings.gbk"),
      "click",
    );
    await nextTick();

    expect(hostText(panel.root)).not.toContain("grid.binaryTextPreviewErrors.undecodable");
    expect(findOne(panel.root, (node) => node.type === "textarea").value).toBe("中文");
  });

  it("shows the grid boolean label in the panel and dialog without changing the raw value", () => {
    const booleanDetail = detail({
      type: "bit",
      value: true,
      rawValue: "true",
      rawValuePreview: "true",
      displayValue: "TRUE",
      displayValuePreview: "TRUE",
      formattedJson: "",
    });
    const panel = mountComponent(DataGridCellDetailPanel, {
      detail: booleanDetail,
      panelIsBottom: true,
      metadataCollapsed: false,
      valueFillsHeight: false,
      editing: false,
      sideJsonView: false,
      showCompactJson: false,
      canCompactJson: false,
      typeColorClass: () => "",
      canDownloadBinaryValue: () => false,
      downloadBinaryValue: vi.fn(),
      canImportBinaryValue: () => false,
      importBinaryValue: vi.fn(),
      openImagePreview: vi.fn(),
      canCopySqlCondition: () => true,
      databaseType: "sqlserver",
    });
    const dialog = mountComponent(DataGridCellDetailDialog, {
      open: true,
      detail: booleanDetail,
      typeColorClass: () => "",
      openImagePreview: vi.fn(),
      copyText: vi.fn(),
      canDownloadBinaryValue: () => false,
      downloadBinaryValue: vi.fn(),
      canImportBinaryValue: () => false,
      importBinaryValue: vi.fn(),
      databaseType: "sqlserver",
    });

    for (const mounted of [panel, dialog]) {
      expect(hostText(mounted.root)).toContain("TRUE");
      expect(hostText(mounted.root)).not.toContain(">true<");
    }
    // rawValue remains the edit/copy payload; only the preview is labeled.
    expect(booleanDetail.rawValue).toBe("true");
  });

  it("keeps the value transform entry for non-binary detail cells", () => {
    const panel = mountComponent(DataGridCellDetailPanel, {
      detail: detail({ type: "VARCHAR(32)", value: "hello", rawValue: "hello", rawValuePreview: "hello", displayValue: "hello", displayValuePreview: "hello", formattedJson: "" }),
      panelIsBottom: true,
      metadataCollapsed: false,
      valueFillsHeight: false,
      editing: false,
      sideJsonView: false,
      showCompactJson: false,
      canCompactJson: false,
      typeColorClass: () => "",
      canDownloadBinaryValue: () => false,
      downloadBinaryValue: vi.fn(),
      canImportBinaryValue: () => false,
      importBinaryValue: vi.fn(),
      openImagePreview: vi.fn(),
      canCopySqlCondition: () => true,
      databaseType: "mysql",
    });

    expect(findAll(panel.root, (node) => node.props["data-stub"] === "DataGridValueTransform")).toHaveLength(1);
    expect(hostText(panel.root)).not.toContain("grid.binaryTextPreviewTitle");
    expect(findAll(panel.root, (node) => node.type === "textarea")).toHaveLength(0);
  });

  it("keeps the binary text preview out of the copy-back and edit paths", async () => {
    const copyValue = vi.fn();
    const startEdit = vi.fn();
    const panel = mountComponent(DataGridCellDetailPanel, {
      detail: detail({ type: "BLOB", value: "0x48656c6c6f", rawValue: "0x48656c6c6f", rawValuePreview: "0x48656c6c6f", displayValue: "BLOB [5 bytes]", displayValuePreview: "BLOB [5 bytes]", formattedJson: "" }),
      panelIsBottom: true,
      metadataCollapsed: false,
      valueFillsHeight: false,
      editing: false,
      sideJsonView: false,
      showCompactJson: false,
      canCompactJson: false,
      typeColorClass: () => "",
      canDownloadBinaryValue: () => true,
      downloadBinaryValue: vi.fn(),
      canImportBinaryValue: () => false,
      importBinaryValue: vi.fn(),
      openImagePreview: vi.fn(),
      canCopySqlCondition: () => true,
      databaseType: "gaussdb",
      onCopyValue: copyValue,
      onStartEdit: startEdit,
    });

    dispatch(
      findOne(panel.root, (node) => node.type === "button" && hostText(node).trim() === "grid.binaryTextPreviewCopy"),
      "click",
    );
    await nextTick();

    expect(mocks.copyToClipboard).toHaveBeenCalledWith("Hello");
    expect(mocks.toast).toHaveBeenCalledWith("grid.cellValueCopied", 2000);
    // 预览只读：不触发栅格复制/编辑，details 预览仍展示未修改的 canonical hex。
    expect(copyValue).not.toHaveBeenCalled();
    expect(startEdit).not.toHaveBeenCalled();
    expect(hostText(panel.root)).toContain("0x48656c6c6f");
    expect(findOne(panel.root, (node) => node.type === "textarea").value).toBe("Hello");
  });

  it("copies the presented value, emits edit, closes, and replaces the JSON result", async () => {
    const copyText = vi.fn();
    const edit = vi.fn();
    const updateOpen = vi.fn();
    const importBinaryValue = vi.fn();
    const mounted = mountComponent(DataGridCellDetailDialog, {
      open: true,
      detail: detail({ type: "BYTEA", isEditable: true }),
      typeColorClass: () => "",
      openImagePreview: vi.fn(),
      copyText,
      canDownloadBinaryValue: () => false,
      downloadBinaryValue: vi.fn(),
      canImportBinaryValue: () => true,
      importBinaryValue,
      onEdit: edit,
      "onUpdate:open": updateOpen,
    });
    await nextTick();
    await nextTick();

    const copyValue = findOne(mounted.root, (node) => node.props.title === "grid.copyValue");
    dispatch(copyValue, "click");
    expect(copyText).toHaveBeenCalledWith('{\n  "a": 1\n}');
    dispatch(
      findOne(mounted.root, (node) => node.props.title === "grid.editValue"),
      "click",
    );
    expect(edit).toHaveBeenCalledOnce();
    dispatch(
      findOne(mounted.root, (node) => node.props.title === "grid.importBinaryValue"),
      "click",
    );
    expect(importBinaryValue).toHaveBeenCalledOnce();

    await mounted.setProps({ detail: detail({ rawValue: '{"b":2}', formattedJson: '{\n  "b": 2\n}' }) });
    expect(mocks.editor.setValue).toHaveBeenCalledWith('{\n  "b": 2\n}', "json");
    await mounted.setProps({ detail: detail({ value: null, rawValue: "", formattedJson: "" }) });
    expect(mocks.editor.destroy).toHaveBeenCalledOnce();

    const dialog = findOne(mounted.root, (node) => node.props["data-stub"] === "Dialog");
    dialog.props["onUpdate:open"](false);
    expect(updateOpen).toHaveBeenCalledWith(false);
  });

  it("forwards panel actions and only starts JSON editing from preview whitespace", async () => {
    const startEdit = vi.fn();
    const copyValue = vi.fn();
    const cancel = vi.fn();
    const mounted = mountComponent(DataGridCellDetailPanel, {
      detail: detail({ formattedJson: "" }),
      panelIsBottom: false,
      metadataCollapsed: false,
      valueFillsHeight: false,
      editing: false,
      sideJsonView: false,
      showCompactJson: false,
      canCompactJson: false,
      typeColorClass: () => "",
      canDownloadBinaryValue: () => false,
      downloadBinaryValue: vi.fn(),
      canImportBinaryValue: () => false,
      importBinaryValue: vi.fn(),
      openImagePreview: vi.fn(),
      canCopySqlCondition: () => true,
      onStartEdit: startEdit,
      onCopyValue: copyValue,
      onCancel: cancel,
    });

    dispatch(
      findOne(mounted.root, (node) => node.props.title === "grid.editValue"),
      "click",
    );
    dispatch(
      findOne(mounted.root, (node) => node.props.title === "grid.copyValue"),
      "click",
    );
    dispatch(
      findOne(mounted.root, (node) => node.type === "pre"),
      "dblclick",
    );
    expect(startEdit).toHaveBeenCalledTimes(2);
    expect(copyValue).toHaveBeenCalledOnce();
    mocks.panelCancel();
    expect(cancel).toHaveBeenCalledOnce();
    mounted.exposed.value.openSearch();
    expect(mocks.panelOpenSearch).toHaveBeenCalledOnce();

    await mounted.setProps({ detail: detail() });
    const jsonPreview = findOne(mounted.root, (node) => node.props["data-cell-detail-json-preview"] === "");
    const doubleClickCapture = jsonPreview.props.onDblclickCapture;
    const textLine = {
      ownerDocument: {
        createRange: () => ({
          selectNodeContents: vi.fn(),
          getClientRects: () => [{ left: 10, right: 110, top: 20, bottom: 40 }],
        }),
      },
    };
    const lineTarget = { closest: (selector: string) => (selector === ".cm-line" ? textLine : null) };

    doubleClickCapture({ target: lineTarget, clientX: 60, clientY: 30 });
    expect(startEdit).toHaveBeenCalledTimes(2);

    doubleClickCapture({ target: lineTarget, clientX: 160, clientY: 30 });
    doubleClickCapture({ target: { closest: () => null }, clientX: 60, clientY: 80 });
    expect(startEdit).toHaveBeenCalledTimes(4);
  });

  it("only enables JSON comparison for changed drafts and prevents editor blur on pointer down", async () => {
    const compareJson = vi.fn();
    const mounted = mountComponent(DataGridCellDetailPanel, {
      detail: detail(),
      panelIsBottom: true,
      metadataCollapsed: false,
      valueFillsHeight: true,
      editing: true,
      sideJsonView: false,
      showCompactJson: true,
      canCompactJson: true,
      showCompareJson: true,
      canCompareJson: false,
      typeColorClass: () => "",
      canDownloadBinaryValue: () => false,
      downloadBinaryValue: vi.fn(),
      canImportBinaryValue: () => false,
      importBinaryValue: vi.fn(),
      openImagePreview: vi.fn(),
      canCopySqlCondition: () => true,
      onCompareJson: compareJson,
    });

    const disabledCompare = findOne(mounted.root, (node) => node.props.title === "grid.compareJson");
    expect(disabledCompare.props.disabled).toBe(true);
    dispatch(disabledCompare, "click");
    expect(compareJson).not.toHaveBeenCalled();

    await mounted.setProps({ canCompareJson: true });
    const enabledCompare = findOne(mounted.root, (node) => node.props.title === "grid.compareJson");
    expect(dispatch(enabledCompare, "mousedown").defaultPrevented).toBe(true);
    dispatch(enabledCompare, "click");
    expect(compareJson).toHaveBeenCalledOnce();
  });

  // issue #9832：编辑中点「压缩 JSON」会把草稿压成单行，此时必须仍能点「格式化 JSON」
  // 重新展开，否则 Mongo 这类对象字段的 JSON 一旦压缩就再也无法格式化。
  it("keeps the JSON format action reachable while a compacted draft is being edited", async () => {
    const formatJson = vi.fn();
    const mounted = mountComponent(DataGridCellDetailPanel, {
      detail: detail(),
      panelIsBottom: true,
      metadataCollapsed: false,
      valueFillsHeight: true,
      editing: true,
      sideJsonView: false,
      showCompactJson: true,
      canCompactJson: true,
      typeColorClass: () => "",
      canDownloadBinaryValue: () => false,
      downloadBinaryValue: vi.fn(),
      canImportBinaryValue: () => false,
      importBinaryValue: vi.fn(),
      openImagePreview: vi.fn(),
      canCopySqlCondition: () => true,
      onFormatJson: formatJson,
    });

    const formatButton = findOne(mounted.root, (node) => node.props.title === "grid.formatJson");
    dispatch(formatButton, "click");
    expect(formatJson).toHaveBeenCalledOnce();

    await mounted.setProps({ showCompactJson: false });
    expect(findAll(mounted.root, (node) => node.props.title === "grid.formatJson")).toHaveLength(0);
  });
});

describe("DataGridCopyColumnNamesDialog", () => {
  beforeEach(() => {
    localStorage.removeItem("dbx-copy-column-names-separator");
  });

  function previewText(mounted: ReturnType<typeof mountComponent>) {
    return hostText(findOne(mounted.root, (node) => node.props["data-copy-column-names-preview"] === ""));
  }

  it("previews the formatted names and copies with the chosen separator and quoting", async () => {
    const copy = vi.fn();
    const openChange = vi.fn();
    const mounted = mountComponent(DataGridCopyColumnNamesDialog, {
      open: true,
      columnNames: ["id", "type"],
      databaseType: "mysql",
      onCopy: copy,
      "onUpdate:open": openChange,
    });
    expect(previewText(mounted)).toBe("id\ttype");

    findOne(mounted.root, (node) => node.props["data-stub"] === "Select").props["onUpdate:modelValue"]("comma-newline");
    findOne(mounted.root, (node) => node.props["data-stub"] === "Switch").props["onUpdate:modelValue"](true);
    await nextTick();
    expect(previewText(mounted)).toBe("`id`,\n`type`");

    dispatch(
      findOne(mounted.root, (node) => node.props["data-stub"] === "Button" && hostText(node) === "grid.copy"),
      "click",
    );
    expect(copy).toHaveBeenCalledWith("`id`,\n`type`");
    expect(openChange).toHaveBeenCalledWith(false);
    expect(localStorage.getItem("dbx-copy-column-names-separator")).toBe("comma-newline");
  });

  it("hides the quote option for non-SQL databases and ignores invalid separators", async () => {
    const mounted = mountComponent(DataGridCopyColumnNamesDialog, {
      open: true,
      columnNames: ["id", "type"],
      databaseType: "mongodb",
      onCopy: vi.fn(),
    });
    expect(findAll(mounted.root, (node) => node.props["data-stub"] === "Switch")).toHaveLength(0);

    findOne(mounted.root, (node) => node.props["data-stub"] === "Select").props["onUpdate:modelValue"]("bogus");
    await nextTick();
    expect(previewText(mounted)).toBe("id\ttype");
  });
});

describe("DataGrid column header tooltips", () => {
  // The rest of this file drives leaf components through the host renderer, but
  // DataGrid.vue touches the DOM directly (querySelector/observers), so this
  // case mounts it into happy-dom instead.
  function mountDataGrid() {
    setActivePinia(createPinia());
    const host = document.createElement("div");
    document.body.appendChild(host);
    const app = createApp(defineComponent({ setup: () => () => h(DataGrid, { result: { columns: ["id", "name"], rows: [[1, "a"]] } }) }));
    app.mount(host);
    return {
      host,
      // `disabled` is not one of Vue's special boolean attributes, so binding it
      // on the LightTooltip stub's <div> renders the literal "true"/"false".
      headerTooltipsDisabled: () => [...host.querySelectorAll('[data-grid-column-index] [data-stub="LightTooltip"]')].map((node) => node.getAttribute("disabled") === "true"),
      destroy() {
        app.unmount();
        host.remove();
      },
    };
  }

  it("follows the showColumnHeaderTooltips preference", async () => {
    const grid = mountDataGrid();
    await nextTick();

    expect(settingsMock.store.editorSettings.showColumnHeaderTooltips).toBe(true);
    expect(grid.headerTooltipsDisabled()).toEqual([false, false]);

    settingsMock.store.editorSettings.showColumnHeaderTooltips = false;
    await nextTick();
    expect(grid.headerTooltipsDisabled()).toEqual([true, true]);

    settingsMock.store.editorSettings.showColumnHeaderTooltips = true;
    await nextTick();
    expect(grid.headerTooltipsDisabled()).toEqual([false, false]);

    grid.destroy();
  });
});

describe("DataGrid busy execution elapsed time", () => {
  it("rebases the displayed elapsed time when another execution starts while loading", async () => {
    setActivePinia(createPinia());
    const now = vi.spyOn(Date, "now").mockReturnValue(5_000);
    const startedAt = shallowRef(1_000);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const app = createApp(defineComponent({ setup: () => () => h(DataGrid, { result: { columns: ["id"], rows: [[1]] }, loading: true, busyStartedAt: startedAt.value }) }));
    try {
      app.mount(host);
      await nextTick();
      await nextTick();
      expect(host.textContent).toContain("4.0s");

      now.mockReturnValue(9_000);
      startedAt.value = 8_000;
      await nextTick();
      await nextTick();
      expect(host.textContent).toContain("1.0s");
      expect(host.textContent).not.toContain("8.0s");
    } finally {
      app.unmount();
      host.remove();
      now.mockRestore();
    }
  });
});

describe("EnumCellEditor boolean labels", () => {
  it("shows TRUE/FALSE but commits the raw boolean value", () => {
    const commit = vi.fn();
    const editor = mountComponent(EnumCellEditor, {
      modelValue: "true",
      values: ["true", "false"],
      displayValues: ["TRUE", "FALSE"],
      nullable: true,
      onCommit: commit,
    });

    expect(hostText(editor.root)).toContain("TRUE");
    dispatch(
      findOne(editor.root, (node) => node.type === "button" && hostText(node).trim() === "FALSE"),
      "click",
    );
    expect(commit).toHaveBeenCalledWith("false");
  });

  it("shows 1/0 for the zero-one style while keeping the raw values", () => {
    const commit = vi.fn();
    const editor = mountComponent(EnumCellEditor, {
      modelValue: "false",
      values: ["true", "false"],
      displayValues: ["1", "0"],
      nullable: true,
      onCommit: commit,
    });

    expect(hostText(editor.root)).toContain("0");
    dispatch(
      findOne(editor.root, (node) => node.type === "button" && hostText(node).trim() === "1"),
      "click",
    );
    expect(commit).toHaveBeenCalledWith("true");
  });
});

describe("DataGrid large-table preview notice", () => {
  const HIDDEN_KEY = "dbx-table-data-preview-notice-hidden";

  function mountGrid() {
    setActivePinia(createPinia());
    const host = document.createElement("div");
    document.body.appendChild(host);
    const result = {
      columns: ["id", "content"],
      column_types: ["int4", "text"],
      rows: [[1, "preview"]],
      affected_rows: 0,
      execution_time_ms: 1,
      large_value_cells: [{ row_index: 0, column_index: 1, original_bytes: 5000 }],
    };
    const tableMeta = { schema: "app", tableName: "t", columns: [], primaryKeys: [] };
    const app = createApp(defineComponent({ setup: () => () => h(DataGrid, { result, tableMeta, context: "table-data" }) }));
    app.mount(host);
    return {
      host,
      notice: () => host.querySelector("[data-grid-preview-notice]"),
      destroy() {
        app.unmount();
        host.remove();
      },
    };
  }

  beforeEach(() => {
    localStorage.removeItem(HIDDEN_KEY);
  });

  function fullTextEntry(host: HTMLElement) {
    return [...host.querySelectorAll("button")].find((button) => button.textContent?.trim() === "grid.tableDataPreviewLoadPageShort");
  }

  // #12906: the banner only stayed away for the current result, so every new
  // table brought it back. "Don't show again" has to persist across tables and
  // keep the full text one click away.
  it("persists the don't-show-again choice without leaving an empty banner row", async () => {
    const grid = mountGrid();
    await nextTick();
    expect(grid.notice()?.textContent).toContain("grid.tableDataPreviewNotice");
    expect(fullTextEntry(grid.host)).toBeUndefined();

    const dontShowAgain = [...grid.host.querySelectorAll("button")].find((button) => button.textContent?.trim() === "grid.tableDataPreviewDontShowAgain");
    expect(dontShowAgain).toBeTruthy();
    dontShowAgain!.click();
    await nextTick();

    expect(localStorage.getItem(HIDDEN_KEY)).toBe("1");
    // The banner row is gone entirely; the full-text action moved into the
    // existing toolbar action row so no empty strip is left behind.
    expect(grid.notice()).toBeNull();
    expect(fullTextEntry(grid.host)).toBeTruthy();
    grid.destroy();

    const reopened = mountGrid();
    await nextTick();
    expect(reopened.notice()).toBeNull();
    expect(fullTextEntry(reopened.host)).toBeTruthy();
    reopened.destroy();
  });
});
