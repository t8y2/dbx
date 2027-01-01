<script setup lang="ts">
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";
import { useToast } from "@/composables/useToast";
import { formatLocalTimestampForFilename, getBrowserMemorySnapshot, type NativeProcessMemorySnapshot } from "@/lib/backend/debugLog";
import { getPlatform } from "@/lib/backend/platform";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { clearStallSamples, setStallRecording, stallRecording, stallSamples, STALL_HISTORY_LIMIT } from "@/lib/backend/uiStallReport";
import { UI_STALL_THRESHOLD_MS } from "@/lib/backend/uiStallMonitor";
import { saveTextFile } from "@/lib/export/saveTextFile";

const props = defineProps<{ appVersion?: string }>();
const { t } = useI18n();
const { toast } = useToast();
const saving = ref(false);
const longest = computed(() => Math.max(0, ...stallSamples.value.map((event) => event.durationMs)));
const recent = computed(() => stallSamples.value.slice(-5).reverse());

async function exportReport() {
  if (saving.value || !stallSamples.value.length) return;
  saving.value = true;
  const report = {
    appVersion: props.appVersion,
    runtime: isTauriRuntime() ? "desktop" : "web",
    platform: getPlatform(),
    exportedAt: new Date().toISOString(),
    thresholdMs: UI_STALL_THRESHOLD_MS,
    limit: STALL_HISTORY_LIMIT,
    memoryAtExport: getBrowserMemorySnapshot(),
    samples: stallSamples.value,
  };
  try {
    let residentBytes: number | undefined;
    if (isTauriRuntime()) {
      try {
        const { invoke } = await import("@tauri-apps/api/core");
        residentBytes = (await invoke<NativeProcessMemorySnapshot>("get_process_memory_info")).residentBytes;
      } catch {
        // 内存快照不可用时仍可导出已记录的卡顿，缺失值不记成零。
        residentBytes = undefined;
      }
    }
    const content = JSON.stringify({ ...report, residentBytesAtExport: residentBytes }, null, 2);
    await saveTextFile(content, `dbx-ui-stalls-${formatLocalTimestampForFilename()}.json`, "JSON", "json");
  } catch (error) {
    toast(t("grid.exportFailed", { message: error instanceof Error ? error.message : String(error) }), 5000);
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <div class="settings-item flex flex-col gap-3 rounded-md border bg-muted/20 px-3 py-2">
    <div class="flex items-center justify-between gap-4">
      <div class="space-y-1">
        <Label for="ui-stall-recording">{{ t("settings.uiStallRecording") }}</Label>
        <p class="text-xs text-muted-foreground">{{ t("settings.uiStallHint", { threshold: UI_STALL_THRESHOLD_MS, limit: STALL_HISTORY_LIMIT }) }}</p>
      </div>
      <Switch id="ui-stall-recording" :model-value="stallRecording" @update:model-value="setStallRecording" />
    </div>
    <ol v-if="recent.length" class="divide-y text-xs tabular-nums">
      <li v-for="(event, index) in recent" :key="index" class="flex items-center justify-between gap-2 py-1">
        <time :datetime="event.observedAt">{{ new Date(event.observedAt).toLocaleTimeString() }}</time>
        <span class="text-muted-foreground">{{ event.source }}</span>
        <span>{{ event.durationMs }} ms</span>
      </li>
    </ol>
    <div class="flex flex-wrap items-center gap-2">
      <span class="mr-auto text-xs">{{ t("settings.uiStallSummary", { count: stallSamples.length, longest }) }}</span>
      <Button type="button" variant="outline" size="sm" :disabled="!recent.length || saving" @click="clearStallSamples">{{ t("common.clear") }}</Button>
      <Button type="button" variant="outline" size="sm" :disabled="!recent.length || saving" @click="exportReport">{{ t("grid.export") }} JSON</Button>
    </div>
  </div>
</template>
