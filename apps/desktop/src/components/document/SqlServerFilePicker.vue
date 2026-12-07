<script setup lang="ts">
import { computed, nextTick, onMounted, reactive, ref, useId, useTemplateRef, watch } from "vue";
import { ArrowUp, ChevronDown, ChevronRight, File, Folder, FolderOpen, HardDrive, Loader2, RefreshCw, Search } from "@lucide/vue";
import { ListboxContent, ListboxItem, ListboxRoot, TreeItem, TreeRoot } from "reka-ui";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { Dialog, DialogFooter, DialogHeader, DialogScrollContent, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { formatError } from "@/lib/backend/errorUtils";
import {
  comparableRestorePath,
  isBackupFileName,
  isDiskBackupPath,
  isRestoreFilePath,
  isServerPath,
  joinServerPath,
  listServerDirectorySql,
  listServerDrivesSql,
  matchesServerExtension,
  readServerDirectory,
  readServerDrives,
  serverDirectoryTrail,
  splitServerPath,
  type SqlServerBackupKind,
} from "@/lib/database/sqlServerMaintenanceSql";
import type { QueryResult } from "@/types/database";

const props = defineProps<{
  mode: "backup" | "restore" | "primary" | "data" | "log" | "directory" | "destination";
  initialDirectory: string;
  initialName?: string;
  backupKind?: SqlServerBackupKind;
  anyBackupExtension?: boolean;
  query: (sql: string) => Promise<QueryResult>;
  restoreFocus: () => void;
}>();
const emit = defineEmits<{ close: []; choose: [path: string] }>();
const { t } = useI18n();
const id = useId();
const types = {
  backup: { extensions: [".bak"], label: "backupFileType", title: "locateBackupTarget" },
  restore: { extensions: [".bak", ".trn", ".log"], label: "restoreFileType", title: "locateBackupFile" },
  primary: { extensions: [".mdf"], label: "dataFileType", title: "locateDatabaseFile" },
  data: { extensions: [".ndf"], label: "secondaryFileType", title: "locateDatabaseFile" },
  log: { extensions: [".ldf"], label: "logFileType", title: "locateDatabaseFile" },
  directory: { extensions: [], label: "allFiles", title: "locateDirectory" },
  destination: { extensions: [], label: "allFiles", title: "locateRestoreDestination" },
};
const kind = computed(() => (props.mode === "backup" && props.backupKind === "log" ? { ...types.backup, extensions: [".bak", ".trn"], label: "backupLogFileType" } : types[props.mode]));
const saving = computed(() => props.mode === "backup" || props.mode === "destination");
const folderOnly = computed(() => props.mode === "directory");
const allFiles = ref(false);
const directory = ref("");
const address = ref("");
const fileName = ref(props.initialName ?? "");
const fileSearch = ref("");
const manual = ref(false);
const manualPath = ref("");
const canSearchFiles = computed(() => !saving.value && !folderOnly.value && !manual.value);
const rootError = ref("");
const roots = ref<string[]>([]);
const knownPaths = ref<string[]>([]);
const expanded = ref<string[]>([]);
const treePane = ref<HTMLElement>();
const table = reactive(new Map<string, ReturnType<typeof readServerDirectory>>());
const pending = reactive(new Set<string>());
const errors = reactive(new Map<string, string>());
const pathKey = comparableRestorePath;
const currentKey = computed(() => pathKey(directory.value));
const parent = computed(() => serverDirectoryTrail(directory.value).slice(-2, -1)[0]);

interface FolderNode {
  path: string;
  label: string;
  children?: FolderNode[];
}

function folderNode(path: string, root = false): FolderNode {
  const key = pathKey(path);
  const entries = table.get(key);
  const folders = new Map(
    (entries ?? [])
      .filter(({ file }) => !file)
      .map(({ name }) => {
        const child = joinServerPath(path, name);
        return [pathKey(child), child];
      }),
  );
  for (const child of knownPaths.value) {
    if (pathKey(serverDirectoryTrail(child).slice(-2, -1)[0] ?? "") === key && !folders.has(pathKey(child))) folders.set(pathKey(child), child);
  }
  return {
    path,
    label: root ? path : splitServerPath(path).name,
    children: !entries || folders.size ? (expanded.value.includes(key) ? [...folders.values()].sort((a, b) => a.localeCompare(b)).map((child) => folderNode(child)) : []) : undefined,
  };
}

const tree = computed(() => roots.value.map((path) => folderNode(path, true)));
const selectedNode = computed(() => (directory.value ? { path: directory.value, label: "" } : undefined));
const nodeKey = ({ path }: FolderNode) => pathKey(path ?? "");
const listedFiles = computed(() => (table.get(currentKey.value) ?? []).filter(({ file }) => file).map(({ name }) => name));
const searchTerm = computed(() => (canSearchFiles.value && table.has(currentKey.value) ? fileSearch.value.trim().toLowerCase() : ""));
const visibleFiles = computed(() => {
  const term = searchTerm.value;
  return listedFiles.value.filter((name) => (allFiles.value || matchesServerExtension(name, kind.value.extensions)) && (!term || name.toLowerCase().includes(term)));
});
const fileList = useTemplateRef("file-list");
watch(
  visibleFiles,
  () => {
    // Reka's old tab stop can point to a file removed by the filter.
    const list = fileList.value;
    if (canSearchFiles.value && list && !list.highlightedElement?.isConnected) void list.highlightSelected(undefined, false);
  },
  { flush: "post" },
);
function validName(name: string) {
  if (props.mode === "backup") return props.anyBackupExtension ? isDiskBackupPath(`C:\\${name}`) && !/[\\/]/.test(name) : isBackupFileName(name, props.backupKind);
  return Boolean(name && name !== "." && name !== ".." && !/[\\/\0]/.test(name) && (allFiles.value || matchesServerExtension(name, kind.value.extensions)));
}

const chosen = computed(() => {
  if (manual.value) {
    const path = manualPath.value.trim();
    if (!isServerPath(path)) return "";
    const { directory, name } = splitServerPath(path);
    if (props.mode === "destination") return isRestoreFilePath(path) ? path : "";
    return folderOnly.value || (isServerPath(directory) && validName(name)) ? path : "";
  }
  if (!directory.value) return "";
  if (folderOnly.value) return directory.value;
  if (!validName(fileName.value)) return "";
  const path = joinServerPath(directory.value, fileName.value);
  return props.mode !== "destination" || isRestoreFilePath(path) ? path : "";
});

async function loadFolder(path: string, refresh = false) {
  const key = pathKey(path);
  if ((!refresh && table.has(key)) || pending.has(key)) return;
  pending.add(key);
  errors.delete(key);
  try {
    const result = await props.query(listServerDirectorySql(path));
    const entries = readServerDirectory(result);
    if (result.truncated || result.has_more) errors.set(key, t("sqlServerMaintenance.listingTruncated"));
    table.set(
      key,
      entries.sort((a, b) => a.name.localeCompare(b.name)),
    );
  } catch (cause) {
    errors.set(key, formatError(cause));
  } finally {
    pending.delete(key);
  }
}

function selectFolder(path: string) {
  if (!saving.value && pathKey(path) !== currentKey.value) fileName.value = "";
  directory.value = path;
  address.value = path;
  void loadFolder(path);
}

function reveal(path: string, starting = false) {
  const trail = serverDirectoryTrail(path);
  const root = trail[0];
  const leaf = trail[trail.length - 1];
  if (!root || !leaf) return;
  roots.value = [...new Map([...roots.value, root].map((entry) => [pathKey(entry), entry])).values()].sort();
  knownPaths.value = [...new Set([...knownPaths.value, ...trail.slice(1)])];
  expanded.value = [...new Set([...expanded.value, ...trail.slice(0, -1).map(pathKey)])];
  selectFolder(leaf);
  if (starting) fileName.value = props.initialName ?? "";
  void nextTick(() => treePane.value?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" }));
}

watch(expanded, (keys, previous) => {
  function load(nodes: FolderNode[]) {
    for (const node of nodes) {
      const key = nodeKey(node);
      if (keys.includes(key) && !previous.includes(key)) void loadFolder(node.path);
      if (node.children?.length) load(node.children);
    }
  }
  load(tree.value);
});

onMounted(async () => {
  if (props.initialDirectory) reveal(props.initialDirectory, true);
  try {
    const drives = readServerDrives(await props.query(listServerDrivesSql));
    roots.value = [...new Map([...drives, ...roots.value].map((path) => [pathKey(path), path])).values()].sort();
    if (!roots.value.length) rootError.value = t("sqlServerMaintenance.noDrives");
  } catch (cause) {
    if (!roots.value.length) rootError.value = formatError(cause);
  }
});

function goToAddress() {
  if (isServerPath(address.value.trim())) reveal(address.value.trim());
}

function setManual() {
  if (!manual.value) manualPath.value = chosen.value || address.value;
  manual.value = !manual.value;
}

function accept() {
  if (chosen.value) emit("choose", chosen.value);
}
</script>

<template>
  <Dialog :open="true" @update:open="(open) => !open && emit('close')">
    <DialogScrollContent class="flex min-h-0 flex-col gap-3 sm:max-w-[720px]" data-slot="sqlserver-file-picker" @pointer-down-outside.prevent @close-auto-focus.prevent="props.restoreFocus">
      <DialogHeader class="shrink-0 pr-8">
        <DialogTitle class="text-base">{{ t(`sqlServerMaintenance.${kind.title}`) }}</DialogTitle>
      </DialogHeader>
      <div class="flex shrink-0 items-center gap-2">
        <Label :for="`${id}-address`" class="hidden shrink-0 sm:inline">{{ t("sqlServerMaintenance.location") }}</Label>
        <Input :id="`${id}-address`" v-model="address" class="flex-1 font-mono" :aria-label="t('sqlServerMaintenance.location')" @keydown.enter.prevent="goToAddress" />
        <Button size="sm" variant="outline" :disabled="!isServerPath(address.trim())" @click="goToAddress">{{ t("sqlServerMaintenance.goTo") }}</Button>
        <Button size="icon-sm" variant="ghost" :aria-label="t('sqlServerMaintenance.up')" :title="t('sqlServerMaintenance.up')" :disabled="!parent" @click="parent && selectFolder(parent)"><ArrowUp /></Button>
        <Button size="icon-sm" variant="ghost" :aria-label="t('sqlServerMaintenance.refreshFolder')" :title="t('sqlServerMaintenance.refreshFolder')" :disabled="!directory || pending.has(currentKey)" @click="loadFolder(directory, true)"><RefreshCw /></Button>
      </div>
      <div class="grid h-[clamp(7rem,44vh,21rem)] min-h-0 shrink grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-2 text-xs">
        <section class="flex min-h-0 min-w-0 flex-col overflow-hidden rounded-md border bg-background">
          <h3 class="shrink-0 border-b bg-muted/55 px-2.5 py-1.5 font-medium">{{ t("sqlServerMaintenance.folders") }}</h3>
          <div ref="treePane" class="min-h-0 flex-1 overflow-auto p-1">
            <TreeRoot v-slot="{ flattenItems }" v-model:expanded="expanded" :model-value="selectedNode" :items="tree" :get-key="nodeKey" :aria-label="t('sqlServerMaintenance.folders')" class="min-w-max">
              <TreeItem
                v-for="item in flattenItems"
                :key="item._id"
                v-bind="item.bind"
                :title="item.value.path"
                class="flex h-7 cursor-default items-center gap-1 rounded-sm pr-2 whitespace-nowrap outline-none hover:bg-muted focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring data-selected:bg-accent data-selected:text-accent-foreground"
                :style="{ paddingInlineStart: `${(item.level - 1) * 0.875 + 0.25}rem` }"
                @select="selectFolder(item.value.path)"
                @toggle="(event) => event.detail.originalEvent.type === 'click' && event.preventDefault()"
              >
                <template #default="{ isExpanded, handleToggle }">
                  <span aria-hidden="true" class="grid size-5 shrink-0 place-items-center rounded-sm hover:bg-muted-foreground/15" :class="{ invisible: !item.hasChildren }" data-slot="folder-toggle" @click.stop="handleToggle">
                    <component :is="isExpanded ? ChevronDown : ChevronRight" class="size-3 text-muted-foreground" />
                  </span>
                  <component :is="item.level === 1 ? HardDrive : isExpanded ? FolderOpen : Folder" class="size-3.5 shrink-0 text-muted-foreground" />
                  <span>{{ item.value.label }}</span>
                </template>
              </TreeItem>
            </TreeRoot>
            <p v-if="rootError" class="px-2 py-1 text-muted-foreground" role="status">{{ rootError }}</p>
          </div>
        </section>
        <section class="flex min-h-0 min-w-0 flex-col overflow-hidden rounded-md border bg-background">
          <h3 class="shrink-0 border-b bg-muted/55 px-2.5 py-1.5 font-medium">{{ t("sqlServerMaintenance.files") }}</h3>
          <div v-if="canSearchFiles" class="relative mx-2 mt-1.5 shrink-0">
            <Search aria-hidden="true" class="pointer-events-none absolute start-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input :id="`${id}-file-search`" v-model="fileSearch" type="search" :aria-label="t('sqlServerMaintenance.searchFileName')" :placeholder="t('sqlServerMaintenance.searchFileName')" class="h-7 ps-7 text-xs md:text-xs" />
          </div>
          <div class="min-h-0 flex-1 overflow-auto p-1">
            <p v-if="pending.has(currentKey)" class="flex items-center gap-2 px-2 py-1 text-muted-foreground" role="status"><Loader2 class="size-4 motion-safe:animate-spin" />{{ t("sqlServerMaintenance.browsing") }}</p>
            <p v-if="errors.get(currentKey)" class="break-words whitespace-pre-wrap px-2 py-1 text-destructive" role="alert">{{ errors.get(currentKey) }}</p>
            <p v-if="!pending.has(currentKey) && !visibleFiles.length && (searchTerm || !errors.has(currentKey))" class="px-2 py-1 text-muted-foreground" role="status">
              {{ t(searchTerm ? "common.noMatches" : directory ? "sqlServerMaintenance.emptyDirectory" : "sqlServerMaintenance.chooseFolder") }}
            </p>
            <ListboxRoot v-if="visibleFiles.length" :key="currentKey" ref="file-list" :default-value="fileName" selection-behavior="replace" :disabled="folderOnly || manual">
              <ListboxContent :aria-label="t('sqlServerMaintenance.files')" class="min-w-max">
                <ListboxItem
                  v-for="name in visibleFiles"
                  :key="name"
                  :value="name"
                  :title="name"
                  class="flex h-7 cursor-default items-center gap-1.5 rounded-sm px-1.5 whitespace-nowrap outline-none hover:bg-muted data-highlighted:ring-1 data-highlighted:ring-inset data-highlighted:ring-ring data-[state=checked]:bg-accent data-[state=checked]:text-accent-foreground"
                  @select="!folderOnly && !manual && (fileName = name)"
                  @dblclick="!folderOnly && !manual && accept()"
                >
                  <File class="size-3.5 shrink-0 text-muted-foreground" /><span>{{ name }}</span>
                </ListboxItem>
              </ListboxContent>
            </ListboxRoot>
          </div>
        </section>
      </div>
      <div class="grid grid-cols-[minmax(0,1fr)_auto] items-end gap-2">
        <div v-if="manual || !folderOnly" class="min-w-0 space-y-1">
          <Label :for="`${id}-file`">{{ t(manual ? "sqlServerMaintenance.manualPath" : "sqlServerMaintenance.fileName") }}</Label>
          <Input v-if="manual" :id="`${id}-file`" v-model="manualPath" class="font-mono" @keydown.enter.prevent="accept" />
          <Input v-else :id="`${id}-file`" v-model="fileName" class="font-mono" @keydown.enter.prevent="accept" />
        </div>
        <div v-if="!folderOnly" class="col-start-2 min-w-0 space-y-1">
          <Label :for="`${id}-file-type`">{{ t("sqlServerMaintenance.fileType") }}</Label>
          <select :id="`${id}-file-type`" v-model="allFiles" class="h-8 max-w-[38vw] rounded-md border border-input bg-background px-2 text-xs focus-visible:ring-2 focus-visible:ring-ring">
            <option :value="false">{{ t(`sqlServerMaintenance.${kind.label}`) }}</option>
            <option :value="true">{{ t("sqlServerMaintenance.allFiles") }}</option>
          </select>
        </div>
      </div>
      <DialogFooter class="shrink-0">
        <Button size="sm" variant="ghost" class="sm:mr-auto" @click="setManual">{{ t(manual ? "sqlServerMaintenance.serverDisks" : "sqlServerMaintenance.manualPath") }}</Button>
        <Button size="sm" variant="outline" @click="emit('close')">{{ t("common.cancel") }}</Button>
        <Button size="sm" :disabled="!chosen" @click="accept">{{ t(saving ? "sqlServerMaintenance.usePath" : folderOnly ? "sqlServerMaintenance.useDirectory" : "sqlServerMaintenance.useFile") }}</Button>
      </DialogFooter>
    </DialogScrollContent>
  </Dialog>
</template>
