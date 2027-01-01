<script setup lang="ts">
import { ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { safeLocalStorageGet, safeLocalStorageSet } from "@/lib/backend/safeStorage";
import type { RowDocumentSource } from "@/lib/dataGrid/rowDocumentSelection";
import { buildRowDocument, defaultRowTemplate, maxTemplateLength } from "@/lib/dataGrid/rowDocument";
import { compactLocalTimestamp, sanitizeExportBaseName, saveTextFile } from "@/lib/export/saveTextFile";

const props = defineProps<{ connectionId: string; source: RowDocumentSource }>();
const emit = defineEmits<{ close: [] }>();
const { t } = useI18n();
const storageKey = "dbx-document-templates:" + props.connectionId;
let snapshot = safeLocalStorageGet(storageKey);
let storageInvalid = false;
interface SavedTemplate {
  name: string;
  text: string;
}
const templates = ref<SavedTemplate[]>([]);
const selected = ref("");
const name = ref("");
const text = ref(defaultRowTemplate(props.source.columns));
const error = ref("");
const preview = ref("");
const deleting = ref(false);
const importing = ref(false);
const saving = ref(false);
const file = ref<HTMLInputElement>();

try {
  const items: unknown = JSON.parse(snapshot ?? "[]");
  if (!Array.isArray(items) || !items.every((item) => typeof item?.name === "string" && typeof item.text === "string" && item.text.length <= maxTemplateLength)) throw new Error("templates");
  templates.value = items;
} catch {
  storageInvalid = true;
  error.value = t("rowDocument.storageError");
}

watch(
  [text, () => props.source],
  () => {
    preview.value = "";
    deleting.value = false;
    error.value = "";
  },
  { flush: "sync" },
);

function load(item?: SavedTemplate) {
  selected.value = item?.name ?? "";
  name.value = selected.value;
  text.value = item?.text ?? defaultRowTemplate(props.source.columns);
  deleting.value = false;
  render();
}

function render() {
  try {
    preview.value = buildRowDocument(text.value, props.source);
    error.value = "";
  } catch {
    preview.value = "";
    error.value = t("rowDocument.invalid");
  }
  return !!preview.value;
}

function persist(remove = false) {
  const label = name.value.trim();
  if (!remove && (!label || !render())) return;
  if (!remove && label !== selected.value && templates.value.some((item) => item.name === label)) {
    error.value = t("rowDocument.duplicate");
    return;
  }
  const next = templates.value.filter((item) => item.name !== selected.value);
  if (!remove) next.push({ name: label, text: text.value });
  const json = JSON.stringify(next);
  // 只保存模板和映射，行数据和生成的 HTML 不写入模板库。其他窗口改动后要求重新打开。
  if (storageInvalid || safeLocalStorageGet(storageKey) !== snapshot || !safeLocalStorageSet(storageKey, json)) {
    error.value = t("rowDocument.storageError");
    return;
  }
  snapshot = json;
  templates.value = next;
  load(remove ? undefined : next[next.length - 1]);
}

async function importTemplate() {
  const input = file.value;
  const item = input?.files?.[0];
  if (!input || !item) return;
  input.value = "";
  importing.value = true;
  preview.value = "";
  try {
    if (item.size > 4 * maxTemplateLength) throw new Error("size");
    const content = await item.text();
    if (content.length > maxTemplateLength) throw new Error("size");
    selected.value = "";
    name.value = item.name.replace(/\.(json|ya?ml)$/i, "").slice(0, 80);
    text.value = content;
    render();
  } catch {
    error.value = t("rowDocument.invalid");
  } finally {
    importing.value = false;
  }
}

async function saveFile(asHtml: boolean) {
  if (saving.value || !render()) return;
  const base = sanitizeExportBaseName(name.value.trim()) || "rows";
  saving.value = true;
  try {
    if (asHtml) await saveTextFile(preview.value, `${base}-${compactLocalTimestamp(new Date())}.html`, "HTML", "html");
    else await saveTextFile(text.value, base + ".yaml", "YAML", "yaml");
  } catch (e) {
    error.value = t("grid.exportFailed", { message: e instanceof Error ? e.message : String(e) });
  } finally {
    saving.value = false;
  }
}
if (!error.value) render();
</script>

<template>
  <Dialog :open="true" @update:open="!$event && emit('close')">
    <DialogContent class="flex h-[min(90vh,48rem)] flex-col gap-3 sm:max-w-[min(94vw,70rem)]">
      <DialogHeader>
        <DialogTitle>{{ t("rowDocument.title") }}</DialogTitle>
        <DialogDescription>{{ t("rowDocument.hint", { count: source.rows.length }) }}</DialogDescription>
      </DialogHeader>
      <div class="flex flex-wrap items-center gap-2">
        <select class="h-8 max-w-48 rounded border bg-background px-2 text-sm" :value="selected" :aria-label="t('rowDocument.title')" :disabled="importing" @change="load(templates.find((item) => item.name === ($event.target as HTMLSelectElement).value))">
          <option value="">{{ t("rowDocument.new") }}</option>
          <option v-for="item in templates" :key="item.name" :value="item.name">{{ item.name }}</option>
        </select>
        <Input v-model="name" class="h-8 w-40" :placeholder="t('objects.name')" :aria-label="t('objects.name')" maxlength="80" />
        <Button size="sm" variant="outline" :disabled="!name.trim() || importing" @click="persist()">{{ t("common.save") }}</Button>
        <Button v-if="selected" size="sm" :variant="deleting ? 'destructive' : 'outline'" :disabled="importing" @click="deleting ? persist(true) : (deleting = true)">{{ deleting ? t("common.confirm") + " · " : "" }}{{ t("common.delete") }}</Button>
        <Button v-if="deleting" size="sm" variant="outline" @click="deleting = false">{{ t("common.cancel") }}</Button>
        <input ref="file" hidden type="file" accept=".yaml,.yml,.json" @change="importTemplate" />
        <Button size="sm" variant="outline" class="ml-auto" :disabled="importing" @click="file?.click()">{{ t("common.import") }} YAML / JSON</Button>
        <Button size="sm" variant="outline" :disabled="importing || saving" @click="saveFile(false)">{{ t("grid.export") }} YAML</Button>
      </div>
      <div class="flex min-h-0 flex-1 flex-col gap-3 md:flex-row">
        <div class="flex min-h-0 min-w-0 flex-1 flex-col gap-2">
          <div class="max-h-16 select-text overflow-auto break-words text-xs text-muted-foreground">{{ t("structureEditor.columns") }} · {{ source.columns.join(" · ") }}</div>
          <textarea v-model="text" data-native-clipboard spellcheck="false" :maxlength="maxTemplateLength" :disabled="importing" aria-label="YAML / JSON" class="min-h-0 flex-1 resize-none rounded-md border bg-muted/30 p-3 font-mono text-xs" />
          <p class="text-xs text-muted-foreground">{{ t("rowDocument.syntax") }}</p>
        </div>
        <iframe v-if="preview" class="min-h-0 min-w-0 flex-1 rounded-md border bg-white" :srcdoc="preview" sandbox="" referrerpolicy="no-referrer" :title="t('cellTransform.htmlPreview')" />
        <div v-else class="grid min-h-0 flex-1 place-items-center rounded-md border border-dashed text-sm text-muted-foreground">{{ t("cellTransform.htmlPreview") }}</div>
      </div>
      <p v-if="error" role="alert" class="text-xs text-destructive">{{ error }}</p>
      <DialogFooter>
        <Button size="sm" variant="outline" @click="emit('close')">{{ t("common.close") }}</Button>
        <Button size="sm" variant="outline" :disabled="importing" @click="render">{{ t("cellTransform.htmlPreview") }}</Button>
        <Button size="sm" :disabled="!preview || importing || saving" @click="saveFile(true)">{{ t("grid.exportHtml") }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
