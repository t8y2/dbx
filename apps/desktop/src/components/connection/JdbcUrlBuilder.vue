<script setup lang="ts">
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { CONNECTION_PROFILES } from "@/types/generated/connectionProfiles";
import { buildConnectionUrlCopy } from "@/lib/connection/connectionUrlBuilder";

const { t } = useI18n();
const emit = defineEmits<{ apply: [url: string] }>();
const profiles = ["postgres", "mysql", "mariadb", "sqlserver", "oracle"] as const;
const profile = ref<(typeof profiles)[number]>("postgres");
const host = ref("");
const port = ref<number | string>(CONNECTION_PROFILES[profile.value].port);
const database = ref("");
const generated = computed(() => {
  const address = host.value.trim();
  const number = Number(port.value);
  const name = database.value.trim();
  if (!address || /[\s/@\\?#;,%=]/.test(address) || !Number.isInteger(number) || number < 1 || number > 65535 || !name) return null;
  if (profile.value === "oracle" && !/^[a-zA-Z0-9._$-]+$/.test(name)) return null;
  // 主机与端口分开输入，IPv6 地址允许带或不带方括号。
  const authority = address.includes(":") && !address.startsWith("[") ? `[${address}]` : address;
  try {
    new URL(`http://${authority}:${number}`);
  } catch {
    return null;
  }
  return buildConnectionUrlCopy({ db_type: CONNECTION_PROFILES[profile.value].type, driver_profile: profile.value, host: address, port: number, database: name, username: "", password: "" }, "jdbcUrl");
});
</script>

<template>
  <details class="ml-[25%] rounded border px-3 py-2">
    <summary class="cursor-pointer text-xs font-medium">{{ t("connection.jdbcUrlBuilder") }}</summary>
    <div class="mt-3 grid grid-cols-3 gap-2 text-xs">
      <label class="grid min-w-0 gap-1">
        {{ t("connection.type") }}
        <select v-model="profile" name="profile" class="h-9 rounded-md border bg-background px-2" @change="port = CONNECTION_PROFILES[profile].port">
          <option v-for="id in profiles" :key="id" :value="id">{{ CONNECTION_PROFILES[id].label }}</option>
        </select>
      </label>
      <label class="grid min-w-0 gap-1">
        {{ t("connection.host") }}
        <Input v-model="host" name="host" placeholder="localhost" />
      </label>
      <label class="grid min-w-0 gap-1">
        {{ t("diff.port") }}
        <Input v-model.number="port" type="number" name="port" min="1" max="65535" />
      </label>
      <label class="col-span-3 grid gap-1">
        {{ t(profile === "oracle" ? "connection.serviceNameOnly" : "connection.database") }}
        <Input v-model="database" name="database" />
      </label>
      <div class="col-span-3 flex items-center gap-2">
        <output class="min-w-0 flex-1 break-all font-mono text-muted-foreground">{{ generated }}</output>
        <Button type="button" size="sm" :disabled="!generated" @click="generated && emit('apply', generated)">{{ t("connection.parameterEditor.apply") }}</Button>
      </div>
    </div>
  </details>
</template>
