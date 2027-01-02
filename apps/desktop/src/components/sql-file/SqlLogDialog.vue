<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref } from "vue";
import { useI18n } from "vue-i18n";
import { open } from "@tauri-apps/plugin-dialog";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { formatError } from "@/lib/backend/errorUtils";
import { createSqlLogReader, InvalidSqlLogError } from "./sqlLogReader";

const { t } = useI18n();
const emit = defineEmits<{ close: [] }>();
const viewer = ref<HTMLElement>();
const text = ref("");
const fileName = ref("");
const trimmed = ref(false);
const paused = ref(false);
const busy = ref(false);
const error = ref("");
let reader: ReturnType<typeof createSqlLogReader> | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
let disposed = false;

async function stop() {
  clearTimeout(timer);
  const old = reader;
  reader = undefined;
  await old?.close();
}

async function refresh() {
  const current = reader;
  if (disposed || !current || paused.value || busy.value) return;
  let delay = 1000;
  busy.value = true;
  try {
    const result = await current.poll();
    if (current !== reader || paused.value) return;
    error.value = "";
    const el = viewer.value;
    const atBottom = !el || el.scrollHeight - el.clientHeight - el.scrollTop <= 4;
    text.value = result.text;
    trimmed.value = result.trimmed;
    await nextTick();
    if (atBottom && el) el.scrollTop = el.scrollHeight;
    if (result.more) delay = 30;
  } catch (e) {
    if (current !== reader || paused.value) return;
    error.value = formatError(e);
    if (e instanceof InvalidSqlLogError) await stop();
  } finally {
    busy.value = false;
    // 轮转期间路径可能暂时不存在，等本次读取结束后再安排下一次检查。
    if (!disposed && current === reader && !paused.value) timer = setTimeout(refresh, delay);
  }
}

async function chooseFile() {
  if (busy.value) return;
  clearTimeout(timer);
  busy.value = true;
  try {
    const path = await open({ multiple: false, directory: false, filters: [{ name: "SQL", extensions: ["log", "sql", "txt"] }] });
    if (!path || disposed) return;
    await stop();
    if (disposed) return;
    fileName.value = path.split(/[\\/]/).pop() || path;
    text.value = "";
    trimmed.value = false;
    error.value = "";
    paused.value = false;
    reader = createSqlLogReader(path);
  } catch (e) {
    error.value = formatError(e);
    await stop();
  } finally {
    busy.value = false;
    if (!disposed) void refresh();
  }
}

function togglePause() {
  paused.value = !paused.value;
  clearTimeout(timer);
  if (!paused.value) void refresh();
}

onBeforeUnmount(() => {
  disposed = true;
  void stop().catch(() => console.warn("[SqlLogDialog] 无法关闭日志句柄"));
});
</script>

<template>
  <Dialog open @update:open="!$event && emit('close')">
    <DialogContent class="flex h-[82vh] flex-col gap-3 sm:max-w-[90vw]">
      <DialogHeader>
        <DialogTitle>{{ t("toolbar.sqlLog") }}</DialogTitle>
        <DialogDescription>{{ t("toolbar.sqlLogHint") }}</DialogDescription>
      </DialogHeader>
      <div class="flex items-center gap-3 text-xs">
        <Button variant="outline" size="sm" :disabled="busy" @click="chooseFile">{{ t("tableImport.selectFile") }}</Button>
        <span class="min-w-0 truncate font-mono">{{ fileName }}</span>
        <span v-if="trimmed" class="text-muted-foreground">{{ t("toolbar.sqlLogTrimmed") }}</span>
        <Button v-if="reader" variant="outline" size="sm" class="ml-auto" @click="togglePause">{{ t(paused ? "sqlServerTrace.resume" : "sqlServerTrace.pause") }}</Button>
      </div>
      <p v-if="error" role="alert" class="text-xs text-destructive">{{ error }}</p>
      <pre ref="viewer" tabindex="0" class="min-h-0 flex-1 overflow-auto rounded-md border bg-muted/30 p-3 font-mono text-xs leading-5 select-text">{{ text }}</pre>
    </DialogContent>
  </Dialog>
</template>
