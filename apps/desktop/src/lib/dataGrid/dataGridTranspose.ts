import { COLUMN_WIDTH_DENSITY_PRESETS, estimateTextWidth, percentileValue } from "@/lib/dataGrid/dataGridColumnWidth";
import { restoredDataGridScrollLeft } from "@/lib/dataGrid/dataGridInfiniteScroll";
import { ZERO_WIDTH_PATTERN, zeroWidthMeasureText } from "@/lib/dataGrid/zeroWidthChars";
import type { ColumnWidthDensity } from "@/stores/settingsStore";

export interface DataGridTransposeState {
  showTranspose: boolean;
  transposeRowIndex: number | null;
}

export interface BuildTransposeRowsOptions<T> {
  columns: string[];
  records: T[][];
  typeByColumn?: Map<string, string>;
  types?: readonly (string | undefined)[];
  comments?: readonly (string | undefined)[];
  displayValue: (value: T, column: string, columnIndex: number, recordIndex: number) => string;
}

export interface DataGridTransposeCell<T> {
  value: T;
  display: string;
  isNull: boolean;
}

export interface DataGridVisibleTransposeCell<T> extends DataGridTransposeCell<T> {
  recordIndex: number;
  valueIndex: number;
}

export interface DataGridTransposeRow<T> {
  id: string;
  column: string;
  type: string;
  comment?: string;
  values: Array<DataGridTransposeCell<T>>;
}

export interface DataGridVisibleTransposeRow<T> {
  id: string;
  column: string;
  type: string;
  comment?: string;
  values: Array<DataGridVisibleTransposeCell<T>>;
}

export interface BuildVisibleTransposeRowsOptions<T> extends Omit<BuildTransposeRowsOptions<T>, "records"> {
  records: T[][] | ((index: number) => T[] | undefined);
  recordIndexes: number[];
  valueIndexes?: number[];
}

export interface TransposeRecordWindowOptions {
  totalRecords: number;
  scrollLeft: number;
  viewportWidth: number;
  pinnedWidth: number;
  recordWidth: number;
  recordOffsets?: readonly number[];
  overscan?: number;
}

export interface TransposeRecordWindow {
  start: number;
  end: number;
  beforeWidth: number;
  afterWidth: number;
}

export interface TransposeSelectionRange {
  startRow: number;
  endRow: number;
  startCol: number;
  endCol: number;
}

export interface TransposeAnchorOptions {
  requestedRowIndex: number;
  rowIds: number[];
  selectedRowIds: Set<number>;
  selectedRange: TransposeSelectionRange | null;
}

export interface ContextTransposeStateOptions extends TransposeAnchorOptions {
  showTranspose: boolean;
  transposeRowIndex: number | null;
}

export type KeyboardTransposeStateOptions = ContextTransposeStateOptions;

export interface TransposeFieldWidthOptions {
  minWidth?: number;
  maxWidth?: number;
  charWidth?: number;
  padding?: number;
  density?: ColumnWidthDensity;
}

export interface TransposeRecordWidthsOptions {
  showZeroWidthChars?: boolean;
  records: readonly (readonly unknown[])[] | { length: number; read: (index: number) => readonly unknown[] };
  density: ColumnWidthDensity;
  previousWidths?: readonly number[];
  manualWidthIndexes?: ReadonlySet<number>;
}

const TRANSPOSE_RECORD_MIN_WIDTH = 96;
const TRANSPOSE_RECORD_DEFAULT_WIDTH = 168;
const TRANSPOSE_FIELD_MIN_WIDTH = 104;
const TRANSPOSE_FIELD_MAX_WIDTH = 220;
export const TRANSPOSE_INFO_DEFAULT_WIDTH = 360;
export const TRANSPOSE_INFO_MIN_WIDTH = 120;
export const TRANSPOSE_INFO_MAX_WIDTH = 800;

// 转置视图每种密度对应的缩放因子（不再依赖 charWidth）
const TRANSPOSE_DENSITY_SCALE: Record<ColumnWidthDensity, number> = {
  compact: 0.875,
  standard: 1,
  comfortable: 1.125,
};

function densityScaledWidth(width: number, density: ColumnWidthDensity): number {
  return Math.round(width * TRANSPOSE_DENSITY_SCALE[density]);
}

function transposeDisplayText(value: unknown): string {
  if (value === null || value === undefined) return "";
  return typeof value === "object" ? (JSON.stringify(value) ?? String(value)) : String(value);
}

export function defaultTransposeRecordWidth(density: ColumnWidthDensity): number {
  return densityScaledWidth(TRANSPOSE_RECORD_DEFAULT_WIDTH, density);
}

export function minTransposeRecordWidth(density: ColumnWidthDensity): number {
  return densityScaledWidth(TRANSPOSE_RECORD_MIN_WIDTH, density);
}

export function minTransposeFieldWidth(density: ColumnWidthDensity): number {
  return densityScaledWidth(TRANSPOSE_FIELD_MIN_WIDTH, density);
}

export function defaultTransposeInfoWidth(density: ColumnWidthDensity): number {
  return densityScaledWidth(TRANSPOSE_INFO_DEFAULT_WIDTH, density);
}

export function minTransposeInfoWidth(density: ColumnWidthDensity): number {
  return densityScaledWidth(TRANSPOSE_INFO_MIN_WIDTH, density);
}

export function calculateTransposeInfoWidth(texts: readonly string[], options: TransposeFieldWidthOptions = {}): number {
  const density = options.density ?? "standard";
  const preset = COLUMN_WIDTH_DENSITY_PRESETS[density];
  const minWidth = options.minWidth ?? minTransposeInfoWidth(density);
  const maxWidth = options.maxWidth ?? densityScaledWidth(TRANSPOSE_INFO_MAX_WIDTH, density);
  const charWidth = options.charWidth ?? preset.charWidth;
  const padding = options.padding ?? preset.cellPadding + 16;
  const longest = texts.reduce((max, text) => Math.max(max, text.length), 0);
  if (longest === 0) return defaultTransposeInfoWidth(density);
  return Math.min(maxWidth, Math.max(minWidth, Math.ceil(longest * charWidth + padding)));
}

export function calculateTransposeRecordWidth(values: readonly unknown[], density: ColumnWidthDensity, showZeroWidthChars = false): number {
  const preset = COLUMN_WIDTH_DENSITY_PRESETS[density];
  const minWidth = minTransposeRecordWidth(density);
  const scale = TRANSPOSE_DENSITY_SCALE[density];
  const valueWidths: number[] = [];
  for (const value of values) {
    const text = transposeDisplayText(value);
    const marked = showZeroWidthChars && text.length < preset.valueTextLimit && ZERO_WIDTH_PATTERN.test(text);
    const displayLen = Math.min(marked ? estimateTextWidth(zeroWidthMeasureText(text), 0, 1) : text.length, preset.valueTextLimit);
    valueWidths.push(Math.round((displayLen * preset.charWidth + preset.cellPadding) * scale));
  }
  const maxWidth = Math.max(minWidth, percentileValue(valueWidths, preset.valueWidthPercentile));
  return Math.max(minWidth, Math.min(preset.maxWidth, Math.round(maxWidth)));
}

export function transposeRecordWidthsForDensity(options: TransposeRecordWidthsOptions): number[] {
  const previousWidths = options.previousWidths ?? [];
  const manualWidthIndexes = options.manualWidthIndexes ?? new Set<number>();
  return Array.from({ length: options.records.length }, (_, index) => {
    if (manualWidthIndexes.has(index) && previousWidths[index] !== undefined) return previousWidths[index];
    const record = "read" in options.records ? options.records.read(index) : options.records[index];
    return calculateTransposeRecordWidth(record, options.density, options.showZeroWidthChars);
  });
}

export function averageTransposeRecordWidth(widths: readonly number[], density: ColumnWidthDensity): number {
  if (widths.length === 0) return defaultTransposeRecordWidth(density);
  return widths.reduce((sum, width) => sum + width, 0) / widths.length;
}

export interface TransposeScrollLeftOptions {
  recordIndex: number;
  totalRecords: number;
  viewportWidth: number;
  pinnedWidth: number;
  recordWidth: number;
  recordOffsets?: readonly number[];
  currentScrollLeft?: number;
  alignment?: TransposeScrollAlignment;
  endSpacerWidth?: number;
}

export type TransposeScrollAlignment = "start" | "nearest";

export interface TransposeEndAlignmentSpacerOptions {
  viewportWidth: number;
  pinnedWidth: number;
  recordsWidth: number;
  lastRecordWidth: number;
}

export interface TransposeRecordIndexesForModeOptions {
  multiRow: boolean;
  activeRecordIndex: number | null;
  totalRecords: number;
  visibleRecordIndexes: number[];
}

export interface AutoTransposeSingleRowOptions {
  enabled: boolean;
  preserveTranspose: boolean;
  rowCount: number;
  columnCount: number;
}

export function nextTransposeState(showTranspose: boolean, transposeRowIndex: number | null, requestedRowIndex: number): DataGridTransposeState {
  if (showTranspose && transposeRowIndex === requestedRowIndex) {
    return { showTranspose: false, transposeRowIndex: null };
  }
  return { showTranspose: true, transposeRowIndex: requestedRowIndex };
}

export function restoreDataGridAfterTranspose(options: {
  scroller: Pick<HTMLElement, "scrollTop" | "scrollLeft" | "scrollHeight" | "scrollWidth" | "clientHeight" | "clientWidth"> | null;
  scrollLeftBeforeTranspose: number;
  scrollTopBeforeTranspose?: number;
  attachCanvasResizeObserver: () => void;
  refreshGridScrollerMetrics: () => void;
}) {
  if (!options.scroller) return;
  if (options.scrollTopBeforeTranspose !== undefined) {
    options.scroller.scrollTop = Math.max(0, Math.min(Math.max(0, options.scroller.scrollHeight - options.scroller.clientHeight), options.scrollTopBeforeTranspose));
  }
  options.scroller.scrollLeft = restoredDataGridScrollLeft(options.scrollLeftBeforeTranspose, options.scroller.scrollWidth, options.scroller.clientWidth);
  options.attachCanvasResizeObserver();
  options.refreshGridScrollerMetrics();
}

export function nextContextTransposeState(options: ContextTransposeStateOptions): DataGridTransposeState {
  const anchorRowIndex = transposeAnchorRowIndex(options);
  return nextTransposeState(options.showTranspose, options.transposeRowIndex, anchorRowIndex);
}

export function nextKeyboardTransposeState(options: KeyboardTransposeStateOptions): DataGridTransposeState {
  if (options.showTranspose) return { showTranspose: false, transposeRowIndex: null };
  if (options.rowIds.length === 0) return { showTranspose: false, transposeRowIndex: null };
  const requestedRowIndex = Math.max(0, Math.min(options.rowIds.length - 1, options.requestedRowIndex));
  const anchorRowIndex = transposeAnchorRowIndex({ ...options, requestedRowIndex });
  return { showTranspose: true, transposeRowIndex: anchorRowIndex };
}

export function nextAppendedTransposeState(showTranspose: boolean, totalRecords: number): DataGridTransposeState {
  if (!showTranspose || totalRecords <= 0) return { showTranspose: false, transposeRowIndex: null };
  return { showTranspose: true, transposeRowIndex: totalRecords - 1 };
}

export function nextTransposeStateForRecordCount(showTranspose: boolean, transposeRowIndex: number | null, totalRecords: number): DataGridTransposeState {
  if (!showTranspose || totalRecords <= 0) return { showTranspose: false, transposeRowIndex: null };
  const requestedRowIndex = transposeRowIndex ?? 0;
  return {
    showTranspose: true,
    transposeRowIndex: Math.max(0, Math.min(totalRecords - 1, requestedRowIndex)),
  };
}

export function shouldAutoTransposeSingleRow(options: AutoTransposeSingleRowOptions): boolean {
  return options.enabled && !options.preserveTranspose && options.rowCount === 1 && options.columnCount > 1;
}

export function buildTransposeRows<T>(options: BuildTransposeRowsOptions<T>): Array<DataGridTransposeRow<T>> {
  return options.columns.map((column, columnIndex) => {
    return {
      id: `${columnIndex}:${column}`,
      column,
      type: options.types?.[columnIndex] || options.typeByColumn?.get(column) || "",
      ...(options.comments ? { comment: options.comments[columnIndex] || "" } : {}),
      values: options.records.map((record, recordIndex) => {
        const value = record[columnIndex] as T;
        return {
          value,
          display: options.displayValue(value, column, columnIndex, recordIndex),
          isNull: value === null,
        };
      }),
    };
  });
}

export function buildVisibleTransposeRows<T>(options: BuildVisibleTransposeRowsOptions<T>): Array<DataGridVisibleTransposeRow<T>> {
  const records = options.recordIndexes.map((index) => (typeof options.records === "function" ? options.records(index) : options.records[index]));
  return options.columns.map((column, columnIndex) => {
    return {
      id: `${columnIndex}:${column}`,
      column,
      type: options.types?.[columnIndex] || options.typeByColumn?.get(column) || "",
      ...(options.comments ? { comment: options.comments[columnIndex] || "" } : {}),
      values: options.recordIndexes.flatMap((recordIndex, position) => {
        const record = records[position];
        if (!record) return [];
        const valueIndex = options.valueIndexes?.[columnIndex] ?? columnIndex;
        const value = record[valueIndex] as T;
        return [
          {
            recordIndex,
            valueIndex,
            value,
            display: options.displayValue(value, column, columnIndex, recordIndex),
            isNull: value === null,
          },
        ];
      }),
    };
  });
}

export function visibleTransposeRecordWindow(options: TransposeRecordWindowOptions): TransposeRecordWindow {
  if (options.totalRecords <= 0 || options.recordWidth <= 0) {
    return { start: 0, end: 0, beforeWidth: 0, afterWidth: 0 };
  }

  const overscan = options.overscan ?? 2;
  const recordScrollLeft = Math.max(0, options.scrollLeft);
  const recordViewportWidth = Math.max(0, options.viewportWidth - options.pinnedWidth);
  if (options.recordOffsets?.length === options.totalRecords + 1) {
    const offsets = options.recordOffsets;
    // Find the first record ending after the left edge and the first
    // record starting at or beyond the right edge. Widths are positive.
    const boundary = (edge: number, strict: boolean) => {
      let low = 1,
        high = options.totalRecords;
      while (low < high) {
        const mid = low + Math.floor((high - low) / 2);
        if (strict ? offsets[mid] <= edge : offsets[mid] < edge) low = mid + 1;
        else high = mid;
      }
      return low;
    };
    const firstVisible = boundary(recordScrollLeft, true) - 1;
    const firstAfterViewport = Math.max(firstVisible + 1, boundary(recordScrollLeft + recordViewportWidth, false));
    const start = Math.max(0, firstVisible - overscan);
    const end = Math.min(options.totalRecords, firstAfterViewport + overscan);
    const totalWidth = offsets[options.totalRecords];
    return {
      start,
      end,
      beforeWidth: offsets[start],
      afterWidth: Math.max(0, totalWidth - offsets[end]),
    };
  }
  const start = Math.max(0, Math.floor(recordScrollLeft / options.recordWidth) - overscan);
  const end = Math.min(options.totalRecords, Math.ceil((recordScrollLeft + recordViewportWidth) / options.recordWidth) + overscan + 1);

  return {
    start,
    end,
    beforeWidth: start * options.recordWidth,
    afterWidth: Math.max(0, (options.totalRecords - end) * options.recordWidth),
  };
}

export function transposeRecordIndexesForMode(options: TransposeRecordIndexesForModeOptions): number[] {
  if (options.totalRecords <= 0) return [];
  if (options.multiRow) return options.visibleRecordIndexes;
  const requested = options.activeRecordIndex ?? 0;
  return [Math.max(0, Math.min(options.totalRecords - 1, requested))];
}

export function transposeAnchorRowIndex(options: TransposeAnchorOptions): number {
  return Math.max(0, Math.min(options.rowIds.length - 1, options.requestedRowIndex));
}

export function transposeFieldWidth(columns: string[], options: TransposeFieldWidthOptions = {}): number {
  const density = options.density ?? "standard";
  const preset = COLUMN_WIDTH_DENSITY_PRESETS[density];
  const minWidth = options.minWidth ?? minTransposeFieldWidth(density);
  const maxWidth = options.maxWidth ?? densityScaledWidth(TRANSPOSE_FIELD_MAX_WIDTH, density);
  const charWidth = options.charWidth ?? preset.charWidth;
  const padding = options.padding ?? preset.cellPadding + 4;
  const longest = columns.reduce((max, column) => Math.max(max, column.length), 0);
  return Math.min(maxWidth, Math.max(minWidth, Math.ceil(longest * charWidth + padding)));
}

export function transposeEndAlignmentSpacerWidth(options: TransposeEndAlignmentSpacerOptions): number {
  const recordViewportWidth = Math.max(0, options.viewportWidth - options.pinnedWidth);
  if (Math.max(0, options.recordsWidth) <= recordViewportWidth) return 0;
  return Math.max(0, recordViewportWidth - Math.max(0, options.lastRecordWidth));
}

export function transposeScrollLeftForRecord(options: TransposeScrollLeftOptions): number {
  if (options.recordWidth <= 0 || options.totalRecords <= 0) return 0;
  const recordIndex = Math.max(0, Math.min(options.totalRecords - 1, options.recordIndex));
  const offsets = options.recordOffsets?.length === options.totalRecords + 1 ? options.recordOffsets : undefined;
  const recordStart = offsets ? offsets[recordIndex] : recordIndex * options.recordWidth;
  const recordEnd = offsets ? offsets[recordIndex + 1] : recordStart + options.recordWidth;
  const recordsWidth = offsets ? offsets[options.totalRecords] : options.totalRecords * options.recordWidth;
  const recordViewportWidth = Math.max(0, options.viewportWidth - options.pinnedWidth);
  const currentScrollLeft = Math.max(0, options.currentScrollLeft ?? recordStart);
  const desired = options.alignment === "start" ? recordStart : recordStart < currentScrollLeft ? recordStart : recordEnd > currentScrollLeft + recordViewportWidth ? recordEnd - recordViewportWidth : currentScrollLeft;
  const totalWidth = options.pinnedWidth + recordsWidth + Math.max(0, options.endSpacerWidth ?? 0);
  const maxScrollLeft = Math.max(0, totalWidth - options.viewportWidth);
  return Math.max(0, Math.min(desired, maxScrollLeft));
}

export interface TransposeScrollTopForFieldOptions {
  fieldIndex: number;
  totalFields: number;
  rowHeight: number;
  viewportHeight: number;
  currentScrollTop?: number;
  alignment?: TransposeScrollAlignment;
}

export function transposeScrollTopForField(options: TransposeScrollTopForFieldOptions): number {
  if (options.rowHeight <= 0 || options.totalFields <= 0) return 0;
  const fieldIndex = Math.max(0, Math.min(options.totalFields - 1, options.fieldIndex));
  const fieldStart = fieldIndex * options.rowHeight;
  const fieldEnd = fieldStart + options.rowHeight;
  const viewportHeight = Math.max(0, options.viewportHeight);
  const currentScrollTop = Math.max(0, options.currentScrollTop ?? fieldStart);
  const desired = options.alignment === "start" ? fieldStart : fieldStart < currentScrollTop ? fieldStart : fieldEnd > currentScrollTop + viewportHeight ? fieldEnd - viewportHeight : currentScrollTop;
  const maxScrollTop = Math.max(0, options.totalFields * options.rowHeight - viewportHeight);
  return Math.max(0, Math.min(desired, maxScrollTop));
}
