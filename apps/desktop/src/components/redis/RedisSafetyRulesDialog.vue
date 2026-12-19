<script setup lang="ts">
/**
 * Redis 危险命令管理弹窗（issue #16761：查看/修改 Redis 危险命令）。
 *
 * 以表格形式展示内置命令表中全部命令的四档安全分类（blocked/confirm/write/allowed），
 * 支持按命令名搜索、按档位筛选；用户可以把任意命令改档（改档即产生「自定义规则」，
 * 覆盖内置分类），也可以添加命令表中不存在的新命令，或一键重置全部自定义规则。
 *
 * 保存后写入 editorSettings.redisSafetyOverrides（持久化）并同步到分类模块，
 * 执行拦截、编辑器诊断、命令行控制台、只读写检测共用同一套覆盖结果。
 */
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { REDIS_COMMAND_TABLE, listRedisCommandTableNames } from "@/lib/redis/redisCommandTable";
import { REDIS_OVERRIDE_SAFETY_LEVELS, normalizeRedisSafetyCommandName, type RedisCommandSafety } from "@/lib/redis/redisCommandSafety";

const props = defineProps<{
  open: boolean;
  saving: boolean;
  error: string;
  /** 当前生效的自定义规则（命令名 → 档位）。 */
  overrides: Record<string, string>;
}>();
const emit = defineEmits<{ "update:open": [boolean]; save: [Record<string, string>] }>();

const { t } = useI18n();

type RuleRow = { name: string; level: RedisCommandSafety; builtin: RedisCommandSafety | undefined; overridden: boolean };

/** 保存前的规则快照（打开弹窗时恢复）。 */
const draft = ref<Record<string, RedisCommandSafety>>({});
const search = ref("");
/** 档位筛选：空字符串表示全部。 */
const levelFilter = ref<"" | RedisCommandSafety>("");
/** 手动追加的新命令名输入框。 */
const newCommand = ref("");
const newCommandLevel = ref<RedisCommandSafety>("blocked");
const newCommandInvalid = ref(false);

watch(
  () => props.open,
  (open) => {
    if (!open) return;
    draft.value = Object.fromEntries(Object.entries(props.overrides).map(([name, level]) => [name, level as RedisCommandSafety]));
    search.value = "";
    levelFilter.value = "";
    newCommand.value = "";
    newCommandInvalid.value = false;
  },
);

/** 某命令的内置档位（用于「默认」列展示与排序）。 */
function builtinLevel(name: string): RedisCommandSafety | undefined {
  return REDIS_COMMAND_TABLE[name]?.safety;
}

/** 全量行：内置命令 + 用户添加的自定义命令。 */
const allRows = computed<RuleRow[]>(() => {
  const names = new Set<string>([...listRedisCommandTableNames(), ...Object.keys(draft.value)]);
  const rows: RuleRow[] = [];
  for (const name of names) {
    const overridden = draft.value[name];
    rows.push({ name, level: overridden ?? builtinLevel(name) ?? "blocked", builtin: builtinLevel(name), overridden: overridden !== undefined && overridden !== builtinLevel(name) });
  }
  return rows.sort((a, b) => a.name.localeCompare(b.name));
});

/** 搜索 + 档位筛选后的展示行。 */
const visibleRows = computed<RuleRow[]>(() => {
  const keyword = search.value.trim().toUpperCase();
  return allRows.value.filter((row) => {
    if (levelFilter.value && row.level !== levelFilter.value) return false;
    if (keyword && !row.name.includes(keyword)) return false;
    return true;
  });
});

/** 自定义规则条数（含与默认同值的冗余项）。 */
const overrideCount = computed(() => Object.keys(draft.value).length);

/** 展示中可见的自定义规则条数（配合「仅看自定义」定位）。 */
const visibleOverrideCount = computed(() => visibleRows.value.filter((row) => row.overridden).length);

function setLevel(row: RuleRow, event: Event) {
  const level = (event.target as HTMLSelectElement).value as RedisCommandSafety;
  if (!REDIS_OVERRIDE_SAFETY_LEVELS.includes(level)) return;
  if (level === row.builtin) {
    // 改回内置档位 → 删除覆盖项（保持配置最小化）。
    if (row.overridden || draft.value[row.name] !== undefined) delete draft.value[row.name];
    return;
  }
  draft.value[row.name] = level;
}

/** 命令表中不存在、由用户手动添加的命令。 */
function isUserAdded(row: RuleRow): boolean {
  return row.builtin === undefined;
}

function addNewCommand() {
  const name = normalizeRedisSafetyCommandName(newCommand.value);
  if (!name || name.length > 64) {
    newCommandInvalid.value = true;
    return;
  }
  newCommandInvalid.value = false;
  draft.value[name] = newCommandLevel.value;
  // 追加后清空筛选并聚焦到新命令，方便确认结果。
  search.value = name;
  levelFilter.value = "";
  newCommand.value = "";
}

function removeOverride(name: string) {
  delete draft.value[name];
}

function resetAll() {
  draft.value = {};
}

function save() {
  emit("save", Object.fromEntries(Object.entries(draft.value).map(([name, level]) => [name, level])));
}

/** 档位徽标样式：与全局状态色规范一致（默认绿、异常红），不引入黄色/紫色。 */
function builtinBadgeClass(level: RedisCommandSafety): string {
  switch (level) {
    case "blocked":
      return "rounded bg-destructive/10 px-1 py-0.5 text-[10px] text-destructive";
    case "confirm":
      return "rounded bg-muted px-1 py-0.5 text-[10px] text-foreground";
    default:
      return "rounded bg-primary/10 px-1 py-0.5 text-[10px] text-primary";
  }
}
</script>

<template>
  <Dialog :open="open" @update:open="emit('update:open', $event)">
    <DialogContent class="sm:max-w-3xl">
      <DialogHeader
        ><DialogTitle>{{ t("redisSafetyRules.title") }}</DialogTitle></DialogHeader
      >
      <p class="text-xs text-muted-foreground">{{ t("redisSafetyRules.help") }}</p>

      <!-- 工具行：搜索 / 档位筛选 / 新增命令 -->
      <div class="flex flex-wrap items-center gap-2">
        <Input v-model="search" class="w-56" :placeholder="t('redisSafetyRules.search')" :aria-label="t('redisSafetyRules.search')" />
        <select v-model="levelFilter" class="h-8 rounded border bg-background px-2 text-xs" :aria-label="t('redisSafetyRules.levelFilter')">
          <option value="">{{ t("redisSafetyRules.levelAll") }}</option>
          <option v-for="level in REDIS_OVERRIDE_SAFETY_LEVELS" :key="level" :value="level">{{ t(`redisSafetyRules.level.${level}`) }}</option>
        </select>
        <div class="flex items-center gap-1">
          <Input v-model="newCommand" class="w-40" :placeholder="t('redisSafetyRules.addPlaceholder')" :aria-label="t('redisSafetyRules.addPlaceholder')" @keyup.enter="addNewCommand" />
          <select v-model="newCommandLevel" class="h-8 rounded border bg-background px-2 text-xs" :aria-label="t('redisSafetyRules.newLevel')">
            <option v-for="level in REDIS_OVERRIDE_SAFETY_LEVELS" :key="level" :value="level">{{ t(`redisSafetyRules.level.${level}`) }}</option>
          </select>
          <Button variant="outline" size="sm" @click="addNewCommand">{{ t("redisSafetyRules.add") }}</Button>
        </div>
        <p v-if="newCommandInvalid" role="alert" class="text-xs text-destructive">{{ t("redisSafetyRules.addInvalid") }}</p>
      </div>

      <!-- 规则表格 -->
      <div class="max-h-[55vh] overflow-y-auto rounded border">
        <table class="w-full border-collapse text-xs">
          <thead class="sticky top-0 bg-muted">
            <tr>
              <th class="px-2 py-1.5 text-left font-medium">{{ t("redisSafetyRules.columnCommand") }}</th>
              <th class="px-2 py-1.5 text-left font-medium">{{ t("redisSafetyRules.columnDefault") }}</th>
              <th class="px-2 py-1.5 text-left font-medium">{{ t("redisSafetyRules.columnLevel") }}</th>
              <th class="px-2 py-1.5 text-left font-medium">{{ t("redisSafetyRules.columnAction") }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in visibleRows" :key="row.name" :class="{ 'bg-muted/40': row.overridden }" class="border-t">
              <td class="px-2 py-1.5 font-mono">
                {{ row.name }}
                <span v-if="isUserAdded(row)" class="ml-1 rounded bg-muted px-1 py-0.5 text-[10px]">{{ t("redisSafetyRules.userAdded") }}</span>
              </td>
              <td class="px-2 py-1.5">
                <span v-if="row.builtin" :class="builtinBadgeClass(row.builtin)">{{ t(`redisSafetyRules.level.${row.builtin}`) }}</span>
                <span v-else class="text-muted-foreground">—</span>
              </td>
              <td class="px-2 py-1.5">
                <select :value="row.level" class="h-7 rounded border bg-background px-1.5 text-xs" :aria-label="t('redisSafetyRules.columnLevel')" @change="setLevel(row, $event)">
                  <option v-for="level in REDIS_OVERRIDE_SAFETY_LEVELS" :key="level" :value="level">{{ t(`redisSafetyRules.level.${level}`) }}</option>
                </select>
              </td>
              <td class="px-2 py-1.5">
                <button v-if="row.overridden" class="text-xs text-muted-foreground underline-offset-2 hover:underline" @click="removeOverride(row.name)">{{ t("redisSafetyRules.remove") }}</button>
                <span v-else class="text-muted-foreground">—</span>
              </td>
            </tr>
            <tr v-if="visibleRows.length === 0">
              <td colspan="4" class="px-2 py-6 text-center text-muted-foreground">{{ t("redisSafetyRules.empty") }}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <p class="text-xs text-muted-foreground">
        {{ t("redisSafetyRules.summary", { total: visibleRows.length, overrides: overrideCount, visibleOverrides: visibleOverrideCount }) }}
      </p>
      <p v-if="error" role="alert" class="text-sm text-destructive">{{ error }}</p>

      <DialogFooter>
        <Button variant="outline" :disabled="saving" @click="resetAll">{{ t("redisSafetyRules.reset") }}</Button>
        <Button variant="outline" :disabled="saving" @click="emit('update:open', false)">{{ t("redisSafetyRules.cancel") }}</Button>
        <Button :disabled="saving" @click="save">{{ t("redisSafetyRules.save") }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
