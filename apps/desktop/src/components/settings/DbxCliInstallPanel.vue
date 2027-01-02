<script setup lang="ts">
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";
import { CheckCircle2, Copy, ExternalLink } from "@lucide/vue";
import { Button } from "@/components/ui/button";

defineProps<{ copied: string }>();
const emit = defineEmits<{ copy: [kind: `dbx-cli-${string}`, value: string]; releases: [] }>();
const { t } = useI18n();

const installLabel = (manager: string) => t("settings.dbxCliInstallVia", { manager });
const packageLabel = (platform: string) => t("settings.dbxCliPackageFor", { platform });

// 部署目标可以是另一台服务器，不根据桌面端的系统推断架构。
const options = computed(() => [
  { label: `${installLabel("npm")} · Node.js ≥ 18.18.0`, value: "npm install -g @dbx-app/cli" },
  { label: installLabel("Homebrew"), value: "brew tap t8y2/tap\nbrew install dbx-cli" },
  { label: packageLabel("Linux x64 · glibc"), value: "dbx-cli-linux-x64-gnu.tar.gz" },
  { label: packageLabel("Linux ARM64 · glibc"), value: "dbx-cli-linux-arm64-gnu.tar.gz" },
  { label: packageLabel("macOS Apple Silicon"), value: "dbx-cli-darwin-arm64.tar.gz" },
  { label: packageLabel("macOS Intel"), value: "dbx-cli-darwin-x64.tar.gz" },
  { label: packageLabel("Windows x64"), value: "dbx-cli-win32-x64.zip" },
  { label: packageLabel("Windows ARM64"), value: "dbx-cli-win32-arm64.zip" },
]);
const value = ref(options.value[0]!.value);
const archive = computed(() => value.value.startsWith("dbx-cli-"));
</script>

<template>
  <section class="space-y-2 rounded-md border p-3 text-xs">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <label for="dbx-cli-install" class="text-sm font-medium">{{ t("settings.dbxCliInstallTitle") }}</label>
      <select id="dbx-cli-install" v-model="value" class="h-8 min-w-0 rounded-md border bg-background px-2">
        <option v-for="option in options" :key="option.value" :value="option.value">{{ option.label }}</option>
      </select>
    </div>
    <p class="text-muted-foreground">{{ t("settings.dbxCliInstallHint") }}</p>
    <div class="flex min-w-0 items-center gap-2">
      <code class="min-w-0 flex-1 select-text rounded-md border bg-muted/20 px-3 py-2 break-all whitespace-pre-wrap">{{ value }}</code>
      <Button type="button" variant="outline" size="icon" :aria-label="t('common.copy')" :title="t('common.copy')" @click="emit('copy', `dbx-cli-${value}`, value)">
        <CheckCircle2 v-if="copied === `dbx-cli-${value}`" class="size-4" />
        <Copy v-else class="size-4" />
      </Button>
    </div>
    <div v-if="archive" class="flex flex-wrap items-center gap-2">
      <Button type="button" variant="outline" size="sm" class="gap-1.5 text-xs" @click="emit('releases')"> {{ t("settings.dbxCliOpenReleases") }} <ExternalLink class="size-3.5" /> </Button>
      <p class="min-w-48 flex-1 text-muted-foreground">{{ t("settings.dbxCliArchiveHint") }}</p>
    </div>
  </section>
</template>
