<script setup lang="ts">
import { computed } from "vue";
import { useI18n } from "vue-i18n";
import { CheckCircle2, Copy, Loader2 } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { isWindows } from "@/lib/backend/platform";
import type { McpServerStatus } from "@/lib/backend/tauri";
import { MCP_NPM_UPDATE_COMMAND, mcpUpdateAvailability, windowsMcpCmd } from "@/lib/mcp/mcpUpdateStatus";

type InstallCommand = "install" | "install-cmd";
const props = defineProps<{
  web?: boolean;
  mcpStatus: McpServerStatus | null;
  busy: boolean;
  mcpInstalling: boolean;
  mcpInstallError: boolean;
  mcpInstallMessage: string;
  mcpCopied: string;
}>();
const emit = defineEmits<{ install: []; dismiss: []; copy: [kind: InstallCommand, command: string] }>();
const { t } = useI18n();
const mcpNativeMigrationAvailable = computed(() => props.mcpStatus?.installation_source === "npm");
const mcpWindowsUnknown = computed(() => Boolean(isWindows() && props.mcpStatus?.installation_source === "native" && mcpUpdateAvailability(props.mcpStatus) === null));
const mcpCommand = computed(() => {
  if (!props.mcpStatus) return isWindows() ? 'powershell -NoProfile -Command "irm https://dbxio.com/install-mcp.ps1 | iex"' : "curl -fsSL https://dbxio.com/install-mcp | sh";
  return props.mcpStatus.installed ? props.mcpStatus.update_command : props.mcpStatus.install_command;
});

const mcpManualCommands = computed<Array<{ label: string; kind: InstallCommand; command?: string }>>(() => [
  { label: "CMD (x64)", kind: "install-cmd", command: windowsMcpCmd(props.mcpStatus) },
  { label: "PowerShell", kind: "install", command: mcpCommand.value },
]);

const isUpToDate = computed(() => Boolean(props.mcpStatus?.installed && !props.mcpStatus.update_available && !mcpWindowsUnknown.value && !mcpNativeMigrationAvailable.value));
const mcpInstallDisabled = computed(() => props.mcpInstalling || props.busy || isUpToDate.value);
const mcpInstallButtonLabel = computed(() => {
  if (props.mcpInstalling) return t("settings.mcpInstalling");
  if (mcpWindowsUnknown.value) return t("settings.mcpUpdateButton");
  if (mcpNativeMigrationAvailable.value) return t("settings.mcpSwitchToNativeButton");
  if (!props.mcpStatus?.installed) return t("settings.mcpInstallButton");
  return props.mcpStatus.update_available ? t("settings.mcpUpdateButton") : t("settings.mcpUpToDate");
});
</script>
<template>
  <div v-if="web" class="space-y-2">
    <Label>npm · {{ t("settings.mcpUpdateCommand") }}</Label>
    <div class="flex min-w-0 items-center gap-2">
      <code class="min-w-0 flex-1 select-text rounded-md border bg-background px-3 py-2 text-xs break-all">{{ MCP_NPM_UPDATE_COMMAND }}</code>
      <Button type="button" variant="outline" size="icon" :title="t('common.copy')" :aria-label="t('common.copy')" @click="emit('copy', 'install', MCP_NPM_UPDATE_COMMAND)">
        <CheckCircle2 v-if="mcpCopied === 'install'" class="h-4 w-4 text-green-500" />
        <Copy v-else class="h-4 w-4" />
      </Button>
    </div>
    <p class="text-xs text-muted-foreground">{{ t("settings.mcpWebNpmUpdateHint") }}</p>
  </div>
  <div v-else class="space-y-2">
    <Label v-if="!isWindows()">{{ mcpStatus?.installed && !mcpNativeMigrationAvailable ? t("settings.mcpUpdateCommand") : t("settings.mcpInstallCommand") }}</Label>
    <p v-if="mcpNativeMigrationAvailable" class="rounded-md border border-blue-500/30 bg-blue-500/5 px-3 py-2 text-xs text-blue-700 dark:text-blue-300">
      {{ t("settings.mcpNativeMigrationHint") }}
    </p>
    <div class="flex min-w-0 items-center gap-2">
      <span v-if="isWindows()" class="flex-1 text-xs text-muted-foreground">{{ t("settings.mcpWindowsNative") }}</span>
      <template v-else>
        <div class="min-w-0 flex-1 overflow-x-auto rounded-md border bg-background px-3 py-2 font-mono text-xs whitespace-nowrap">
          {{ mcpCommand }}
        </div>
        <Button type="button" variant="outline" size="icon" :title="t('common.copy')" @click="emit('copy', 'install', mcpCommand)">
          <CheckCircle2 v-if="mcpCopied === 'install'" class="h-4 w-4 text-green-500" />
          <Copy v-else class="h-4 w-4" />
        </Button>
      </template>
      <Button type="button" variant="default" :disabled="mcpInstallDisabled" @click="emit('install')">
        <Loader2 v-if="mcpInstalling" class="mr-2 h-4 w-4 animate-spin" />
        <CheckCircle2 v-if="!mcpInstalling && isUpToDate" class="mr-2 h-4 w-4" />
        {{ mcpInstallButtonLabel }}
      </Button>
    </div>
    <details v-if="isWindows()" class="space-y-2 text-xs">
      <summary class="cursor-pointer">{{ t("settings.mcpManualCommands") }}</summary>
      <div v-for="item in mcpManualCommands" :key="item.kind" class="space-y-1">
        <Label>{{ item.label }}</Label>
        <div v-if="item.command" class="flex min-w-0 items-center gap-2">
          <code class="min-w-0 flex-1 select-text rounded-md border bg-background px-3 py-2 break-all">{{ item.command }}</code>
          <Button type="button" variant="outline" size="icon" :title="t('common.copy')" @click="emit('copy', item.kind, item.command)">
            <CheckCircle2 v-if="mcpCopied === item.kind" class="h-4 w-4 text-green-500" />
            <Copy v-else class="h-4 w-4" />
          </Button>
        </div>
        <p v-else class="text-muted-foreground">{{ t("settings.mcpCmdUnavailable") }}</p>
      </div>
    </details>
    <div
      v-if="mcpInstallMessage"
      :role="mcpInstallError ? 'alert' : 'status'"
      :class="['text-xs px-3 py-2 rounded-md border', mcpInstallError ? 'bg-red-50 text-red-700 border-red-200 dark:bg-red-950/30 dark:text-red-300 dark:border-red-800' : 'bg-green-50 text-green-700 border-green-200 dark:bg-green-950/30 dark:text-green-300 dark:border-green-800']"
    >
      {{ mcpInstallMessage }}
      <button v-if="isWindows()" type="button" class="ml-2 underline" @click="emit('dismiss')">{{ t("common.close") }}</button>
    </div>
  </div>
</template>
