import { computed, ref, type ComputedRef } from "vue";
import { useI18n } from "vue-i18n";
import dayjs from "dayjs";
import timezone from "dayjs/plugin/timezone";
import utc from "dayjs/plugin/utc";
import * as api from "@/lib/backend/api";
import { translateBackendError } from "@/i18n/backend-errors";
import { uuid } from "@/lib/common/utils";
import {
  applyColumnFormatter,
  columnFormatterKeys,
  defaultIoTDBTimestampFormatter,
  DataGridDateTimePatterns,
  displayTimeZoneOption,
  getSupportedTimeZoneOptions,
  normalizeColumnFormatter,
  resolveColumnFormatter,
  type ColumnFormatterConfig,
  type DateTimeFormatterUnit,
  type ForeignKeyDisplayFilterConfig,
  type ForeignKeyDisplayKeyPair,
} from "@/lib/dataGrid/columnFormatter";
import { filterModeNeedsValue, filterModeUsesRange } from "@/lib/dataGrid/dataGridColumnFilter";
import type { DataGridContextFilterMode } from "@/lib/dataGrid/dataGridSql";
import { displayCellValue, type CellValue } from "@/lib/dataGrid/cellValue";
import { isBinaryColumnFormat, isBinaryFormattableColumnType } from "@/lib/dataGrid/binaryCellDownload";
import { findMatchingForeignKeyDisplayAssociation, foreignKeyDisplayTargetValidation, manualReferenceColumnValidation, manualReferenceKeyColumns, reconcileManualReferenceColumn, type ManualReferenceMetadataStatus } from "@/lib/dataGrid/dataGridForeignKeyDisplay";
import { foreignKeyColumnLookupKey, foreignKeyPairForColumn, formatForeignKeyTargetLabel, type ForeignKeyAssociation, type ForeignKeyIdentifierMatchOptions } from "@/lib/dataGrid/dataGridForeignKeyNavigation";
import type { ColumnInfo, DatabaseType, QueryResultSourceColumnRef, ReferenceKeyInfo } from "@/types/database";
import { useSettingsStore } from "@/stores/settingsStore";

dayjs.extend(utc);
dayjs.extend(timezone);

export const CUSTOM_FORMATTER_NEW = "__new";

type FormatterDraftKind = Exclude<ColumnFormatterConfig["kind"], "custom-ref" | "iotdb-timestamp">;
type SettingsStore = ReturnType<typeof useSettingsStore>;

interface FormatterResult {
  columns: string[];
  column_types?: Array<string | null | undefined>;
  rows: CellValue[][];
}

interface FormatterTableMeta {
  catalog?: string;
  database?: string;
  schema?: string;
  tableName: string;
}

export interface DataGridColumnFormatterProps {
  result: FormatterResult;
  connectionId?: string;
  database?: string;
  executionDatabase?: string;
  schema?: string;
  sourceColumns?: Array<string | undefined>;
  queryDisplaySourceColumns?: Array<QueryResultSourceColumnRef | undefined>;
  resultColumnTypeLabels?: Array<string | undefined>;
  tableMeta?: FormatterTableMeta;
}

export interface DataGridColumnFormatterOptions {
  props: DataGridColumnFormatterProps;
  settingsStore: SettingsStore;
  resolvedDatabaseType: ComputedRef<DatabaseType | undefined>;
  resolvedConnectionUrlParams: ComputedRef<string | undefined>;
  tableColumnForGridColumn: (columnIndex: number) => ColumnInfo | undefined;
  foreignKeyAssociationsForColumn: (columnIndex: number) => ForeignKeyAssociation[];
  sourceColumnNameForColumn?: (columnIndex: number) => string | undefined;
  sourceColumnsForColumn?: (columnIndex: number) => string[];
  databaseTreeHierarchy?: ComputedRef<boolean>;
  identifierOptions?: () => ForeignKeyIdentifierMatchOptions | undefined;
  fetchForeignKeys: () => Promise<void>;
  displayRowRefs: ComputedRef<readonly unknown[]>;
  displayItemAt: (rowIndex: number) => { data: CellValue[] } | undefined;
  shouldIgnoreHeaderPanelClose: (columnIndex: number, openColumn: number | null) => boolean;
  formatForeignKeyCellDisplay: (value: CellValue, columnIndex: number, row?: readonly CellValue[]) => string;
  toast?: (message: string, duration?: number) => void;
}

export function useDataGridColumnFormatter(options: DataGridColumnFormatterOptions) {
  const { t } = useI18n();
  const { props, settingsStore } = options;
  const formatterOpenColumn = ref<number | null>(null);
  const formatterKind = ref<FormatterDraftKind>("datetime");
  const formatterDateUnit = ref<DateTimeFormatterUnit>("auto");
  const formatterDatetimePattern = ref("YYYY-MM-DD HH:mm:ss");
  const formatterDateTimezone = ref(dayjs.tz.guess() || "UTC");
  const timezoneOptions = getSupportedTimeZoneOptions(Intl as typeof Intl & { supportedValuesOf?: (key: "timeZone") => string[] }, formatterDateTimezone.value);
  const formatterJsonPath = ref("$.user.name");
  const formatterMaskPrefix = ref(4);
  const formatterMaskSuffix = ref(4);
  const formatterNumberGrouping = ref(false);
  const formatterNumberDecimalPlaces = ref<number | string>("");
  const formatterCustomId = ref(CUSTOM_FORMATTER_NEW);
  const formatterCustomCapturedDeleteVersion = ref<number>();
  const formatterCustomName = ref("");
  const formatterCustomTemplate = ref("${value}");
  const formatterCustomDeleteOpen = ref(false);
  const formatterCustomDeleteLoading = ref(false);
  const formatterCustomDeleteId = ref("");
  const formatterCustomDeleteName = ref("");
  const formatterForeignKeyRefSchema = ref("");
  const formatterForeignKeyRefTable = ref("");
  const formatterForeignKeyRefColumn = ref("");
  const formatterForeignKeyDisplayColumn = ref("");
  const formatterForeignKeyManual = ref(false);
  const formatterForeignKeyAssociations = ref<ForeignKeyAssociation[]>([]);
  const formatterForeignKeyAssociationIndex = ref(0);
  const formatterForeignKeyExtraPairs = ref<ForeignKeyDisplayKeyPair[]>([]);
  const formatterForeignKeySchemas = ref<string[]>([]);
  const formatterForeignKeyTables = ref<string[]>([]);
  const formatterForeignKeyColumns = ref<ColumnInfo[]>([]);
  const formatterForeignKeyReferenceKeys = ref<ReferenceKeyInfo[]>([]);
  const formatterForeignKeyReferenceMetadataStatus = ref<ManualReferenceMetadataStatus>("loading");
  const formatterForeignKeySchemasLoading = ref(false);
  const formatterForeignKeyTablesLoading = ref(false);
  const formatterForeignKeyColumnsLoading = ref(false);
  const formatterForeignKeyTargetError = ref("");
  const formatterForeignKeyColumnsError = ref("");
  const formatterForeignKeyReferenceMetadataError = ref("");
  const formatterForeignKeyFilterEnabled = ref(false);
  const formatterForeignKeyFilterColumn = ref("");
  const formatterForeignKeyFilterMode = ref<DataGridContextFilterMode>("equals");
  const formatterForeignKeyFilterValue = ref("");
  const formatterForeignKeyFilterEndValue = ref("");
  let formatterForeignKeyColumnsRequest = 0;
  let formatterForeignKeyTargetRequest = 0;

  function currentOpenSourceColumnName(columnIndex = formatterOpenColumn.value): string {
    if (columnIndex === null || columnIndex < 0) return "";
    return options.sourceColumnNameForColumn?.(columnIndex) || props.queryDisplaySourceColumns?.[columnIndex]?.sourceColumn || props.sourceColumns?.[columnIndex] || props.result.columns[columnIndex] || "";
  }

  const formatterForeignKeySelectedAssociation = computed<ForeignKeyAssociation | undefined>(() => formatterForeignKeyAssociations.value[formatterForeignKeyAssociationIndex.value]);
  const formatterForeignKeyAutoPairs = computed<ForeignKeyDisplayKeyPair[]>(() => {
    const association = formatterForeignKeySelectedAssociation.value;
    if (!association) return [];
    return association.columnPairs.map((pair) => ({ sourceColumn: pair.column, refColumn: pair.ref_column }));
  });
  const formatterForeignKeyTargetLabel = computed(() => {
    const association = formatterForeignKeySelectedAssociation.value;
    const currentSchema = props.tableMeta?.schema || props.schema;
    if (association) {
      return formatForeignKeyTargetLabel(association, currentSchema, options.identifierOptions?.());
    }
    const schemaPrefix = formatterForeignKeyRefSchema.value ? `${formatterForeignKeyRefSchema.value}.` : "";
    return `${schemaPrefix}${formatterForeignKeyRefTable.value}.${formatterForeignKeyRefColumn.value}`;
  });
  const formatterForeignKeyAssociationOptions = computed(() => {
    const currentSchema = props.tableMeta?.schema || props.schema;
    const idOpts = options.identifierOptions?.();
    return formatterForeignKeyAssociations.value.map((association, index) => ({
      value: String(index),
      label: formatForeignKeyTargetLabel(association, currentSchema, idOpts) + (association.virtual ? ` (${t("grid.virtualForeignKeyBadge")})` : ""),
    }));
  });
  const formatterForeignKeyAvailableSourceColumns = computed(() => {
    const columnIndex = formatterOpenColumn.value;
    if (columnIndex === null || columnIndex < 0) return [];
    const idOpts = options.identifierOptions?.();
    const currentKey = foreignKeyColumnLookupKey(currentOpenSourceColumnName(columnIndex), idOpts);
    const all = options.sourceColumnsForColumn?.(columnIndex) ?? props.result.columns.filter(Boolean);
    return all.filter((col) => foreignKeyColumnLookupKey(col, idOpts) !== currentKey);
  });
  const formatterForeignKeyExtraRefColumns = computed(() => formatterForeignKeyExtraPairs.value.map((pair) => pair.refColumn.trim()).filter(Boolean));
  const formatterForeignKeyManualHasDuplicatePairs = computed(() => {
    if (!formatterForeignKeyManual.value || formatterForeignKeyExtraPairs.value.length === 0) return false;
    const idOpts = options.identifierOptions?.();
    const seenSource = new Set<string>();
    const currentSourceKey = foreignKeyColumnLookupKey(currentOpenSourceColumnName(), idOpts);
    if (currentSourceKey) seenSource.add(currentSourceKey);
    const seenRef = new Set<string>();
    if (formatterForeignKeyRefColumn.value.trim()) seenRef.add(formatterForeignKeyRefColumn.value.trim());
    for (const pair of formatterForeignKeyExtraPairs.value) {
      const sourceKey = foreignKeyColumnLookupKey(pair.sourceColumn, idOpts);
      if (sourceKey) {
        if (seenSource.has(sourceKey)) return true;
        seenSource.add(sourceKey);
      }
      const refCol = pair.refColumn.trim();
      if (refCol) {
        if (seenRef.has(refCol)) return true;
        seenRef.add(refCol);
      }
    }
    return false;
  });
  const formatterForeignKeyManualPairsComplete = computed(() => formatterForeignKeyExtraPairs.value.every((pair) => !!pair.sourceColumn.trim() && !!pair.refColumn.trim()));

  const formatterForeignKeyReferenceFilter = computed<ForeignKeyDisplayFilterConfig | undefined>(() =>
    formatterForeignKeyFilterEnabled.value
      ? {
          column: formatterForeignKeyFilterColumn.value,
          mode: formatterForeignKeyFilterMode.value,
          value: formatterForeignKeyFilterValue.value,
          endValue: formatterForeignKeyFilterEndValue.value,
        }
      : undefined,
  );
  const formatterForeignKeyReferenceColumns = computed(() =>
    formatterForeignKeyManual.value ? manualReferenceKeyColumns(formatterForeignKeyColumns.value, formatterForeignKeyReferenceKeys.value, formatterForeignKeyReferenceFilter.value, formatterForeignKeyExtraRefColumns.value) : formatterForeignKeyColumns.value,
  );
  const formatterForeignKeyReferenceValidation = computed(() => {
    if (formatterForeignKeyManual.value) {
      return manualReferenceColumnValidation(formatterForeignKeyColumns.value, formatterForeignKeyReferenceKeys.value, formatterForeignKeyRefColumn.value, formatterForeignKeyReferenceMetadataStatus.value, formatterForeignKeyReferenceFilter.value, formatterForeignKeyExtraRefColumns.value);
    }
    if (formatterForeignKeySelectedAssociation.value?.virtual) {
      return foreignKeyDisplayTargetValidation(
        formatterForeignKeyColumns.value,
        formatterForeignKeyReferenceKeys.value,
        formatterForeignKeyAutoPairs.value.map((pair) => pair.refColumn),
        formatterForeignKeyReferenceMetadataStatus.value,
      );
    }
    return "valid" as const;
  });
  const savedCustomFormatters = computed(() => Object.values(settingsStore.editorSettings.customColumnFormatters).sort((left, right) => left.name.localeCompare(right.name)));

  // Every header, cell format and menu asks for a column's keys several times per render, and building them
  // is a database x schema x column product of string concatenations. Resolve all columns once per input change.
  const formatterKeysByColumn = computed<string[][]>(() => {
    const connectionId = props.connectionId;
    if (!connectionId) return [];
    const databaseType = options.resolvedDatabaseType.value;
    return props.result.columns.map((resultColumn, columnIndex) =>
      resultColumn
        ? columnFormatterKeys({
            connectionId,
            database: props.database,
            schema: props.schema,
            databaseType,
            resultColumn,
            sourceColumn: props.sourceColumns?.[columnIndex],
            displaySource: props.queryDisplaySourceColumns?.[columnIndex],
            tableMeta: props.tableMeta,
          })
        : [],
    );
  });

  function formatterKeysForColumn(columnIndex: number): string[] {
    return formatterKeysByColumn.value[columnIndex] ?? [];
  }

  function formatterKeyForColumn(columnIndex: number): string | null {
    return formatterKeysForColumn(columnIndex)[0] ?? null;
  }

  function savedColumnFormatterEntry(columnIndex: number): { key: string; formatter: ColumnFormatterConfig } | undefined {
    for (const key of formatterKeysForColumn(columnIndex)) {
      const formatter = settingsStore.editorSettings.columnFormatters[key];
      if (formatter) return { key, formatter };
    }
    return undefined;
  }

  function canFormatBinaryColumn(columnIndex: number): boolean {
    const resultType = props.result.column_types?.[columnIndex];
    const sourceType = options.tableColumnForGridColumn(columnIndex)?.data_type;
    const displayType = props.resultColumnTypeLabels?.[columnIndex];
    return [resultType, sourceType, displayType].some((type) => isBinaryFormattableColumnType(type));
  }

  function columnFormatter(columnIndex: number): ColumnFormatterConfig | undefined {
    const columnType = props.result.column_types?.[columnIndex] ?? options.tableColumnForGridColumn(columnIndex)?.data_type;
    const saved = savedColumnFormatterEntry(columnIndex)?.formatter;
    const savedFormatter = saved && (!isBinaryColumnFormat(saved.kind) || canFormatBinaryColumn(columnIndex)) ? saved : undefined;
    const configured = resolveColumnFormatter(savedFormatter, settingsStore.editorSettings.customColumnFormatters, {
      pattern: settingsStore.editorSettings.globalDateTimeDisplayFormat,
      columnType,
    });
    if (savedFormatter && configured) return configured;
    return defaultIoTDBTimestampFormatter(options.resolvedDatabaseType.value, columnType, options.resolvedConnectionUrlParams.value) ?? configured;
  }

  function savedColumnFormatter(columnIndex: number): ColumnFormatterConfig | undefined {
    return savedColumnFormatterEntry(columnIndex)?.formatter;
  }

  function columnHasFormatter(columnIndex: number): boolean {
    return !!columnFormatter(columnIndex);
  }

  function currentFormatterDraft(): ColumnFormatterConfig {
    if (formatterKind.value === "number") {
      return { kind: "number", useGrouping: formatterNumberGrouping.value, decimalPlaces: formatterNumberDecimalPlaces.value === "" ? undefined : Number(formatterNumberDecimalPlaces.value) };
    }
    if (formatterKind.value === "json-path") return { kind: "json-path", path: formatterJsonPath.value.trim() || "$" };
    if (isBinaryColumnFormat(formatterKind.value)) return { kind: formatterKind.value };
    if (formatterKind.value === "mask") {
      return { kind: "mask", prefix: Math.max(0, Math.floor(Number(formatterMaskPrefix.value) || 0)), suffix: Math.max(0, Math.floor(Number(formatterMaskSuffix.value) || 0)) };
    }
    if (formatterKind.value === "custom-template") return { kind: "custom-template", template: formatterCustomTemplate.value.trim() || "${value}" };
    if (formatterKind.value === "foreign-key-display") {
      const keyPairs: ForeignKeyDisplayKeyPair[] = formatterForeignKeyManual.value
        ? [{ sourceColumn: currentOpenSourceColumnName(), refColumn: formatterForeignKeyRefColumn.value }, ...formatterForeignKeyExtraPairs.value.map((pair) => ({ sourceColumn: pair.sourceColumn, refColumn: pair.refColumn }))]
        : formatterForeignKeyAutoPairs.value.map((pair) => ({ ...pair }));
      return {
        kind: "foreign-key-display",
        referenceMode: formatterForeignKeyManual.value ? "manual" : "foreign-key",
        refSchema: formatterForeignKeyRefSchema.value || undefined,
        refTable: formatterForeignKeyRefTable.value,
        keyPairs,
        displayColumn: formatterForeignKeyDisplayColumn.value,
        filter: formatterForeignKeyFilterEnabled.value
          ? {
              column: formatterForeignKeyFilterColumn.value,
              mode: formatterForeignKeyFilterMode.value,
              value: formatterForeignKeyFilterValue.value,
              endValue: formatterForeignKeyFilterEndValue.value,
            }
          : undefined,
      };
    }
    return { kind: "datetime", unit: formatterDateUnit.value, pattern: formatterDatetimePattern.value, timezone: formatterDateTimezone.value };
  }

  function loadFormatterDraft(formatter: ColumnFormatterConfig | undefined, columnIndex?: number) {
    formatterForeignKeyManual.value = false;
    formatterForeignKeyAssociations.value = [];
    formatterForeignKeyAssociationIndex.value = 0;
    formatterForeignKeyExtraPairs.value = [];
    formatterForeignKeyRefSchema.value = "";
    formatterForeignKeyRefTable.value = "";
    formatterForeignKeyRefColumn.value = "";
    formatterForeignKeyDisplayColumn.value = "";
    formatterForeignKeySchemas.value = [];
    formatterForeignKeyTables.value = [];
    formatterForeignKeyColumns.value = [];
    formatterForeignKeyReferenceKeys.value = [];
    formatterForeignKeyReferenceMetadataStatus.value = "loading";
    formatterForeignKeyTargetError.value = "";
    formatterForeignKeyColumnsError.value = "";
    formatterForeignKeyReferenceMetadataError.value = "";
    formatterForeignKeyFilterEnabled.value = false;
    formatterForeignKeyFilterColumn.value = "";
    formatterForeignKeyFilterMode.value = "equals";
    formatterForeignKeyFilterValue.value = "";
    formatterForeignKeyFilterEndValue.value = "";
    const draft = formatter ?? { kind: "datetime", unit: "auto" as const, pattern: "YYYY-MM-DD HH:mm:ss" as const, timezone: dayjs.tz.guess() };
    formatterKind.value = draft.kind === "custom-ref" ? "custom-template" : draft.kind === "iotdb-timestamp" ? "datetime" : draft.kind;
    formatterNumberGrouping.value = draft.kind === "number" ? draft.useGrouping : false;
    formatterNumberDecimalPlaces.value = draft.kind === "number" ? (draft.decimalPlaces ?? "") : "";
    if (draft.kind === "datetime") {
      formatterDateUnit.value = draft.unit;
      formatterDatetimePattern.value = draft.pattern;
      formatterDateTimezone.value = draft.timezone || dayjs.tz.guess() || "UTC";
    } else if (draft.kind === "iotdb-timestamp") {
      formatterDateUnit.value = "milliseconds";
      formatterDatetimePattern.value = "YYYY-MM-DDTHH:mm:ss.SSSZ";
      formatterDateTimezone.value = draft.timezone;
    } else if (draft.kind === "json-path") {
      formatterJsonPath.value = draft.path;
    } else if (draft.kind === "mask") {
      formatterMaskPrefix.value = draft.prefix;
      formatterMaskSuffix.value = draft.suffix;
    } else if (draft.kind === "custom-ref") {
      const saved = settingsStore.editorSettings.customColumnFormatters[draft.formatterId];
      formatterCustomId.value = saved ? saved.id : CUSTOM_FORMATTER_NEW;
      formatterCustomCapturedDeleteVersion.value = saved ? settingsStore.customColumnFormatterDeleteVersion(saved.id) : undefined;
      formatterCustomName.value = saved?.name ?? "";
      formatterCustomTemplate.value = saved?.template ?? "${value}";
    } else if (draft.kind === "custom-template") {
      formatterCustomId.value = CUSTOM_FORMATTER_NEW;
      formatterCustomCapturedDeleteVersion.value = undefined;
      formatterCustomName.value = "";
      formatterCustomTemplate.value = draft.template;
    } else if (draft.kind === "foreign-key-display") {
      formatterForeignKeyManual.value = draft.referenceMode === "manual";
      formatterForeignKeyRefSchema.value = draft.refSchema ?? "";
      formatterForeignKeyRefTable.value = draft.refTable;
      const idOpts = options.identifierOptions?.();
      const sourceColKey = foreignKeyColumnLookupKey(currentOpenSourceColumnName(columnIndex ?? null), idOpts);
      const primaryPair = (sourceColKey ? draft.keyPairs.find((pair) => foreignKeyColumnLookupKey(pair.sourceColumn, idOpts) === sourceColKey) : undefined) ?? draft.keyPairs[0];
      formatterForeignKeyRefColumn.value = primaryPair?.refColumn ?? "";
      formatterForeignKeyExtraPairs.value = draft.referenceMode === "manual" ? draft.keyPairs.filter((pair) => pair !== primaryPair).map((pair) => ({ ...pair })) : [];
      formatterForeignKeyDisplayColumn.value = draft.displayColumn;
      formatterForeignKeyFilterEnabled.value = !!draft.filter;
      formatterForeignKeyFilterColumn.value = draft.filter?.column ?? "";
      formatterForeignKeyFilterMode.value = draft.filter?.mode ?? "equals";
      formatterForeignKeyFilterValue.value = draft.filter?.value ?? "";
      formatterForeignKeyFilterEndValue.value = draft.filter?.endValue ?? "";
    }
  }

  function formatterForeignKeyDefaultSchema() {
    return formatterForeignKeyRefSchema.value || props.tableMeta?.schema || props.schema || props.database || "";
  }

  async function loadFormatterForeignKeyColumns(columnIndex: number) {
    const request = ++formatterForeignKeyColumnsRequest;
    formatterForeignKeyColumns.value = [];
    formatterForeignKeyReferenceKeys.value = [];
    formatterForeignKeyReferenceMetadataStatus.value = "loading";
    formatterForeignKeyColumnsError.value = "";
    formatterForeignKeyReferenceMetadataError.value = "";
    if (!props.connectionId || !formatterForeignKeyRefTable.value) return;
    formatterForeignKeyColumnsLoading.value = true;
    try {
      const isDbTree = options.databaseTreeHierarchy?.value === true;
      const targetDatabase = isDbTree && formatterForeignKeyRefSchema.value ? formatterForeignKeyRefSchema.value : props.database || "";
      const schema = formatterForeignKeyRefSchema.value || props.tableMeta?.schema || props.schema || props.database || "";
      const manual = formatterForeignKeyManual.value;
      const validateReferenceKeys = manual || formatterForeignKeySelectedAssociation.value?.virtual === true;
      const [columnsResult, referenceKeysResult] = await Promise.allSettled([
        api.getColumns(props.connectionId, targetDatabase, schema, formatterForeignKeyRefTable.value, props.tableMeta?.catalog),
        validateReferenceKeys ? api.listReferenceKeys(props.connectionId, targetDatabase, schema, formatterForeignKeyRefTable.value, props.tableMeta?.catalog) : Promise.resolve([] as ReferenceKeyInfo[]),
      ]);
      if (request !== formatterForeignKeyColumnsRequest || formatterOpenColumn.value !== columnIndex) return;
      if (columnsResult.status === "rejected") throw columnsResult.reason;
      const columns = columnsResult.value;
      formatterForeignKeyColumns.value = columns;
      if (validateReferenceKeys && referenceKeysResult.status === "rejected") {
        formatterForeignKeyReferenceMetadataStatus.value = "unavailable";
        formatterForeignKeyReferenceMetadataError.value = String(referenceKeysResult.reason?.message || referenceKeysResult.reason);
      } else {
        formatterForeignKeyReferenceKeys.value = referenceKeysResult.status === "fulfilled" ? referenceKeysResult.value : [];
        formatterForeignKeyReferenceMetadataStatus.value = "available";
      }
      const referenceColumns = manualReferenceKeyColumns(columns, formatterForeignKeyReferenceKeys.value, formatterForeignKeyReferenceFilter.value, formatterForeignKeyExtraRefColumns.value);
      const selectedAssociation = formatterForeignKeySelectedAssociation.value;
      const primaryFk = selectedAssociation ? foreignKeyPairForColumn(selectedAssociation, currentOpenSourceColumnName(columnIndex), options.identifierOptions?.()) : undefined;
      if (manual) {
        formatterForeignKeyRefColumn.value = reconcileManualReferenceColumn(formatterForeignKeyRefColumn.value, referenceColumns, formatterForeignKeyReferenceMetadataStatus.value);
      } else if (!formatterForeignKeyRefColumn.value || !columns.some((column) => column.name === formatterForeignKeyRefColumn.value)) {
        formatterForeignKeyRefColumn.value = primaryFk?.ref_column ?? "";
      }
      if (!formatterForeignKeyDisplayColumn.value || !columns.some((column) => column.name === formatterForeignKeyDisplayColumn.value)) {
        const excludedRefColumns = new Set(selectedAssociation ? selectedAssociation.columnPairs.map((pair) => pair.ref_column) : [formatterForeignKeyRefColumn.value]);
        formatterForeignKeyDisplayColumn.value = columns.find((column) => !excludedRefColumns.has(column.name))?.name ?? columns[0]?.name ?? "";
      }
      if (formatterForeignKeyFilterEnabled.value && !columns.some((column) => column.name === formatterForeignKeyFilterColumn.value)) formatterForeignKeyFilterColumn.value = "";
    } catch (error: any) {
      if (request === formatterForeignKeyColumnsRequest) formatterForeignKeyColumnsError.value = String(error?.message || error);
    } finally {
      if (request === formatterForeignKeyColumnsRequest) formatterForeignKeyColumnsLoading.value = false;
    }
  }

  async function loadFormatterManualReferenceTables(columnIndex: number, request = ++formatterForeignKeyTargetRequest) {
    formatterForeignKeyTables.value = [];
    formatterForeignKeyTargetError.value = "";
    if (!props.connectionId) return;
    formatterForeignKeyTablesLoading.value = true;
    try {
      const tables = await api.listTables(props.connectionId, props.database || "", formatterForeignKeyRefSchema.value, undefined, undefined, undefined, undefined, props.tableMeta?.catalog);
      if (request !== formatterForeignKeyTargetRequest || formatterOpenColumn.value !== columnIndex) return;
      formatterForeignKeyTables.value = [...new Set(tables.map((table) => table.name))].sort((left, right) => left.localeCompare(right));
      if (formatterForeignKeyRefTable.value && !formatterForeignKeyTables.value.includes(formatterForeignKeyRefTable.value)) formatterForeignKeyTables.value.unshift(formatterForeignKeyRefTable.value);
      if (formatterForeignKeyRefTable.value) await loadFormatterForeignKeyColumns(columnIndex);
    } catch (error: any) {
      if (request === formatterForeignKeyTargetRequest) formatterForeignKeyTargetError.value = String(error?.message || error);
    } finally {
      if (request === formatterForeignKeyTargetRequest) formatterForeignKeyTablesLoading.value = false;
    }
  }

  async function loadFormatterManualReferenceOptions(columnIndex: number) {
    const request = ++formatterForeignKeyTargetRequest;
    formatterForeignKeySchemas.value = [];
    formatterForeignKeySchemasLoading.value = true;
    formatterForeignKeyTargetError.value = "";
    try {
      const schemas = props.connectionId ? await api.listSchemas(props.connectionId, props.database || "") : [];
      if (request !== formatterForeignKeyTargetRequest || formatterOpenColumn.value !== columnIndex) return;
      const selectedSchema = formatterForeignKeyDefaultSchema();
      formatterForeignKeyRefSchema.value = selectedSchema;
      formatterForeignKeySchemas.value = [...new Set([selectedSchema, ...schemas].filter(Boolean))].sort((left, right) => left.localeCompare(right));
    } catch (error: any) {
      if (request !== formatterForeignKeyTargetRequest) return;
      const selectedSchema = formatterForeignKeyDefaultSchema();
      formatterForeignKeyRefSchema.value = selectedSchema;
      formatterForeignKeySchemas.value = selectedSchema ? [selectedSchema] : [];
      formatterForeignKeyTargetError.value = String(error?.message || error);
    } finally {
      if (request === formatterForeignKeyTargetRequest) formatterForeignKeySchemasLoading.value = false;
    }
    if (request === formatterForeignKeyTargetRequest) await loadFormatterManualReferenceTables(columnIndex, request);
  }

  function selectFormatterForeignKeySchema(value: string, columnIndex: number) {
    formatterForeignKeyColumnsRequest += 1;
    formatterForeignKeyRefSchema.value = value;
    formatterForeignKeyRefTable.value = "";
    formatterForeignKeyRefColumn.value = "";
    formatterForeignKeyExtraPairs.value = [];
    formatterForeignKeyDisplayColumn.value = "";
    formatterForeignKeyFilterColumn.value = "";
    formatterForeignKeyColumns.value = [];
    formatterForeignKeyReferenceKeys.value = [];
    formatterForeignKeyReferenceMetadataStatus.value = "loading";
    formatterForeignKeyReferenceMetadataError.value = "";
    void loadFormatterManualReferenceTables(columnIndex);
  }

  function selectFormatterForeignKeyTable(value: string, columnIndex: number) {
    formatterForeignKeyTargetRequest += 1;
    formatterForeignKeyRefTable.value = value;
    formatterForeignKeyRefColumn.value = "";
    formatterForeignKeyExtraPairs.value = [];
    formatterForeignKeyDisplayColumn.value = "";
    formatterForeignKeyFilterColumn.value = "";
    formatterForeignKeyReferenceKeys.value = [];
    formatterForeignKeyReferenceMetadataStatus.value = "loading";
    formatterForeignKeyReferenceMetadataError.value = "";
    void loadFormatterForeignKeyColumns(columnIndex);
  }

  function applySelectedForeignKeyAssociation(association: ForeignKeyAssociation, columnIndex: number) {
    const primaryPair = foreignKeyPairForColumn(association, currentOpenSourceColumnName(columnIndex), options.identifierOptions?.());
    formatterForeignKeyRefSchema.value = primaryPair.ref_schema || props.tableMeta?.schema || props.schema || "";
    formatterForeignKeyRefTable.value = primaryPair.ref_table;
    formatterForeignKeyRefColumn.value = primaryPair.ref_column;
  }

  function selectFormatterForeignKeyAssociation(value: string, columnIndex: number) {
    const index = Number(value);
    if (!Number.isInteger(index) || index < 0 || index >= formatterForeignKeyAssociations.value.length) return;
    formatterForeignKeyAssociationIndex.value = index;
    const association = formatterForeignKeyAssociations.value[index]!;
    formatterForeignKeyDisplayColumn.value = "";
    applySelectedForeignKeyAssociation(association, columnIndex);
    void loadFormatterForeignKeyColumns(columnIndex);
  }

  function addFormatterForeignKeyExtraPair() {
    const idOpts = options.identifierOptions?.();
    const usedSource = new Set<string>([foreignKeyColumnLookupKey(currentOpenSourceColumnName(), idOpts), ...formatterForeignKeyExtraPairs.value.map((pair) => foreignKeyColumnLookupKey(pair.sourceColumn, idOpts))].filter(Boolean));
    const usedRef = new Set<string>([formatterForeignKeyRefColumn.value.trim(), ...formatterForeignKeyExtraRefColumns.value].filter(Boolean));
    const nextSource = formatterForeignKeyAvailableSourceColumns.value.find((col) => !usedSource.has(foreignKeyColumnLookupKey(col, idOpts))) ?? "";
    const nextSourceKey = foreignKeyColumnLookupKey(nextSource, idOpts);
    const matchingRef = nextSourceKey ? formatterForeignKeyColumns.value.find((col) => !usedRef.has(col.name) && foreignKeyColumnLookupKey(col.name, idOpts) === nextSourceKey)?.name : undefined;
    formatterForeignKeyExtraPairs.value.push({
      sourceColumn: nextSource,
      refColumn: matchingRef ?? "",
    });
  }

  function removeFormatterForeignKeyExtraPair(index: number) {
    formatterForeignKeyExtraPairs.value.splice(index, 1);
  }

  function updateFormatterForeignKeyExtraPairSource(index: number, value: string) {
    const pair = formatterForeignKeyExtraPairs.value[index];
    if (pair) pair.sourceColumn = value;
  }

  function updateFormatterForeignKeyExtraPairRef(index: number, value: string) {
    const pair = formatterForeignKeyExtraPairs.value[index];
    if (pair) pair.refColumn = value;
  }

  function selectFormatterForeignKeyFilterMode(value: DataGridContextFilterMode) {
    formatterForeignKeyFilterMode.value = value;
    if (!filterModeNeedsValue(value)) formatterForeignKeyFilterValue.value = formatterForeignKeyFilterEndValue.value = "";
    else if (!filterModeUsesRange(value)) formatterForeignKeyFilterEndValue.value = "";
  }

  async function openColumnFormatter(columnIndex: number) {
    const savedFormatter = savedColumnFormatter(columnIndex);
    loadFormatterDraft(savedFormatter, columnIndex);
    formatterOpenColumn.value = columnIndex;
    await options.fetchForeignKeys();
    const associations = options.foreignKeyAssociationsForColumn(columnIndex);
    formatterForeignKeyAssociations.value = associations;
    if (savedFormatter?.kind === "foreign-key-display" && savedFormatter.referenceMode === "manual") {
      formatterForeignKeyManual.value = true;
      await loadFormatterManualReferenceOptions(columnIndex);
    } else if (associations.length > 0) {
      formatterForeignKeyManual.value = false;
      const matched = savedFormatter?.kind === "foreign-key-display" ? findMatchingForeignKeyDisplayAssociation(savedFormatter, associations, props.tableMeta?.schema || props.schema, options.identifierOptions?.()) : undefined;
      const matchedIndex = matched ? associations.indexOf(matched) : 0;
      formatterForeignKeyAssociationIndex.value = matchedIndex >= 0 ? matchedIndex : 0;
      applySelectedForeignKeyAssociation(associations[formatterForeignKeyAssociationIndex.value]!, columnIndex);
      await loadFormatterForeignKeyColumns(columnIndex);
    }
  }

  function closeColumnFormatter() {
    formatterForeignKeyColumnsRequest += 1;
    formatterForeignKeyTargetRequest += 1;
    formatterOpenColumn.value = null;
  }

  function handleColumnFormatterOpenChange(value: boolean, columnIndex: number) {
    if (value) void openColumnFormatter(columnIndex);
    else if (!options.shouldIgnoreHeaderPanelClose(columnIndex, formatterOpenColumn.value)) closeColumnFormatter();
  }

  async function saveColumnFormatter(columnIndex: number) {
    const key = formatterKeyForColumn(columnIndex);
    if (!key) return;
    try {
      let formatter = currentFormatterDraft();
      if (formatterKind.value === "custom-template" && formatterCustomName.value.trim()) {
        const id = formatterCustomId.value === CUSTOM_FORMATTER_NEW ? `fmt_${uuid()}` : formatterCustomId.value;
        const saved = await settingsStore.upsertCustomColumnFormatter({ id, name: formatterCustomName.value, template: formatterCustomTemplate.value }, formatterCustomCapturedDeleteVersion.value);
        if (!saved) {
          selectCustomFormatter(CUSTOM_FORMATTER_NEW);
          return;
        }
        formatter = { kind: "custom-ref", formatterId: saved.id };
      }
      settingsStore.updateColumnFormatter(key, formatter);
      closeColumnFormatter();
    } catch (error) {
      options.toast?.(t("grid.tableOperationFailed", { message: translateBackendError(t, error) }), 5000);
    }
  }

  function applyQuickColumnFormatter(columnIndex: number, formatter: ColumnFormatterConfig) {
    const key = formatterKeyForColumn(columnIndex);
    if (!key) return;
    settingsStore.updateColumnFormatter(key, formatter);
    if (formatterOpenColumn.value === columnIndex) closeColumnFormatter();
  }

  function clearColumnFormatter(columnIndex: number) {
    const keys = formatterKeysForColumn(columnIndex);
    if (!keys.length) return;
    for (const key of keys) settingsStore.updateColumnFormatter(key, undefined);
    closeColumnFormatter();
  }

  function formatterDraftIsSavable(): boolean {
    const formatter = normalizeColumnFormatter(currentFormatterDraft());
    if (!formatter || formatter.kind !== "foreign-key-display") return !!formatter;
    if (formatter.referenceMode === "manual") {
      return formatterForeignKeyReferenceValidation.value === "valid" && formatterForeignKeyManualPairsComplete.value && !formatterForeignKeyManualHasDuplicatePairs.value;
    }
    if (formatterForeignKeySelectedAssociation.value?.virtual) {
      return formatterForeignKeyReferenceValidation.value === "valid";
    }
    return true;
  }

  function selectFormatterKind(value: FormatterDraftKind, columnIndex: number) {
    formatterKind.value = value;
    if (value !== "foreign-key-display") return;
    const associations = options.foreignKeyAssociationsForColumn(columnIndex);
    formatterForeignKeyAssociations.value = associations;
    formatterForeignKeyManual.value = associations.length === 0;
    if (associations.length > 0) {
      formatterForeignKeyAssociationIndex.value = 0;
      formatterForeignKeyExtraPairs.value = [];
      applySelectedForeignKeyAssociation(associations[0]!, columnIndex);
      void loadFormatterForeignKeyColumns(columnIndex);
    } else {
      formatterForeignKeyRefSchema.value = formatterForeignKeyDefaultSchema();
      formatterForeignKeyRefTable.value = "";
      formatterForeignKeyRefColumn.value = "";
      formatterForeignKeyExtraPairs.value = [];
      formatterForeignKeyDisplayColumn.value = "";
      formatterForeignKeyFilterEnabled.value = false;
      void loadFormatterManualReferenceOptions(columnIndex);
    }
  }

  function selectCustomFormatter(value: string) {
    formatterCustomId.value = value;
    if (value === CUSTOM_FORMATTER_NEW) {
      formatterCustomCapturedDeleteVersion.value = undefined;
      formatterCustomName.value = "";
      formatterCustomTemplate.value = "${value}";
      return;
    }
    const saved = settingsStore.editorSettings.customColumnFormatters[value];
    if (!saved) return;
    formatterCustomCapturedDeleteVersion.value = settingsStore.customColumnFormatterDeleteVersion(saved.id);
    formatterCustomName.value = saved.name;
    formatterCustomTemplate.value = saved.template;
  }

  function requestDeleteCustomFormatter() {
    if (formatterCustomId.value === CUSTOM_FORMATTER_NEW) return;
    const saved = settingsStore.editorSettings.customColumnFormatters[formatterCustomId.value];
    if (!saved) return;
    formatterCustomDeleteId.value = saved.id;
    formatterCustomDeleteName.value = saved.name;
    formatterCustomDeleteOpen.value = true;
  }

  async function confirmDeleteCustomFormatter() {
    const id = formatterCustomDeleteId.value;
    if (!id || formatterCustomDeleteLoading.value) return;
    formatterCustomDeleteLoading.value = true;
    try {
      await settingsStore.deleteCustomColumnFormatter(id);
      if (formatterCustomId.value === id) selectCustomFormatter(CUSTOM_FORMATTER_NEW);
      formatterCustomDeleteOpen.value = false;
      formatterCustomDeleteId.value = "";
      formatterCustomDeleteName.value = "";
    } catch (error) {
      options.toast?.(t("grid.tableOperationFailed", { message: translateBackendError(t, error) }), 5000);
    } finally {
      formatterCustomDeleteLoading.value = false;
    }
  }

  function formatterPreviewRows(columnIndex: number) {
    const formatter = resolveColumnFormatter(currentFormatterDraft(), settingsStore.editorSettings.customColumnFormatters);
    return options.displayRowRefs.value.slice(0, 5).map((_, index) => {
      const item = options.displayItemAt(index);
      const value = item?.data[columnIndex] ?? null;
      return {
        index: index + 1,
        raw: displayCellValue(value),
        formatted: formatter?.kind === "foreign-key-display" ? options.formatForeignKeyCellDisplay(value, columnIndex, item?.data) : applyColumnFormatter(value, formatter),
      };
    });
  }

  return {
    CUSTOM_FORMATTER_NEW,
    formatterOpenColumn,
    formatterKind,
    formatterDateUnit,
    formatterDatetimePattern,
    formatterDateTimezone,
    timezoneOptions,
    formatterJsonPath,
    formatterMaskPrefix,
    formatterMaskSuffix,
    formatterNumberGrouping,
    formatterNumberDecimalPlaces,
    formatterCustomId,
    formatterCustomName,
    formatterCustomTemplate,
    formatterCustomDeleteOpen,
    formatterCustomDeleteLoading,
    formatterCustomDeleteName,
    formatterForeignKeyRefSchema,
    formatterForeignKeyRefTable,
    formatterForeignKeyRefColumn,
    formatterForeignKeyDisplayColumn,
    formatterForeignKeyManual,
    formatterForeignKeyAssociations,
    formatterForeignKeySelectedAssociation,
    formatterForeignKeyAssociationIndex,
    formatterForeignKeyAssociationOptions,
    formatterForeignKeyAutoPairs,
    formatterForeignKeyTargetLabel,
    formatterForeignKeyExtraPairs,
    formatterForeignKeyAvailableSourceColumns,
    formatterForeignKeyManualHasDuplicatePairs,
    formatterForeignKeySchemas,
    formatterForeignKeyTables,
    formatterForeignKeyColumns,
    formatterForeignKeyReferenceKeys,
    formatterForeignKeyReferenceMetadataStatus,
    formatterForeignKeySchemasLoading,
    formatterForeignKeyTablesLoading,
    formatterForeignKeyColumnsLoading,
    formatterForeignKeyTargetError,
    formatterForeignKeyColumnsError,
    formatterForeignKeyReferenceMetadataError,
    formatterForeignKeyFilterEnabled,
    formatterForeignKeyFilterColumn,
    formatterForeignKeyFilterMode,
    formatterForeignKeyFilterValue,
    formatterForeignKeyFilterEndValue,
    formatterForeignKeyReferenceColumns,
    formatterForeignKeyReferenceValidation,
    formatterForeignKeyReferenceFilter,
    savedCustomFormatters,
    DataGridDateTimePatterns,
    displayTimeZoneOption,
    formatterKeysForColumn,
    formatterKeyForColumn,
    savedColumnFormatter,
    columnFormatter,
    columnHasFormatter,
    canFormatBinaryColumn,
    currentFormatterDraft,
    openColumnFormatter,
    closeColumnFormatter,
    handleColumnFormatterOpenChange,
    saveColumnFormatter,
    applyQuickColumnFormatter,
    clearColumnFormatter,
    formatterDraftIsSavable,
    selectFormatterKind,
    selectFormatterForeignKeySchema,
    selectFormatterForeignKeyTable,
    selectFormatterForeignKeyAssociation,
    addFormatterForeignKeyExtraPair,
    removeFormatterForeignKeyExtraPair,
    updateFormatterForeignKeyExtraPairSource,
    updateFormatterForeignKeyExtraPairRef,
    selectFormatterForeignKeyFilterMode,
    selectCustomFormatter,
    requestDeleteCustomFormatter,
    confirmDeleteCustomFormatter,
    formatterPreviewRows,
  };
}
