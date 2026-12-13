<script setup lang="ts">
import DataGridCellDetailTextPreview from "@/components/grid/DataGridCellDetailTextPreview.vue";
import DataGridLargeValuePreviewHint from "@/components/grid/DataGridLargeValuePreviewHint.vue";
import DataGridValueTransform from "@/components/grid/DataGridValueTransform.vue";
import DataGridZeroWidthText from "@/components/grid/DataGridZeroWidthText.vue";
import { computed, ref, toRef, watch } from "vue";
import { Code2, Copy, Download, Eye, FileDiff, FileUp, Pencil, RotateCcw, X } from "@lucide/vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { TabsContent } from "@/components/ui/tabs";
import TemporalCellEditor from "@/components/grid/TemporalCellEditor.vue";
import { useDataGridCellDetail } from "@/composables/useDataGridCellDetail";
import { useSettingsStore } from "@/stores/settingsStore";
import { BINARY_CELL_DOWNLOAD_MODES, isBinaryCellColumnType, binaryCellUtf8Text, isBinaryCellTextEditable, type BinaryCellDownloadMode } from "@/lib/dataGrid/binaryCellDownload";
import { canPreviewCellGeometry, cellDetailPreviewText } from "@/lib/dataGrid/cellDetailPresentation";
import { hasZeroWidthCharacters } from "@/lib/dataGrid/zeroWidthChars";
import type { DataGridCellDetail } from "@/lib/dataGrid/dataGridDetail";
import type { TemporalCellEditorConfig } from "@/lib/dataGrid/dataGridTemporalEditor";
import type { DatabaseType } from "@/types/database";

const { t } = useI18n();
const settingsStore = useSettingsStore();

const props = defineProps<{
  detail: DataGridCellDetail;
  panelIsBottom: boolean;
  panelPinned?: boolean;
  metadataCollapsed: boolean;
  valueFillsHeight: boolean;
  editing: boolean;
  editorStyle?: Record<string, string>;
  temporalEditorConfig?: TemporalCellEditorConfig;
  sideJsonView: boolean;
  showCompactJson: boolean;
  canCompactJson: boolean;
  showCompareJson?: boolean;
  canCompareJson?: boolean;
  typeColorClass: (type: string) => string;
  canDownloadBinaryValue: (detail: DataGridCellDetail | null) => boolean;
  downloadBinaryValue: (detail: DataGridCellDetail | null, mode: BinaryCellDownloadMode) => void | Promise<void>;
  canImportBinaryValue: (detail: DataGridCellDetail | null) => boolean;
  importBinaryValue: (detail: DataGridCellDetail | null) => void | Promise<void>;
  openImagePreview: (src: string, title: string) => void;
  canCopySqlCondition: () => boolean;
  canRevert?: boolean;
  revertDisabled?: boolean;
  /** BLOB / BYTEA 文本预览与编辑写回一致，在 MySQL / Oracle（含 OceanBase-Oracle）或 PostgreSQL 连接开启。 */
  databaseType?: DatabaseType;
}>();

const detailEditValue = defineModel<string>("value", { default: "" });

const emit = defineEmits<{
  startEdit: [];
  formatJson: [];
  compactJson: [];
  compareJson: [];
  toggleFormatted: [];
  copyValue: [];
  commit: [];
  cancel: [];
  close: [];
  save: [];
  setNull: [];
  revertCell: [];
  copyColumnName: [];
  copySqlCondition: [];
}>();

const { geometryPreviewOpen, geometryCanvas, detailsEditorContainer, sideJsonPreviewContainer, openSearch } = useDataGridCellDetail({
  detail: toRef(props, "detail"),
  editValue: detailEditValue,
  onCancel: () => emit("cancel"),
  onClose: () => emit("close"),
  // 详情编辑器里按 Ctrl/Cmd+S 与 temporal 编辑器的 ctrl+s 路径保持一致：
  // 先 emit commit（把草稿落成待保存变更），再 emit save（触发网格保存）。
  onSave: () => {
    emit("commit");
    emit("save");
  },
});
void geometryCanvas;
void detailsEditorContainer;
void sideJsonPreviewContainer;

const binaryTextPreview = computed(() => (isBinaryCellTextEditable(props.detail.type, props.databaseType) ? binaryCellUtf8Text(props.detail.value, props.detail.type, props.databaseType) : null));
const presentedValuePreview = computed(() => (binaryTextPreview.value === null ? cellDetailPreviewText(props.detail, props.databaseType) : props.detail.displayValuePreview));
const showZeroWidthPreview = computed(() => settingsStore.editorSettings.dataGridShowZeroWidthChars && !(props.detail.isNull ?? props.detail.value === null) && hasZeroWidthCharacters(presentedValuePreview.value));
const transformOpen = ref(false);
const canPreviewGeometry = computed(() => !props.editing && !(props.panelPinned && transformOpen.value) && canPreviewCellGeometry(props.detail.value, props.detail.type));
// The inline toggle must not open a floating popover when the panel is unpinned.
watch(
  () => props.panelPinned,
  () => {
    geometryPreviewOpen.value = false;
  },
);
// 底部面板横向空间充足：有图片预览时与值文本左右并排，侧栏窄面板保持上下堆叠。
const valueBesideImage = computed(() => props.panelIsBottom && !props.editing && !!props.detail.imagePreviewUrl);

function startJsonEditFromBlankArea(event: MouseEvent) {
  const target = event.target as { closest?: (selector: string) => Element | null } | null;
  const line = target?.closest?.(".cm-line");
  if (line) {
    const range = line.ownerDocument.createRange();
    range.selectNodeContents(line);
    const textHit = Array.from(range.getClientRects()).some((rect) => event.clientX >= rect.left && event.clientX <= rect.right && event.clientY >= rect.top && event.clientY <= rect.bottom);
    if (textHit) return;
  }
  emit("startEdit");
}

defineExpose({ openSearch });
</script>

<template>
  <TabsContent value="details" class="m-0 min-h-0 min-w-0 flex-1 flex flex-col">
    <div data-native-clipboard class="min-w-0 flex-1 min-h-0 overflow-auto px-3 pt-3 text-xs" :class="[valueFillsHeight ? 'flex flex-col gap-3' : 'space-y-3', editing && !panelIsBottom ? 'pb-1' : 'pb-3']">
      <div v-if="panelIsBottom && !metadataCollapsed" class="grid grid-cols-[minmax(0,1.6fr)_repeat(4,minmax(0,0.55fr))_minmax(0,1fr)] gap-3 rounded border bg-muted/20 p-2">
        <div class="min-w-0 space-y-1">
          <div class="text-muted-foreground">{{ t("grid.columnName") }}</div>
          <div class="truncate font-medium" :title="detail.column">{{ detail.column }}</div>
        </div>
        <div class="min-w-0 space-y-1">
          <div class="text-muted-foreground">{{ t("grid.rowNumber") }}</div>
          <div class="min-w-0 break-all">{{ detail.rowNumber }}</div>
        </div>
        <div class="min-w-0 space-y-1">
          <div class="text-muted-foreground">{{ t("grid.columnType") }}</div>
          <div class="truncate" :class="detail.type ? typeColorClass(detail.type) : 'text-muted-foreground'" :title="detail.type || '-'">{{ detail.type || "-" }}</div>
        </div>
        <div class="min-w-0 space-y-1">
          <div class="text-muted-foreground">{{ t("grid.nullValue") }}</div>
          <div class="min-w-0 break-all">{{ (detail.isNull ?? detail.value === null) ? "true" : "false" }}</div>
        </div>
        <div class="min-w-0 space-y-1">
          <div class="text-muted-foreground">{{ t("grid.valueLength") }}</div>
          <div class="min-w-0 break-all">{{ detail.length }}</div>
        </div>
        <div class="min-w-0 space-y-1">
          <div class="text-muted-foreground">{{ t("grid.columnComment") }}</div>
          <div class="truncate" :title="detail.comment || t('grid.noComment')">{{ detail.comment || t("grid.noComment") }}</div>
        </div>
      </div>
      <template v-else-if="!metadataCollapsed && !editing">
        <div class="space-y-1">
          <div class="text-muted-foreground">{{ t("grid.columnName") }}</div>
          <div class="font-medium break-all">{{ detail.column }}</div>
        </div>
        <div class="grid grid-cols-2 gap-3">
          <div class="space-y-1">
            <div class="text-muted-foreground">{{ t("grid.rowNumber") }}</div>
            <div>{{ detail.rowNumber }}</div>
          </div>
          <div class="space-y-1">
            <div class="text-muted-foreground">{{ t("grid.columnType") }}</div>
            <div :class="detail.type ? typeColorClass(detail.type) : 'text-muted-foreground'">{{ detail.type || "-" }}</div>
          </div>
          <div class="space-y-1">
            <div class="text-muted-foreground">{{ t("grid.nullValue") }}</div>
            <div>{{ (detail.isNull ?? detail.value === null) ? "true" : "false" }}</div>
          </div>
          <div class="space-y-1">
            <div class="text-muted-foreground">{{ t("grid.valueLength") }}</div>
            <div>{{ detail.length }}</div>
          </div>
        </div>
        <div class="space-y-1">
          <div class="text-muted-foreground">{{ t("grid.columnComment") }}</div>
          <div class="whitespace-pre-wrap break-words">{{ detail.comment || t("grid.noComment") }}</div>
        </div>
      </template>

      <div
        :class="[
          { 'min-h-0 flex flex-col': valueFillsHeight && !valueBesideImage },
          valueBesideImage ? 'grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] items-start gap-2' : 'space-y-1',
          valueFillsHeight && !(detail.imagePreviewUrl && !editing) ? 'flex-1' : '',
          detail.imagePreviewUrl && !editing ? 'shrink-0' : '',
        ]"
      >
        <div class="flex min-h-5 min-w-0 flex-wrap items-center justify-between gap-2" :class="valueBesideImage ? 'col-span-2' : ''">
          <div class="shrink-0 text-muted-foreground">{{ t("grid.cellValue") }}</div>
          <div class="min-w-0 flex flex-1 flex-wrap items-center justify-end gap-1">
            <!-- 与下载菜单同一道闸门：两者都读已提交的 `0x<hex>`，编辑中不对草稿做只读文本预览。 -->
            <DataGridCellDetailTextPreview v-if="!editing && isBinaryCellColumnType(detail.type)" :identity="`${detail.rowId}:${detail.colIndex}`" :value="detail.value" :column-type="detail.type" :database-type="databaseType" :incomplete="detail.isSourceTruncated" />
            <DataGridValueTransform
              v-else-if="!isBinaryCellColumnType(detail.type)"
              v-model:open="transformOpen"
              :source="(detail.isNull ?? detail.value === null) && (!editing || !detailEditValue || detailEditValue === detail.rawValue) ? null : editing ? detailEditValue : detail.rawValue"
              :identity="`${detail.rowId}:${detail.colIndex}:${editing}`"
              :incomplete="detail.isSourceTruncated"
              :unsafe-number="typeof detail.value === 'number' && Number.isInteger(detail.value) && !Number.isSafeInteger(detail.value) && (!editing || detailEditValue === detail.rawValue)"
              :column="detail.column"
              :row-number="detail.rowNumber"
            />
            <Button v-if="editing && showCompareJson" variant="ghost" size="sm" class="h-5 gap-1 px-1.5 text-xs" :disabled="!canCompareJson" :title="t('grid.compareJson')" @mousedown.prevent @click="emit('compareJson')"><FileDiff class="h-3 w-3" />{{ t("grid.compareJson") }}</Button>
            <!-- issue #9832：编辑中「压缩 JSON」作用于草稿，格式化入口不能再被 !editing 挡掉，否则压缩后就无法展开。 -->
            <Button v-if="showCompactJson" variant="ghost" size="sm" class="h-5 gap-1 px-1.5 text-xs" :disabled="!canCompactJson" :title="t('grid.formatJson')" @click="emit('formatJson')"><Code2 class="h-3 w-3" />{{ t("grid.formatJson") }}</Button>
            <Button v-if="showCompactJson" variant="ghost" size="sm" class="h-5 gap-1 px-1.5 text-xs" :disabled="!canCompactJson" :title="t('grid.compactJson')" @click="emit('compactJson')"><Code2 class="h-3 w-3" />{{ t("grid.compactJson") }}</Button>
            <Button v-if="!editing && detail.formattedJson" :variant="sideJsonView ? 'secondary' : 'ghost'" size="sm" class="h-5 gap-1 px-1.5 text-xs" :title="t('grid.formattedJson')" @click="emit('toggleFormatted')"><Code2 class="h-3 w-3" />{{ t("grid.formattedJson") }}</Button>
            <Button v-if="!editing && detail.isEditable" variant="ghost" size="icon" class="h-5 w-5" :title="t('grid.editValue')" @click="emit('startEdit')"><Pencil class="h-3 w-3" /></Button>
            <Button v-if="!editing" variant="ghost" size="icon" class="h-5 w-5" :title="t('grid.copyValue')" @click="emit('copyValue')"><Copy class="h-3 w-3" /></Button>
            <Button v-if="canImportBinaryValue(detail)" variant="ghost" size="icon" class="h-5 w-5" :title="t('grid.importBinaryValue')" @click="importBinaryValue(detail)"><FileUp class="h-3 w-3" /></Button>
            <DropdownMenu v-if="!editing && canDownloadBinaryValue(detail)"
              ><DropdownMenuTrigger as-child
                ><Button variant="ghost" size="icon" class="h-5 w-5" :title="t('grid.downloadBinaryValue')"><Download class="h-3 w-3" /></Button></DropdownMenuTrigger
              ><DropdownMenuContent align="end" class="w-44"
                ><DropdownMenuItem v-for="mode in BINARY_CELL_DOWNLOAD_MODES" :key="mode" @click="downloadBinaryValue(detail, mode)">{{ t(`grid.binaryDownload.${mode}`) }}</DropdownMenuItem></DropdownMenuContent
              ></DropdownMenu
            >
            <Button
              v-if="panelPinned && canPreviewGeometry"
              :variant="geometryPreviewOpen ? 'secondary' : 'ghost'"
              size="icon"
              class="h-5 w-5"
              :title="t('grid.geometryPreview')"
              :aria-label="t('grid.geometryPreview')"
              :aria-pressed="geometryPreviewOpen"
              @click="geometryPreviewOpen = !geometryPreviewOpen"
            >
              <Eye class="h-3 w-3" />
            </Button>
            <Popover v-else-if="canPreviewGeometry" v-model:open="geometryPreviewOpen"
              ><PopoverTrigger as-child
                ><Button variant="ghost" size="icon" class="h-5 w-5" :title="t('grid.geometryPreview')"><Eye class="h-3 w-3" /></Button></PopoverTrigger
              ><PopoverContent class="w-auto p-1.5" align="end"><canvas v-show="geometryPreviewOpen" ref="geometryCanvas" width="400" height="280" class="block rounded" /></PopoverContent
            ></Popover>
          </div>
        </div>
        <!-- A new value gets a clean canvas even if its geometry cannot be parsed. -->
        <canvas
          v-if="panelPinned && canPreviewGeometry && geometryPreviewOpen"
          :key="detail.rawValue"
          ref="geometryCanvas"
          width="400"
          height="280"
          role="img"
          :aria-label="t('grid.geometryPreview')"
          class="mx-auto block h-auto max-h-[28vh] w-full max-w-[400px] shrink-0 rounded border bg-muted/20 object-contain"
        />
        <div v-if="detail.imagePreviewUrl && !editing" :style="transformOpen ? { display: 'none' } : null" :class="valueBesideImage ? 'col-start-2 row-start-2' : ''" class="shrink-0">
          <a :href="detail.imagePreviewUrl" role="button" class="flex overflow-hidden rounded border bg-muted/20" :class="valueBesideImage ? 'max-h-[44vh]' : panelIsBottom ? 'max-h-28' : 'max-h-40'" @click.prevent="openImagePreview(detail.imagePreviewUrl, detail.column)"
            ><img :src="detail.imagePreviewUrl" :alt="detail.column" loading="lazy" decoding="async" referrerpolicy="no-referrer" class="w-full object-contain" :class="valueBesideImage ? 'max-h-[44vh]' : panelIsBottom ? 'max-h-28' : 'max-h-40'"
          /></a>
        </div>
        <template v-if="editing"
          ><div class="dbx-data-grid-value-font min-h-0 min-w-0 flex-1" :style="transformOpen ? { display: 'none' } : editorStyle">
            <TemporalCellEditor v-if="temporalEditorConfig" v-model="detailEditValue" :kind="temporalEditorConfig.kind" :fraction-precision="temporalEditorConfig.fractionPrecision" variant="inline" :commit-on-close="false" @cancel="emit('cancel')" @commit="emit('commit')" @save="emit('save')" />
            <div v-else ref="detailsEditorContainer" data-cell-detail-editor-root class="min-h-0 h-full w-full rounded border overflow-hidden" />
          </div>
          <div v-if="!panelIsBottom" class="flex shrink-0 gap-1 py-0.5">
            <Button size="sm" class="h-6 text-xs" @click="emit('commit')">{{ t("dangerDialog.confirm") }}</Button
            ><Button variant="outline" size="sm" class="h-6 text-xs" @click="emit('cancel')">{{ t("dangerDialog.cancel") }}</Button>
          </div></template
        >
        <div
          v-else-if="detail.formattedJson"
          :style="transformOpen ? { display: 'none' } : null"
          ref="sideJsonPreviewContainer"
          data-cell-detail-editor-root
          data-cell-detail-json-preview
          class="overflow-hidden rounded border bg-muted/20 p-2"
          :class="[{ 'cursor-text': detail.isEditable }, valueBesideImage ? 'col-start-1 row-start-2' : '', valueFillsHeight ? 'min-h-0 flex-1' : 'h-72 max-h-[42vh]']"
          @dblclick.capture="startJsonEditFromBlankArea"
        />
        <pre
          v-else
          :style="transformOpen ? { display: 'none' } : null"
          class="dbx-data-grid-value-font overflow-auto rounded border bg-muted/20 p-2 text-xs whitespace-pre-wrap break-words cursor-pointer hover:border-primary/50"
          :class="[
            { 'cursor-text': detail.isEditable },
            valueBesideImage ? 'col-start-1 row-start-2' : '',
            panelIsBottom && detail.imagePreviewUrl ? (valueBesideImage ? 'min-h-24 max-h-[44vh]' : 'min-h-24 max-h-32 shrink-0') : '',
            valueFillsHeight && !detail.imagePreviewUrl ? 'min-h-0 flex-1' : '',
          ]"
          @dblclick="emit('startEdit')"
        ><DataGridZeroWidthText v-if="showZeroWidthPreview" :text="presentedValuePreview" /><template v-else>{{ presentedValuePreview }}</template></pre>
        <DataGridLargeValuePreviewHint v-if="detail.isValuePreviewTruncated && !sideJsonView" :detail="detail" :style="transformOpen ? { display: 'none' } : null" :class="valueBesideImage ? 'col-start-1' : ''" />
      </div>
    </div>
    <div class="flex min-w-0 flex-wrap gap-1 overflow-hidden border-t bg-background p-1.5" :class="panelIsBottom ? 'shrink-0 items-center' : 'shrink-0 flex-col'">
      <div v-if="editing && panelIsBottom" class="mr-auto flex shrink-0 flex-wrap gap-1">
        <Button size="sm" class="h-6 text-xs" @click="emit('commit')">{{ t("dangerDialog.confirm") }}</Button
        ><Button variant="outline" size="sm" class="h-6 text-xs" @click="emit('cancel')">{{ t("dangerDialog.cancel") }}</Button>
      </div>
      <div class="min-w-0 flex flex-wrap gap-1" :class="panelIsBottom ? 'ml-auto justify-end' : 'flex-col'">
        <Button v-if="detail.isEditable && !(detail.isNull ?? detail.value === null)" variant="ghost" size="sm" class="h-6 justify-start text-xs" @click="emit('setNull')"><X class="w-3 h-3 mr-2" />{{ t("grid.setNull") }}</Button
        ><Button v-if="detail.isEditable && canRevert" variant="ghost" size="sm" class="h-6 justify-start text-xs" :disabled="revertDisabled" @click="emit('revertCell')"><RotateCcw class="w-3 h-3 mr-2" />{{ t("grid.revertCell") }}</Button
        ><Button variant="ghost" size="sm" class="h-6 justify-start text-xs" @click="emit('copyColumnName')"><Copy class="w-3 h-3 mr-2" />{{ t("grid.copyColumnName") }}</Button
        ><Button variant="ghost" size="sm" class="h-6 justify-start text-xs" :disabled="!canCopySqlCondition()" @click="emit('copySqlCondition')"><Code2 class="w-3 h-3 mr-2" />{{ t("grid.copySqlCondition") }}</Button>
      </div>
    </div>
  </TabsContent>
</template>
