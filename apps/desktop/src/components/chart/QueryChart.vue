<script setup lang="ts">
import { ref, computed, watch } from "vue";
import { useI18n } from "vue-i18n";
import { use } from "echarts/core";
import { CanvasRenderer } from "echarts/renderers";
import { LineChart, BarChart, PieChart } from "echarts/charts";
import { GridComponent, TooltipComponent, LegendComponent } from "echarts/components";
import VChart from "vue-echarts";
import { BarChart3, Check, ChevronDown, Settings2 } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import type { QueryResult } from "@/types/database";
import { useTheme } from "@/composables/useTheme";
import { useSettingsStore } from "@/stores/settingsStore";
import { uiMotionEnabled } from "@/lib/app/appMotion";
import { axisColumnLabel, chartableColumnIndexes, buildQueryChartOption, queryChartGroups, MAX_GROUPED_CHART_SERIES, toChartTimestamp, type ChartType, type TimestampUnit, type XAxisType, type YAxisType } from "@/lib/dataGrid/chartData";

use([CanvasRenderer, LineChart, BarChart, PieChart, GridComponent, TooltipComponent, LegendComponent]);

const props = defineProps<{
  result: QueryResult;
}>();

const { t } = useI18n();
const { isDark } = useTheme();
const settings = useSettingsStore();

const QUERY_CHART_SHOW_LABELS_KEY = "dbx-query-chart-show-labels";
const QUERY_CHART_SHOW_SYMBOL_KEY = "dbx-query-chart-show-symbol";
const QUERY_CHART_TIMESTAMP_UNIT_KEY = "dbx-query-chart-timestamp-unit";
const QUERY_CHART_STEP_LINE_KEY = "dbx-query-chart-step-line";

function readShowLabelsPreference(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(QUERY_CHART_SHOW_LABELS_KEY) === "true";
  } catch {
    return false;
  }
}

// Point markers are off unless the user asks for them.
function readShowSymbolPreference(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(QUERY_CHART_SHOW_SYMBOL_KEY) === "true";
  } catch {
    return false;
  }
}

const TIMESTAMP_UNITS: TimestampUnit[] = ["auto", "s", "ms", "us", "ns"];

function readTimestampUnitPreference(): TimestampUnit {
  try {
    const saved = typeof localStorage !== "undefined" ? localStorage.getItem(QUERY_CHART_TIMESTAMP_UNIT_KEY) : null;
    return saved && TIMESTAMP_UNITS.includes(saved as TimestampUnit) ? (saved as TimestampUnit) : "auto";
  } catch {
    return "auto";
  }
}

function readStepLinePreference(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(QUERY_CHART_STEP_LINE_KEY) === "true";
  } catch {
    return false;
  }
}

const chartType = ref<ChartType>("bar");
// Keep data shapes explicit: no silent auto-detection. The user picks the
// axis that matches what the data actually means.
const xAxisType = ref<XAxisType>("category");
const yAxisType = ref<YAxisType>("value");
const smoothOverride = ref<boolean | null>(null);
const settingsOpen = ref(false);
const xColumnIndex = ref(0);
const yColumnIndexes = ref<number[]>([]);
const groupColumnValue = ref("none");
const columnsAsXAxis = ref(false);
const showLabels = ref(readShowLabelsPreference());
const showSymbol = ref(readShowSymbolPreference());
const timestampUnit = ref<TimestampUnit>(readTimestampUnitPreference());
const stepLine = ref(readStepLinePreference());

watch(showLabels, (val) => {
  try {
    localStorage.setItem(QUERY_CHART_SHOW_LABELS_KEY, String(val));
  } catch {
    // ignore
  }
});

watch(showSymbol, (val) => {
  try {
    localStorage.setItem(QUERY_CHART_SHOW_SYMBOL_KEY, String(val));
  } catch {
    // ignore
  }
});

watch(timestampUnit, (val) => {
  try {
    localStorage.setItem(QUERY_CHART_TIMESTAMP_UNIT_KEY, val);
  } catch {
    // ignore
  }
});

watch(stepLine, (val) => {
  try {
    localStorage.setItem(QUERY_CHART_STEP_LINE_KEY, String(val));
  } catch {
    // ignore
  }
});

const numericColumnIndexes = computed(() => chartableColumnIndexes(props.result));
const canPlotColumns = computed(() => chartType.value === "line" && props.result.rows.length === 1 && numericColumnIndexes.value.length > 1);
const plotColumns = computed(() => canPlotColumns.value && columnsAsXAxis.value);

const allColumnOptions = computed(() => props.result.columns.map((_, index) => ({ index, label: axisColumnLabel(props.result.columns, index) })));
const groupColumnOptions = computed(() => allColumnOptions.value.filter(({ index }) => index !== xColumnIndex.value && !yColumnIndexes.value.includes(index)));
const canGroup = computed(() => chartType.value !== "pie" && !plotColumns.value && props.result.rows.length > 1 && groupColumnOptions.value.length > 0);
const groups = computed(() => {
  if (!canGroup.value || groupColumnValue.value === "none") return undefined;
  return queryChartGroups(props.result, Number(groupColumnValue.value), yColumnIndexes.value.length);
});
watch(groupColumnOptions, (options) => {
  if (!options.some(({ index }) => String(index) === groupColumnValue.value)) groupColumnValue.value = "none";
});

const numericColumnOptions = computed(() => numericColumnIndexes.value.map((index) => ({ index, label: axisColumnLabel(props.result.columns, index) })));
const xColumnValue = computed({
  get: () => String(xColumnIndex.value),
  set: (value: string) => {
    const index = Number(value);
    if (Number.isInteger(index) && index >= 0 && index < props.result.columns.length) {
      xColumnIndex.value = index;
    }
  },
});
const xAxisTypeValue = computed({
  get: () => xAxisType.value,
  set: (value: string) => {
    if (value === "category" || value === "time") xAxisType.value = value;
  },
});
const xAxisTypeOptions: { value: XAxisType; labelKey: string }[] = [
  { value: "category", labelKey: "chart.xAxisCategory" },
  { value: "time", labelKey: "chart.xAxisTime" },
];
const timestampUnitValue = computed({
  get: () => timestampUnit.value,
  set: (value: string) => {
    if (TIMESTAMP_UNITS.includes(value as TimestampUnit)) timestampUnit.value = value as TimestampUnit;
  },
});
const timestampUnitOptions: { value: TimestampUnit; labelKey: string }[] = [
  { value: "auto", labelKey: "chart.timestampUnitAuto" },
  { value: "s", labelKey: "chart.timestampUnitSecond" },
  { value: "ms", labelKey: "chart.timestampUnitMillisecond" },
  { value: "us", labelKey: "chart.timestampUnitMicrosecond" },
  { value: "ns", labelKey: "chart.timestampUnitNanosecond" },
];
const yAxisTypeValue = computed({
  get: () => yAxisType.value,
  set: (value: string) => {
    if (value === "value" || value === "log") yAxisType.value = value;
  },
});
const yAxisTypeOptions: { value: YAxisType; labelKey: string }[] = [
  { value: "value", labelKey: "chart.yAxisValue" },
  { value: "log", labelKey: "chart.yAxisLog" },
];
// The single-row column mode plots column names, so it is always categorical.
const effectiveXAxisType = computed<XAxisType>(() => (plotColumns.value ? "category" : xAxisType.value));
// A time axis with no parseable X values renders as an empty chart. Tell the
// user instead of showing a blank canvas, without blocking the choice (the
// data may need an explicit timestamp unit).
const timeAxisHasNoData = computed(() => {
  if (chartType.value === "pie" || effectiveXAxisType.value !== "time" || xColumnIndex.value < 0 || xColumnIndex.value >= props.result.columns.length) return false;
  return !props.result.rows.some((row) => toChartTimestamp(row[xColumnIndex.value], timestampUnit.value) !== null);
});
// null = let buildQueryChartOption decide (straight on time axes, smooth on category axes).
// Steps and smoothing are mutually exclusive, so the switch follows that too.
const effectiveSmooth = computed(() => (stepLine.value ? false : (smoothOverride.value ?? (chartType.value === "line" && effectiveXAxisType.value === "category"))));
const smoothValue = computed({
  get: () => effectiveSmooth.value,
  set: (value: boolean) => {
    smoothOverride.value = value;
  },
});
const yColumnLabel = computed(() => {
  if (yColumnIndexes.value.length === 0) return "0";
  const [first, ...rest] = yColumnIndexes.value;
  const label = axisColumnLabel(props.result.columns, first);
  return rest.length > 0 ? `${label} +${rest.length}` : label;
});

watch(
  () => props.result,
  () => {
    columnsAsXAxis.value = false;
    groupColumnValue.value = "none";
    const cols = props.result.columns;
    const numCols = numericColumnIndexes.value;
    xColumnIndex.value = cols.findIndex((_, index) => !numCols.includes(index));
    if (xColumnIndex.value < 0) xColumnIndex.value = cols.length > 0 ? 0 : -1;
    yColumnIndexes.value = numCols.length > 0 ? [numCols[0]] : [];
  },
  { immediate: true },
);

function toggleYColumn(index: number) {
  const isSelected = yColumnIndexes.value.includes(index);
  if (isSelected) {
    yColumnIndexes.value = yColumnIndexes.value.filter((selected) => selected !== index);
  } else {
    yColumnIndexes.value = [...yColumnIndexes.value, index];
  }
}

const baseChartOption = computed(() => {
  if (groups.value === null) return null;
  const config = {
    chartType: chartType.value,
    xColumnIndex: xColumnIndex.value,
    yColumnIndexes: yColumnIndexes.value,
    groups: groups.value,
    showLabels: showLabels.value,
    isDark: isDark.value,
    fontFamily: settings.editorSettings.tableFontFamily,
    fontSize: settings.editorSettings.tableFontSize,
    xAxisType: effectiveXAxisType.value,
    yAxisType: yAxisType.value,
    timestampUnit: timestampUnit.value,
    smooth: smoothOverride.value ?? undefined,
    showSymbol: showSymbol.value,
    stepLine: stepLine.value,
  };
  if (!plotColumns.value) return buildQueryChartOption(props.result, config);

  const indexes = numericColumnIndexes.value.filter((index) => yColumnIndexes.value.includes(index));
  if (!indexes.length) return null;

  const result = props.result;
  const row = result.rows[0]!;
  return buildQueryChartOption(
    {
      ...result,
      columns: [t("grid.columnVisibility"), t("grid.value")],
      rows: indexes.map((index) => [axisColumnLabel(result.columns, index), row[index] ?? null]),
    },
    { ...config, xColumnIndex: 0, yColumnIndexes: [1] },
  );
});

const chartOption = computed(() => {
  const option = baseChartOption.value;
  return option && { ...option, animation: uiMotionEnabled.value };
});

const hasData = computed(() => props.result.rows.length > 0 && numericColumnIndexes.value.length > 0);
</script>

<template>
  <div class="h-full flex flex-col">
    <div v-if="!hasData" class="flex-1 flex flex-col items-center justify-center gap-2 text-muted-foreground text-sm">
      <BarChart3 class="h-10 w-10 opacity-30" />
      <span>{{ t("chart.noNumericData") }}</span>
    </div>
    <template v-else>
      <div class="shrink-0 border-b bg-muted/20 px-3 flex items-center gap-x-3 text-xs" :class="canPlotColumns || canGroup ? 'min-h-9 flex-wrap gap-y-1 py-1' : 'h-9'">
        <div class="flex items-center gap-1.5">
          <span class="text-muted-foreground">{{ t("chart.type") }}</span>
          <div class="flex gap-0.5">
            <Button v-for="ct in ['bar', 'line', 'pie'] as ChartType[]" :key="ct" size="sm" :variant="chartType === ct ? 'secondary' : 'ghost'" class="h-6 px-2 text-xs" @click="chartType = ct">
              {{ t(`chart.${ct}`) }}
            </Button>
          </div>
        </div>
        <span class="h-4 w-px bg-border" />
        <div v-if="!plotColumns" class="flex items-center gap-1.5">
          <span class="text-muted-foreground">X</span>
          <Select v-model="xColumnValue">
            <SelectTrigger class="h-6 w-auto max-w-40 border-0 bg-transparent px-1 text-xs shadow-none focus:ring-0">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem v-for="col in allColumnOptions" :key="col.index" :value="String(col.index)">{{ col.label }}</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <span v-if="!plotColumns" class="h-4 w-px bg-border" />
        <div class="flex items-center gap-1.5">
          <span class="text-muted-foreground">{{ plotColumns ? t("grid.columnVisibility") : "Y" }}</span>
          <DropdownMenu>
            <DropdownMenuTrigger as-child>
              <Button variant="ghost" size="sm" class="h-6 max-w-48 gap-1 px-2 text-xs">
                <span class="truncate">{{ yColumnLabel }}</span>
                <ChevronDown class="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent class="w-56" align="start" @close-auto-focus.prevent>
              <DropdownMenuItem
                v-for="col in numericColumnOptions"
                :key="col.index"
                role="menuitemcheckbox"
                :aria-checked="yColumnIndexes.includes(col.index)"
                class="text-xs flex items-center gap-2 cursor-pointer"
                :class="yColumnIndexes.includes(col.index) ? 'bg-primary/10' : ''"
                @select.prevent="toggleYColumn(col.index)"
              >
                <span class="flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded border" :class="yColumnIndexes.includes(col.index) ? 'border-primary bg-primary text-primary-foreground' : 'border-input'">
                  <Check v-if="yColumnIndexes.includes(col.index)" class="h-2.5 w-2.5" />
                </span>
                <span class="truncate">{{ col.label }}</span>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        <div v-if="canGroup" class="flex items-center gap-1.5 border-l pl-3">
          <span class="text-muted-foreground">{{ t("chart.groupBy") }}</span>
          <Select v-model="groupColumnValue">
            <SelectTrigger class="h-6 w-auto max-w-40 border-0 bg-transparent px-1 text-xs shadow-none focus:ring-0" :aria-label="t('chart.groupBy')">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="none">{{ t("chart.noGrouping") }}</SelectItem>
              <SelectItem v-for="col in groupColumnOptions" :key="col.index" :value="String(col.index)">{{ col.label }}</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <span class="h-4 w-px bg-border" />
        <Button v-if="canPlotColumns" size="sm" :variant="plotColumns ? 'secondary' : 'ghost'" :aria-pressed="plotColumns" class="h-6 px-2 text-xs" @click="columnsAsXAxis = !columnsAsXAxis">
          {{ t("chart.columnsAsXAxis") }}
        </Button>
        <div class="ml-auto">
          <Button size="sm" variant="ghost" class="h-6 gap-1 px-2 text-xs" data-testid="query-chart-settings-btn" @click="settingsOpen = true">
            <Settings2 class="h-3.5 w-3.5" />
            {{ t("chart.settings") }}
          </Button>
        </div>
      </div>
      <div class="flex-1 min-h-0 p-2">
        <div v-if="timeAxisHasNoData" class="flex h-full flex-col items-center justify-center gap-3 text-center" data-testid="query-chart-time-axis-empty">
          <p class="text-sm text-muted-foreground">{{ t("chart.timeAxisNoData") }}</p>
          <Button size="sm" variant="secondary" data-testid="query-chart-time-axis-empty-back" @click="xAxisType = 'category'">{{ t("chart.timeAxisNoDataBack") }}</Button>
        </div>
        <div v-else-if="groups === null" class="flex h-full items-center justify-center px-4 text-center text-sm text-muted-foreground">
          {{ t("chart.groupLimit", { max: MAX_GROUPED_CHART_SERIES }) }}
        </div>
        <VChart v-else-if="chartOption" :option="chartOption" autoresize class="h-full w-full" />
      </div>
    </template>

    <Dialog v-model:open="settingsOpen">
      <DialogContent class="sm:max-w-md" data-testid="query-chart-settings-dialog">
        <DialogHeader>
          <DialogTitle>{{ t("chart.settings") }}</DialogTitle>
        </DialogHeader>
        <div class="flex flex-col gap-4 py-2">
          <div class="flex items-center justify-between gap-3">
            <span class="text-xs text-muted-foreground">{{ t("chart.xAxisType") }}</span>
            <Select v-model="xAxisTypeValue" :disabled="plotColumns">
              <SelectTrigger class="h-8 w-32" data-testid="query-chart-x-axis-type">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem v-for="mode in xAxisTypeOptions" :key="mode.value" :value="mode.value">{{ t(mode.labelKey) }}</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <p v-if="plotColumns" class="text-[11px] text-muted-foreground" data-testid="query-chart-columns-axis-hint">{{ t("chart.columnsAsXAxisCategoryHint") }}</p>
          <div class="flex items-center justify-between gap-3">
            <span class="text-xs text-muted-foreground">{{ t("chart.timestampUnit") }}</span>
            <Select v-model="timestampUnitValue">
              <SelectTrigger class="h-8 w-32" data-testid="query-chart-timestamp-unit">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem v-for="unit in timestampUnitOptions" :key="unit.value" :value="unit.value">{{ t(unit.labelKey) }}</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <p class="text-[11px] leading-relaxed text-muted-foreground" data-testid="query-chart-time-precision-hint">{{ t("chart.timePrecisionHint") }}</p>
          <div class="flex items-center justify-between gap-3">
            <span class="text-xs text-muted-foreground">{{ t("chart.yAxisType") }}</span>
            <Select v-model="yAxisTypeValue">
              <SelectTrigger class="h-8 w-32" data-testid="query-chart-y-axis-type">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem v-for="mode in yAxisTypeOptions" :key="mode.value" :value="mode.value">{{ t(mode.labelKey) }}</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div class="flex items-center justify-between gap-3">
            <span class="text-xs text-muted-foreground">{{ t("chart.smooth") }}</span>
            <Switch v-model="smoothValue" :disabled="stepLine" data-testid="query-chart-smooth" />
          </div>
          <div class="flex items-center justify-between gap-3">
            <span class="text-xs text-muted-foreground">{{ t("chart.stepLine") }}</span>
            <Switch v-model="stepLine" data-testid="query-chart-step-line" />
          </div>
          <div class="flex items-center justify-between gap-3">
            <span class="text-xs text-muted-foreground">{{ t("chart.showSymbol") }}</span>
            <Switch v-model="showSymbol" data-testid="query-chart-show-symbol" />
          </div>
          <div class="flex items-center justify-between gap-3">
            <span class="text-xs text-muted-foreground">{{ t("chart.showLabels") }}</span>
            <Switch v-model="showLabels" data-testid="query-chart-show-labels" />
          </div>
        </div>
      </DialogContent>
    </Dialog>
  </div>
</template>
