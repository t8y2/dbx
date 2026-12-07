<script setup lang="ts" generic="Username extends string | undefined, Password extends string | undefined">
import { computed } from "vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import PasswordInput from "@/components/ui/PasswordInput.vue";
import type { RedisAuthMode } from "@/types/database";

const props = defineProps<{
  label: string;
  assumeNoAuth?: boolean;
  drafts: Map<RedisAuthMode | undefined, { username?: string; password?: string; provided?: boolean }>;
}>();
const mode = defineModel<RedisAuthMode | undefined>("mode", { required: true });
const username = defineModel<Username>("username", { required: true });
const password = defineModel<Password>("password", { required: true });
const passwordProvided = defineModel<boolean | undefined>("passwordProvided");
const { t } = useI18n();
const authModes = [
  { value: "none", key: "connection.redisAuthNone" },
  { value: "password", key: "connection.redisAuthPassword" },
  { value: "username_password", key: "connection.redisAuthUsernamePassword" },
] as const;
const inferredMode = computed<RedisAuthMode | undefined>(() => {
  if (username.value?.trim()) return "username_password";
  if (password.value) return "password";
  return props.assumeNoAuth ? "none" : undefined;
});
const displayMode = computed(() => mode.value ?? inferredMode.value);

function selectMode(next: RedisAuthMode) {
  if (next === mode.value) return;
  props.drafts.set(mode.value, { username: username.value, password: password.value, provided: passwordProvided.value });
  const draft = props.drafts.get(next);
  if (draft) {
    username.value = (draft.username ?? "") as Username;
    password.value = (draft.password ?? "") as Password;
    passwordProvided.value = draft.provided;
  } else if (mode.value !== undefined || inferredMode.value !== next) {
    username.value = "" as Username;
    password.value = "" as Password;
    passwordProvided.value = undefined;
  }
  mode.value = next;
}
</script>

<template>
  <div class="grid grid-cols-4 items-start gap-4">
    <Label class="pt-2">{{ label }}</Label>
    <div role="group" :aria-label="label" class="col-span-3 space-y-2">
      <div class="flex flex-wrap gap-1">
        <Button v-for="item in authModes" :key="item.value" type="button" size="sm" :variant="displayMode === item.value ? 'default' : 'outline'" :aria-pressed="displayMode === item.value" @click="selectMode(item.value)">
          {{ t(item.key) }}
        </Button>
      </div>
      <p v-if="mode === undefined && displayMode !== 'none'" class="text-sm text-muted-foreground">{{ t("connection.redisLegacyAuthentication") }}</p>
      <Input v-if="displayMode === undefined || displayMode === 'username_password'" v-model="username" :aria-label="t('connection.user')" :placeholder="t('connection.user')" />
      <PasswordInput v-if="displayMode !== 'none'" v-model="password" :aria-label="t('connection.password')" :placeholder="t('connection.password')" @update:model-value="passwordProvided = undefined" />
      <label v-if="mode && mode !== 'none' && !password" class="flex items-center gap-2 text-sm">
        <input v-model="passwordProvided" type="checkbox" class="h-4 w-4 rounded border-border accent-primary" />
        {{ t("connection.redisUseEmptyPassword") }}
      </label>
    </div>
  </div>
</template>
