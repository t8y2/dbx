<script setup lang="ts">
import { computed, onMounted, ref, useId } from "vue";
import { useI18n } from "vue-i18n";
import { Input } from "@/components/ui/input";
import { getDefaultSshIdentityFile } from "@/lib/backend/api";
import { appendDebugLog } from "@/lib/backend/debugLog";
import type { SshConfigHostEntry } from "@/types/database";

const props = defineProps<{ host: string; hosts: readonly SshConfigHostEntry[]; disabled?: boolean }>();
const keyPath = defineModel<string | undefined>({ required: true });
const { t } = useI18n();
const hintId = useId();
const defaultIdentityFile = ref<string | null>(null);
const automaticPath = computed(() => {
  if (keyPath.value?.trim()) return null;
  const configuredIdentityFile = keyPath.value ? null : props.hosts.find((entry) => entry.alias === props.host)?.identity_file;
  return configuredIdentityFile || defaultIdentityFile.value;
});

onMounted(async () => {
  try {
    defaultIdentityFile.value = await getDefaultSshIdentityFile();
  } catch (error) {
    appendDebugLog("warn", "[SSH] Could not detect the default identity file", error);
  }
});
</script>

<template>
  <div class="min-w-0 space-y-1">
    <div class="flex items-center gap-1">
      <Input :model-value="keyPath ?? ''" class="min-w-0 flex-1" :disabled="disabled" :aria-label="t('connection.sshKeyPath')" :aria-describedby="automaticPath ? hintId : undefined" :placeholder="t('connection.sshKeyPathPlaceholder')" @update:model-value="(value) => (keyPath = String(value))" />
      <slot />
    </div>
    <p v-if="automaticPath" :id="hintId" class="break-all text-xs text-foreground" data-ssh-automatic-identity>
      {{ t("connection.sshKeyPathAutomatic", { path: automaticPath }) }}
    </p>
  </div>
</template>
