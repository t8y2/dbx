<script setup lang="ts">
import { computed } from "vue";
import { useI18n } from "vue-i18n";
import { CheckCircle2, Copy } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { buildMcpHttpClientConfig, MCP_HTTP_CLIENT_TABS, MCP_HTTP_TOKEN_ENV_VAR, MCP_HTTP_TOKEN_PLACEHOLDER, type McpHttpClientTab } from "@/lib/mcp/mcpConfigTemplates";

const props = withDefaults(
  defineProps<{
    endpoint: string;
    accessToken?: string | null;
    copiedTab?: McpHttpClientTab | "";
    defaultOpen?: boolean;
  }>(),
  {
    accessToken: null,
    copiedTab: "",
    defaultOpen: true,
  },
);

const emit = defineEmits<{
  copy: [payload: { tab: McpHttpClientTab; text: string }];
}>();

const activeTab = defineModel<McpHttpClientTab>("tab", { default: "claude" });
const { t } = useI18n();
const hasAccessToken = computed(() => Boolean(props.accessToken?.trim()));

function configFor(tab: McpHttpClientTab): string {
  return buildMcpHttpClientConfig(tab, {
    endpoint: props.endpoint,
    accessToken: props.accessToken,
  });
}
</script>

<template>
  <details :open="defaultOpen" class="rounded-md border bg-muted/20 p-3 text-xs" data-mcp-http-client-config>
    <summary class="cursor-pointer font-medium">{{ t("settings.mcpHttpClientConfigTitle") }}</summary>
    <div class="mt-3 space-y-3">
      <Tabs v-model="activeTab" class="space-y-3">
        <TabsList class="settings-mcp-config-tabs h-auto min-h-8 w-full min-w-0 max-w-full justify-start gap-1 overflow-x-auto overflow-y-hidden overscroll-x-contain group-data-horizontal/tabs:h-auto">
          <TabsTrigger v-for="option in MCP_HTTP_CLIENT_TABS" :key="option.value" :value="option.value" class="settings-mcp-config-tab h-7 flex-none shrink-0 px-2.5">
            {{ option.labelKey ? t(option.labelKey) : option.label }}
          </TabsTrigger>
        </TabsList>

        <TabsContent v-for="option in MCP_HTTP_CLIENT_TABS" :key="option.value" :value="option.value" class="m-0">
          <div class="space-y-2">
            <div class="rounded-md border bg-background/60 px-3 py-2 text-xs text-muted-foreground">
              {{ t(option.hintKey) }}
            </div>
            <div v-if="option.tokenMode === 'env'" class="rounded-md border bg-background/60 px-3 py-2 text-xs text-muted-foreground" data-mcp-http-env-hint>
              {{ t("settings.mcpHttpEnvTokenHint", { envVar: MCP_HTTP_TOKEN_ENV_VAR }) }}
            </div>
            <div v-else-if="option.tokenMode === 'vscode-input'" class="rounded-md border bg-background/60 px-3 py-2 text-xs text-muted-foreground" data-mcp-http-vscode-hint>
              {{ t("settings.mcpHttpVsCodeInputHint") }}
            </div>
            <div v-else-if="hasAccessToken" class="rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200" data-mcp-http-plaintext-warning>
              {{ t("settings.mcpHttpPlaintextTokenWarning") }}
            </div>
            <div v-else class="rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200" data-mcp-http-placeholder-hint>
              {{ t("settings.mcpHttpPlaceholderTokenHint", { placeholder: MCP_HTTP_TOKEN_PLACEHOLDER }) }}
            </div>
            <div class="relative rounded-md border bg-background p-3">
              <pre class="max-h-56 overflow-auto whitespace-pre pr-9 text-xs leading-relaxed"><code>{{ configFor(option.value) }}</code></pre>
              <Button type="button" variant="outline" size="icon" class="absolute right-2 top-2 h-7 w-7" :title="t('common.copy')" @click="emit('copy', { tab: option.value, text: configFor(option.value) })">
                <CheckCircle2 v-if="copiedTab === option.value" class="h-3.5 w-3.5 text-green-500" />
                <Copy v-else class="h-3.5 w-3.5" />
              </Button>
            </div>
          </div>
        </TabsContent>
      </Tabs>
    </div>
  </details>
</template>
