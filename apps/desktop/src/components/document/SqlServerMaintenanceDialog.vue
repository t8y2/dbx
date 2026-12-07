<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useId, watch } from "vue";
import { useI18n } from "vue-i18n";
import { DatabaseBackup, FolderOpen, Loader2, RotateCcw } from "@lucide/vue";
import { useMediaQuery } from "@vueuse/core";
import { Button } from "@/components/ui/button";
import { Dialog, DialogFooter, DialogHeader, DialogScrollContent, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import SqlServerFilePicker from "./SqlServerFilePicker.vue";
import * as api from "@/lib/backend/api";
import { formatError } from "@/lib/backend/errorUtils";
import { uuid } from "@/lib/common/utils";
import { executeWithProductionContextGuard } from "@/lib/database/productionExecutionGuard";
import {
  alterRestoreAccessSql,
  attachDatabaseSql,
  backupContentsSql,
  backupDatabaseSql,
  backupDatabasesSql,
  backupDestinationChangedMarker,
  backupDeviceKey,
  backupEncryptionAlgorithms,
  backupEncryptorsSql,
  backupFileChoicesSql,
  backupRegisteredDevicesSql,
  backupServerSettingsSql,
  backupTailLogSql,
  backupTapeDevicesSql,
  backupVerificationErrorMarker,
  backupWithVerificationSql,
  comparableRestorePath,
  guardBackupDiskMedia,
  defaultBackupFileName,
  finalizeRestoreSql,
  inspectPrimaryFileSql,
  instanceDirectoriesSql,
  isAzureBackupUrl,
  isBackupExpirationDate,
  isBackupFileName,
  isDiskBackupPath,
  isRestoreChainCompatible,
  isRestoreFilePath,
  isServerPath,
  joinServerPath,
  legacyBackupDirectorySql,
  planRestoreMoves,
  readBackupContents,
  readBackupDatabases,
  readBackupDevices,
  readBackupEncryptors,
  readBackupFileChoices,
  readBackupMediaId,
  readBackupServerSettings,
  readBackupTapes,
  readInstanceDirectories,
  readLegacyBackupDirectory,
  readPrimaryDatabaseName,
  readPrimaryFiles,
  readRestoreFileOwners,
  readRestoreFiles,
  readRestoreHeader,
  readRestoreTarget,
  readServerFileStatus,
  recoverRestoreAccessSql,
  restoreFileExistsSql,
  restoreFileListSql,
  restoreFileOwnersSql,
  restoreHeaderSql,
  restoreSequenceSql,
  restoreTargetSql,
  splitServerPath,
  type AttachFile,
  type BackupDevice,
  type BackupFileChoice,
  type BackupMediaIdentity,
  type BackupOptions,
  type RestoreBackupSet,
  type RestoreRecoveryOptions,
  type SqlServerBackupKind,
  type SqlServerMaintenanceSource,
} from "@/lib/database/sqlServerMaintenanceSql";
import { useConnectionStore } from "@/stores/connectionStore";

const { source } = defineProps<{ source: SqlServerMaintenanceSource }>();
const emit = defineEmits<{ close: [] }>();
const { t } = useI18n();
const store = useConnectionStore();
const id = useId();
const connection = computed(() => store.getConfig(source.connectionId));
const writable = computed(() => connection.value?.db_type === "sqlserver" && !connection.value.read_only);
const title = computed(() => t(`sqlServerMaintenance.${source.mode}`));
const database = ref(source.mode === "backup" ? source.database : "");
const selectedFile = ref("");
const file = selectedFile;
const backupKind = ref<SqlServerBackupKind>("full");
const backupDatabases = ref<ReturnType<typeof readBackupDatabases>>([]);
const backupSettings = ref<ReturnType<typeof readBackupServerSettings>>();
const backupDatabase = computed(() => backupDatabases.value.find(({ name }) => name === database.value));
const backupRecoveryModel = computed(() => backupDatabase.value?.model);
const backupMaster = computed(() => backupDatabase.value?.id === 1 || database.value === "master");
const backupLogAllowed = computed(() => !backupMaster.value && (backupRecoveryModel.value === "FULL" || backupRecoveryModel.value === "BULK_LOGGED"));
const backupFilesAllowed = computed(() => backupKind.value !== "log" && !backupMaster.value && !!backupRecoveryModel.value);
const copyOnly = ref(false);
const backupScope = ref<"database" | "files">("database");
const backupFileChoices = ref<BackupFileChoice[]>([]);
const backupFiles = ref<BackupFileChoice[]>([]);
const draftFiles = ref<BackupFileChoice[]>([]);
const backupDeviceType = ref<BackupDevice["kind"]>("disk");
const backupDeviceLists = ref<Record<BackupDevice["kind"], BackupDevice[]>>({ disk: [], tape: [], url: [] });
const backupDevices = computed(() => backupDeviceLists.value[backupDeviceType.value]);
const registeredBackupDevices = ref<BackupDevice[]>([]);
const physicalTapes = ref<BackupDevice[]>([]);
const tapeChoices = computed(() => [...registeredBackupDevices.value.filter(({ kind }) => kind === "tape"), ...physicalTapes.value]);
const selectedBackupDevices = ref<string[]>([]);
const highlightedDevice = computed(() => (selectedBackupDevices.value.length === 1 ? backupDevices.value.find((device) => backupDeviceKey(device) === selectedBackupDevices.value[0]) : undefined));
let suggestedBackupPath = "";
const backupRetentionEdited = ref(false);
const backupNewMedia = ref(false);
const existingMediaMode = ref<"append" | "overwrite">("append");
const backupMedia = computed<BackupOptions["media"]>(() => (backupNewMedia.value ? "format" : existingMediaMode.value));
const checkBackupMedia = ref(false);
const existingMediaName = ref("");
const newMediaName = ref("");
const newMediaDescription = ref("");
const backupVerify = ref(false);
const backupChecksum = ref(false);
const backupContinue = ref(false);
const backupLogMode = ref<"truncate" | "tail">("truncate");
const backupTailConfirmed = ref(false);
const backupUnload = ref(false);
const suggestedSetName = computed(() => t("sqlServerMaintenance.defaultSetName", { database: database.value, type: t(`sqlServerMaintenance.${backupTypeLabel(backupKind.value)}`) }).slice(0, 128));
const customSetName = ref<string>();
const backupDescription = ref("");
const backupExpiry = ref<"days" | "date">("days");
const backupRetainDays = ref<number | string>(0);
const backupExpiryDate = ref("");
const backupCompression = ref<NonNullable<BackupOptions["compression"]>>("default");
const backupEncrypt = ref(false);
const backupAlgorithm = ref<(typeof backupEncryptionAlgorithms)[number]>("AES_128");
const backupEncryptors = ref<ReturnType<typeof readBackupEncryptors>>([]);
const backupEncryptor = ref<number | "">("");
const encryptorsError = ref("");
const encryptionAvailable = computed(() => !!backupSettings.value?.encryption && (backupDeviceType.value === "url" || backupMedia.value === "format"));
const usesTailLog = computed(() => backupKind.value === "log" && backupLogMode.value === "tail");
const expiration = computed<BackupOptions["expiration"]>(() => {
  if (backupDeviceType.value === "url") return undefined;
  if (backupExpiry.value === "date") return { date: backupExpiryDate.value };
  const days = backupRetainDays.value;
  return typeof days === "number" ? { days } : undefined;
});
const backupOptions = computed<BackupOptions>(() => ({
  kind: backupKind.value,
  devices: backupDevices.value,
  components: backupScope.value === "files" ? backupFiles.value : undefined,
  copyOnly: copyOnly.value,
  media: backupDeviceType.value === "url" ? "append" : backupMedia.value,
  checkMedia: checkBackupMedia.value,
  mediaName: backupMedia.value === "format" ? newMediaName.value : existingMediaName.value,
  mediaDescription: newMediaDescription.value,
  checksum: backupChecksum.value,
  continueOnError: backupContinue.value,
  tail: usesTailLog.value,
  unloadTape: backupUnload.value,
  name: customSetName.value ?? suggestedSetName.value,
  description: backupDescription.value,
  expiration: expiration.value,
  compression: backupCompression.value,
  encryption: backupEncrypt.value && encryptionAvailable.value && backupEncryptor.value !== "" && backupEncryptors.value[backupEncryptor.value] ? { algorithm: backupAlgorithm.value, encryptor: backupEncryptors.value[backupEncryptor.value]! } : undefined,
}));
const diskTargets = ref<Awaited<ReturnType<typeof inspectBackupDisks>>>();
const backupDestructive = computed(() => backupDeviceType.value !== "url" && backupMedia.value !== "append");
const backupNeedsConfirmation = computed(() => !!backupDevices.value.length && (backupDestructive.value || backupDeviceType.value === "tape" || !!diskTargets.value?.some(({ state }) => state === "file" || state === "unknown")));
const backupPathError = computed(() => {
  if (diskTargets.value?.some(({ state }) => state === "directory")) return "backupTargetDirectory";
  if (backupDestructive.value && diskTargets.value?.some(({ state, mediaId }) => state !== "missing" && !mediaId)) return "backupOverwriteUnverified";
  return "";
});
const backupReady = computed(
  () =>
    backupDevices.value.length > 0 &&
    (backupDeviceType.value !== "disk" || diskTargets.value !== undefined) &&
    !backupPathError.value &&
    database.value !== "tempdb" &&
    (backupKind.value !== "log" || backupLogAllowed.value) &&
    (!usesTailLog.value || !!backupRecoveryModel.value) &&
    (backupScope.value !== "files" || (backupFilesAllowed.value && backupFiles.value.length > 0)) &&
    (!backupEncrypt.value || (encryptionAvailable.value && !!backupOptions.value.encryption)) &&
    (backupDeviceType.value === "url" || (backupExpiry.value === "date" ? isBackupExpirationDate(backupExpiryDate.value) : backupRetainDaysValid.value)),
);
const backupPopup = ref<"files" | "destination" | "contents">();
const backupPopupError = ref("");
const backupPopupLoading = ref(false);
const popupValue = ref("");
const backupContents = ref<ReturnType<typeof readBackupContents>>([]);
const backupRetainDaysValid = computed(() => typeof backupRetainDays.value === "number" && Number.isInteger(backupRetainDays.value) && backupRetainDays.value >= 0 && backupRetainDays.value <= 99999);
const backupCanAddPopupDevice = computed(() =>
  backupDeviceType.value === "url" ? isAzureBackupUrl(popupValue.value.trim()) && !backupDevices.value.some(({ path }) => path === popupValue.value.trim()) : !!popupValue.value && popupDevices.value.some((device) => backupDeviceKey(device) === popupValue.value),
);
const backupPage = ref("general");
const checkingBackupEncryptors = ref(false);
const backupFileTrigger = ref<InstanceType<typeof Button>>();
const backupAddTrigger = ref<InstanceType<typeof Button>>();
let backupPopupTrigger: HTMLElement | undefined;
let backupPopupRequest = 0;
const backupWide = useMediaQuery("(min-width: 640px)");
const backupSelectClass = "h-8 w-full min-w-0 rounded-md border border-input bg-background px-2 text-sm focus-visible:ring-2 focus-visible:ring-ring disabled:bg-input/50 disabled:opacity-50";
type AttachRow = AttachFile & { path: string };
const attachFiles = ref<AttachRow[]>([]);
const attachError = ref("");
const checkingAttach = ref(false);
const rebuildLog = ref(false);
const attachReady = computed(() => {
  const paths = attachFiles.value.filter(({ path }) => path).map(({ path }) => comparableRestorePath(path));
  return paths.length > 0 && new Set(paths).size === paths.length && attachFiles.value.every(({ kind, path }) => !!path || (kind === "log" && rebuildLog.value));
});
const canRebuildLog = computed(() => attachFiles.value.some(({ kind, path }) => kind === "log" && !path) && attachFiles.value.every(({ kind, path, originalPath }) => (kind !== "log" ? !!path : !path && isLocalPhysicalPath(originalPath))));
const replace = ref(false);
const confirmed = ref(false);
const backupSets = ref<RestoreBackupSet[]>([]);
const checkedPositions = ref<number[]>([]);
const selection = computed(() => backupSets.value.filter(({ position }) => checkedPositions.value.includes(position)));
const selectionError = computed(() => {
  if (!backupSets.value.length) return "";
  if (!backupSets.value.some(({ type }) => type === 1)) return "fullOnly";
  if (selection.value[0]?.type !== 1) return "fullFirst";
  if (selection.value.some(({ type, database: name }) => ![1, 2, 5].includes(type) || name !== selection.value[0]?.database)) return "unsupportedSelection";
  if (selection.value.some(({ identity }) => !identity)) return "replaceBackupChanged";
  return isRestoreChainCompatible(selection.value) ? "" : "incompatibleRestoreChain";
});
const restoreTarget = ref<Awaited<ReturnType<typeof lookupRestoreTarget>>>();
const targetError = ref("");
const inspecting = ref(false);
const headerError = ref("");
const error = ref("");
const status = ref<"configure" | "running" | "done" | "stopped" | "backupVerifyFailed">("configure");
const preparing = ref(false);
let activeRun: { clientSessionId: string; current?: { executionId: string; transport: ReturnType<typeof api.executeQuery> }; stop?: "close" | "afterStep" } | undefined;
const cancelling = ref(false);
const recovering = ref(false);
const stoppedRestoreMessage = ref("");
const elapsed = ref(0);
let stopWaiting: (() => void) | undefined;
let disposed = false;

type PickerField = "main" | "backupDisk" | "dataDirectory" | "logDirectory" | "standbyFile" | "tailLog" | number | { logicalName: string };
const picker = ref<{ field: PickerField; mode: "backup" | "restore" | "primary" | "data" | "log" | "directory" | "destination"; initialDirectory: string; initialName?: string }>();
let pickerTrigger: HTMLElement | undefined;
const defaults = ref({ backup: "", data: "", log: "" });
let loadDefaults: Promise<void> | undefined;
let headerRevision = 0;
let attachRevision = 0;
const restorePage = ref("general");
const viewedRestoreFiles = ref(false);
const relocateAll = ref(true);
const restoreOverrides = ref<{ data?: string; log?: string }>({});
const restoreLocations = computed(() => ({ data: restoreOverrides.value.data ?? defaults.value.data, log: restoreOverrides.value.log ?? defaults.value.log }));
const restoreFileOverrides = ref(new Map<string, string>());
const restoreBasePosition = computed(() => (selection.value[0]?.type === 1 ? selection.value[0].position : undefined));
const restoreFiles = ref<Awaited<ReturnType<typeof lookupRestoreFiles>>>([]);
const restoreFilesError = ref("");
const restoreDestinations = ref(new Map<string, string>());
const previewPending = ref(false);
const previewError = ref("");
const recovery = ref<RestoreRecoveryOptions["recovery"]>("RECOVERY");
const recoveryHint = computed(() => (recovery.value === "RECOVERY" ? "recoveryHint" : recovery.value === "NORECOVERY" ? "noRecoveryHint" : "standbyHint"));
const keepReplication = ref(false);
const restrictedUser = ref(false);
const standbyFile = ref("");
const backupTail = ref(false);
const tailLogPath = ref("");
const tailNoRecovery = ref(true);
const closeConnections = ref(true);
const promptBeforeBackup = ref(false);
const nextRestoreSet = ref<RestoreBackupSet>();
const continueButton = ref<InstanceType<typeof Button>>();
let resumeRestore: (() => void) | undefined;

const restorePaths = computed(() => ({ folders: relocateAll.value ? restoreLocations.value : undefined, overrides: restoreFileOverrides.value }));
const restoreOptions = computed(() => ({
  replace: replace.value,
  recovery: { recovery: recovery.value, standbyFile: standbyFile.value.trim(), keepReplication: keepReplication.value, restrictedUser: restrictedUser.value },
  tailLog: backupTail.value ? { path: tailLogPath.value.trim(), leaveRestoring: tailNoRecovery.value } : undefined,
  closeConnections: closeConnections.value,
  prompt: promptBeforeBackup.value,
}));
const tailAvailable = computed(() => canBackUpTail(restoreTarget.value));
const validTailPath = computed(() => isRestoreFilePath(tailLogPath.value.trim()) && isBackupFileName(splitServerPath(tailLogPath.value.trim()).name, "log"));

const busy = computed(() => preparing.value || status.value === "running");
const validTarget = computed(() => !!database.value.trim() && database.value.trim().length <= 128 && !database.value.includes("\0"));
const canStart = computed(() => {
  if (!writable.value || busy.value || status.value !== "configure" || picker.value || inspecting.value || !validTarget.value) return false;
  if (source.mode === "backup") return backupReady.value && !backupPopup.value && (!backupNeedsConfirmation.value || confirmed.value) && (!usesTailLog.value || backupTailConfirmed.value);
  if (!isServerPath(file.value)) return false;
  if (source.mode === "restore") {
    return (
      !!restoreFiles.value.length && !selectionError.value && restoreTarget.value !== undefined && !previewPending.value && !previewError.value && (recovery.value !== "STANDBY" || isRestoreFilePath(standbyFile.value.trim())) && (!backupTail.value || (tailAvailable.value && validTailPath.value))
    );
  }
  return confirmed.value && attachReady.value && !checkingAttach.value;
});

watch(
  [database, file, attachFiles, rebuildLog, backupOptions, backupVerify],
  () => {
    confirmed.value = false;
  },
  { flush: "sync" },
);

function describeError(cause: unknown): string {
  const message = formatError(cause);
  return /\b(?:3201|5120)\b/.test(message) ? `${message}\n${t("sqlServerMaintenance.pathHint")}` : message;
}

async function queryMetadata(sql: string) {
  const result = await api.executeQuery(source.connectionId, "master", sql, undefined, undefined, { executionMode: "simple" });
  if (result.error || result.execution_error) throw new Error(result.error ? formatError(result.error) : t("sqlServerMaintenance.executionFailed"));
  return result;
}

async function initializeFolders() {
  try {
    await store.ensureConnected(source.connectionId);
    if (disposed || !writable.value) return;
    const paths = readInstanceDirectories(await queryMetadata(instanceDirectoriesSql));
    if (!paths || disposed) return;
    defaults.value = paths;
    if (source.mode !== "attach" && !paths.backup && paths.data && !paths.data.startsWith("/")) {
      const backup = readLegacyBackupDirectory(await queryMetadata(legacyBackupDirectorySql));
      if (!disposed) defaults.value.backup = backup;
    }
    if (!disposed && source.mode === "backup") suggestBackupDisk();
  } catch {
    // Browsing and absolute paths still work when instance defaults are unavailable.
  }
}

const backupMetadataErrors = ref<string[]>([]);

async function loadBackupMetadata() {
  if (source.mode !== "backup" || disposed || !writable.value) return;
  await Promise.all(
    [
      queryMetadata(backupDatabasesSql)
        .then(readBackupDatabases)
        .then((rows) => {
          if (!disposed) backupDatabases.value = rows;
        }),
      queryMetadata(backupServerSettingsSql)
        .then(readBackupServerSettings)
        .then((settings) => {
          if (disposed) return;
          backupSettings.value = settings;
          if (isBackupExpirationDate(settings.date) && !backupExpiryDate.value) backupExpiryDate.value = settings.date;
          if (settings.retention !== undefined && Number.isInteger(settings.retention) && settings.retention >= 0 && settings.retention <= 99999 && !backupRetentionEdited.value) backupRetainDays.value = settings.retention;
        }),
      queryMetadata(backupRegisteredDevicesSql)
        .then(readBackupDevices)
        .then((devices) => {
          if (!disposed) registeredBackupDevices.value = devices;
        }),
      queryMetadata(backupTapeDevicesSql)
        .then(readBackupTapes)
        .then((devices) => {
          if (!disposed) physicalTapes.value = devices;
        })
        .catch(() => {
          /* Some SQL Server platforms do not expose tape enumeration. */
        }),
    ].map((job) =>
      job.catch((cause: unknown) => {
        if (!disposed) backupMetadataErrors.value = [...new Set([...backupMetadataErrors.value, describeError(cause)])];
      }),
    ),
  );
}

function backupTypeLabel(kind: SqlServerBackupKind) {
  return kind === "full" ? "setFull" : kind === "differential" ? "setDifferential" : "transactionLog";
}

function suggestBackupDisk() {
  const folder = defaults.value.backup;
  const index = backupDeviceLists.value.disk.findIndex(({ path }) => path === suggestedBackupPath);
  if (!folder || (suggestedBackupPath && index < 0)) return;
  const previousKey = index >= 0 ? backupDeviceKey(backupDeviceLists.value.disk[index]!) : "";
  suggestedBackupPath = joinServerPath(folder, defaultBackupFileName(database.value, new Date(), backupKind.value));
  const device: BackupDevice = { kind: "disk", path: suggestedBackupPath };
  if (index < 0) backupDeviceLists.value.disk = [device];
  else if (!backupDeviceLists.value.disk.some((row, rowIndex) => rowIndex !== index && backupDeviceKey(row) === backupDeviceKey(device))) {
    backupDeviceLists.value.disk = backupDeviceLists.value.disk.map((row, rowIndex) => (rowIndex === index ? device : row));
    if (backupDeviceType.value === "disk") selectedBackupDevices.value = selectedBackupDevices.value.map((key) => (key === previousKey ? backupDeviceKey(device) : key));
  }
}

watch(database, () => {
  if (source.mode !== "backup") return;
  backupFiles.value = [];
  backupScope.value = "database";
  customSetName.value = undefined;
  backupKind.value = "full";
  copyOnly.value = false;
  suggestBackupDisk();
});
watch(backupKind, (kind) => {
  if (kind === "differential") copyOnly.value = false;
  if (kind === "log") backupScope.value = "database";
  else backupLogMode.value = "truncate";
  suggestBackupDisk();
});
watch(backupLogAllowed, (allowed) => {
  if (!allowed && backupKind.value === "log") backupKind.value = "full";
});
watch(backupRecoveryModel, (model) => {
  if (model === "SIMPLE" && backupFiles.value.some(({ readOnly }) => !readOnly)) {
    backupFiles.value = [];
    backupScope.value = "database";
  }
});
watch(backupDeviceType, () => {
  selectedBackupDevices.value = [];
});
watch(
  backupOptions,
  () => {
    backupTailConfirmed.value = false;
  },
  { flush: "sync" },
);
watch(encryptionAvailable, (available) => {
  if (!available) backupEncrypt.value = false;
});
watch([backupPage, encryptionAvailable], async ([page, available]) => {
  if (page !== "backupOptions" || !available || backupEncryptors.value.length || checkingBackupEncryptors.value) return;
  checkingBackupEncryptors.value = true;
  encryptorsError.value = "";
  try {
    backupEncryptors.value = readBackupEncryptors(await queryMetadata(backupEncryptorsSql));
  } catch (cause) {
    encryptorsError.value = describeError(cause);
  } finally {
    checkingBackupEncryptors.value = false;
  }
});

async function openBackupPopup(page: NonNullable<typeof backupPopup.value>, event: Event) {
  if (!writable.value || busy.value || backupPopup.value || picker.value || (page === "files" && !backupFilesAllowed.value)) return;
  const request = ++backupPopupRequest;
  const current = () => !disposed && backupPopup.value === page && backupPopupRequest === request;
  const trigger = event.currentTarget as HTMLElement;
  backupPopupTrigger = trigger.tagName === "INPUT" ? (backupFileTrigger.value?.$el as HTMLElement | undefined) : trigger;
  backupPopupError.value = "";
  backupPopupLoading.value = false;
  popupValue.value = "";
  backupPopup.value = page;
  if (page === "destination") return;
  const device = highlightedDevice.value;
  backupPopupLoading.value = true;
  try {
    if (page === "files") {
      backupFileChoices.value = [];
      draftFiles.value = [];
      const choices = readBackupFileChoices(await queryMetadata(backupFileChoicesSql(database.value)));
      if (current()) {
        backupFileChoices.value = choices;
        draftFiles.value = availableFileChoices.value.filter((choice) => backupFiles.value.some((file) => sameBackupChoice(file, choice)));
      }
    } else if (device) {
      backupContents.value = [];
      const contents = device.kind === "disk" && (await probeFile(device.path)) === "missing" ? [] : readBackupContents(await queryMetadata(backupContentsSql([device])));
      if (current()) backupContents.value = contents;
    }
  } catch (cause) {
    if (current()) backupPopupError.value = describeError(cause);
  } finally {
    if (current()) backupPopupLoading.value = false;
  }
}

function returnBackupPopupFocus(event: Event) {
  event.preventDefault();
  backupPopupTrigger?.focus();
}

function sameBackupChoice(a: BackupFileChoice, b: BackupFileChoice) {
  return a.kind === b.kind && a.name === b.name;
}

function updateDraftFiles(choice: BackupFileChoice, checked: boolean) {
  const keep = draftFiles.value.filter((file) => !sameBackupChoice(file, choice) && !(checked && choice.kind === "group" && file.group === choice.group));
  draftFiles.value = checked ? [...keep, choice] : keep;
}

function commitBackupFiles() {
  if (backupPopupLoading.value || backupPopupError.value || !draftFileSelection.value.length) return;
  backupFiles.value = draftFileSelection.value;
  backupScope.value = "files";
  backupPopup.value = undefined;
}

const availableFileChoices = computed(() => backupFileChoices.value.filter(({ readOnly }) => readOnly || backupRecoveryModel.value !== "SIMPLE"));
const draftFileSelection = computed(() => availableFileChoices.value.filter((choice) => draftFiles.value.some((file) => sameBackupChoice(file, choice))));
const popupDevices = computed(() =>
  (backupDeviceType.value === "tape" ? tapeChoices.value : registeredBackupDevices.value.filter(({ kind }) => kind === "disk")).filter(
    (item, index, all) => all.findIndex((candidate) => backupDeviceKey(candidate) === backupDeviceKey(item)) === index && !backupDevices.value.some((current) => backupDeviceKey(current) === backupDeviceKey(item)),
  ),
);

function addBackupDevice(device: BackupDevice) {
  const key = backupDeviceKey(device);
  const devices = backupDevices.value;
  if (devices.length >= 64) return;
  if (devices.some((item) => backupDeviceKey(item) === key)) {
    error.value = t("sqlServerMaintenance.backupDuplicateDevice");
    return;
  }
  error.value = "";
  backupDeviceLists.value[device.kind] = [...devices, device];
  selectedBackupDevices.value = [key];
}

function commitPopupDestination() {
  const device = backupDeviceType.value === "url" ? (isAzureBackupUrl(popupValue.value.trim()) ? { kind: "url" as const, path: popupValue.value.trim() } : undefined) : popupDevices.value.find((item) => backupDeviceKey(item) === popupValue.value);
  if (!device || backupDevices.value.some((item) => backupDeviceKey(item) === backupDeviceKey(device))) return;
  addBackupDevice(device);
  backupPopup.value = undefined;
}

function removeBackupDevices() {
  const type = backupDeviceType.value;
  backupDeviceLists.value[type] = backupDevices.value.filter((item) => !selectedBackupDevices.value.includes(backupDeviceKey(item)));
  selectedBackupDevices.value = [];
  backupAddTrigger.value?.$el.focus();
}

function buildBackupSql(target: string, options: BackupOptions, verify: boolean, disks: typeof diskTargets.value) {
  const diskGuard = options.devices[0]?.kind === "disk" && options.media !== "append";
  const preflight = diskGuard
    ? guardBackupDiskMedia(
        options.devices,
        (disks ?? []).map(({ mediaId }) => mediaId),
      )
    : "";
  return preflight + (verify ? backupWithVerificationSql(target, options) : backupDatabaseSql(target, options));
}

async function openPicker(field: PickerField, event: MouseEvent) {
  if (!writable.value || busy.value || picker.value) return;
  const trigger = event.currentTarget as HTMLElement;
  await (loadDefaults ??= initializeFolders());
  if (disposed || !writable.value || busy.value || picker.value || !trigger.isConnected) return;
  pickerTrigger = trigger;
  trigger.focus();
  if (field === "backupDisk") {
    const initialDirectory = splitServerPath(highlightedDevice.value?.path ?? "").directory || defaults.value.backup;
    const name = defaultBackupFileName(database.value, new Date(), backupKind.value);
    const initialName = backupDevices.value.some(({ path }) => comparableRestorePath(path) === comparableRestorePath(joinServerPath(initialDirectory, name))) ? "" : name;
    picker.value = { field, mode: "backup", initialDirectory, initialName };
    return;
  }
  if (field === "dataDirectory" || field === "logDirectory") {
    const location = restoreLocations.value[field === "dataDirectory" ? "data" : "log"];
    picker.value = { field, mode: "directory", initialDirectory: location };
    return;
  }
  if (field === "standbyFile" || field === "tailLog" || typeof field === "object") {
    const row = typeof field === "object" ? restoreFiles.value.find(({ logicalName }) => field.logicalName === logicalName) : undefined;
    const path = row ? restoreFilePath(row) : field === "standbyFile" ? standbyFile.value : tailLogPath.value;
    const { directory, name } = splitServerPath(path);
    const start = row && !relocateAll.value && !restoreFileOverrides.value.has(row.logicalName) && !isLocalPhysicalPath(path) ? restoreLocations.value[row.type === "L" ? "log" : "data"] : directory;
    picker.value = { field, mode: field === "tailLog" ? "backup" : "destination", initialDirectory: start || defaults.value.backup || splitServerPath(file.value).directory, initialName: name };
    return;
  }
  const attached = typeof field === "number" ? attachFiles.value.find(({ id }) => id === field) : undefined;
  if (typeof field === "number" && !attached) return;
  const chosen = attached?.path || (field === "main" ? file.value : "");
  const location = splitServerPath(chosen);
  const mode = attached ? attached.kind : source.mode === "attach" ? "primary" : source.mode;
  const start = source.mode === "attach" ? (attached ? splitServerPath(file.value).directory : defaults.value.data) : defaults.value.backup;
  picker.value = { field, mode, initialDirectory: location.directory || start, initialName: location.name || undefined };
}

function restorePickerFocus() {
  pickerTrigger?.focus();
}

function choosePath(path: string) {
  const field = picker.value?.field;
  if (field === undefined) return;
  picker.value = undefined;
  if (typeof field === "number") {
    rebuildLog.value = false;
    attachFiles.value = attachFiles.value.map((entry) => (entry.id === field ? { ...entry, path } : entry));
    attachError.value = "";
  } else if (typeof field === "object") {
    setRestoreFilePath(field.logicalName, path);
  } else if (field === "standbyFile") {
    standbyFile.value = path;
  } else if (field === "tailLog") {
    tailLogPath.value = path;
  } else if (field === "backupDisk") {
    if (isDiskBackupPath(path)) addBackupDevice({ kind: "disk", path });
    else error.value = t("sqlServerMaintenance.invalidDiskBackupPath");
  } else if (field !== "main") {
    restoreOverrides.value = { ...restoreOverrides.value, [field === "dataDirectory" ? "data" : "log"]: path };
  } else {
    selectedFile.value = path;
    if (source.mode === "restore") void inspectBackup(path);
    else void inspectAttach(path);
  }
}

async function probeFile(path: string) {
  try {
    return readServerFileStatus(await queryMetadata(restoreFileExistsSql(path)));
  } catch {
    return "unknown" as const;
  }
}

async function probePath(path: string) {
  const status = await probeFile(path);
  return status === "file" || status === "directory" ? "occupied" : status === "missing" ? "free" : "unknown";
}

function isLocalPhysicalPath(path: string) {
  return isServerPath(path) && !/^[\\/]{2}/.test(path);
}

function attachCandidates(primaryPath: string, { originalPath, kind }: AttachFile) {
  const name = splitServerPath(originalPath).name;
  const defaultFolder = kind === "log" ? defaults.value.log : defaults.value.data;
  const sibling = joinServerPath(splitServerPath(primaryPath).directory, name);
  // Do not open network paths merely because they are recorded in a detached MDF.
  const candidates = [sibling, isLocalPhysicalPath(originalPath) ? originalPath : "", isLocalPhysicalPath(defaultFolder) ? joinServerPath(defaultFolder, name) : ""];
  const seen = new Set(["", comparableRestorePath(primaryPath)]);
  return candidates.filter((path) => {
    const key = comparableRestorePath(path);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function inspectAttach(path: string) {
  const revision = ++attachRevision;
  attachFiles.value = [];
  rebuildLog.value = false;
  attachError.value = "";
  error.value = "";
  database.value = "";
  checkingAttach.value = true;
  try {
    const files = readPrimaryFiles(await queryMetadata(inspectPrimaryFileSql(path, 3)));
    if (disposed || revision !== attachRevision) return;
    if (!files) throw new Error(t("sqlServerMaintenance.attachMetadataUnavailable"));
    const resolved = await Promise.all(
      files.map(async (file) => {
        if (file.kind === "primary") return { ...file, path };
        for (const candidate of attachCandidates(path, file)) {
          if (disposed || revision !== attachRevision) break;
          if ((await probeFile(candidate)) === "file") return { ...file, path: candidate };
        }
        return { ...file, path: "" };
      }),
    );
    if (disposed || revision !== attachRevision) return;
    let name: string | undefined;
    try {
      name = readPrimaryDatabaseName(await queryMetadata(inspectPrimaryFileSql(path, 2)));
    } catch {
      // The file list is authoritative; the name can still be inferred from the selected file.
    }
    if (disposed || revision !== attachRevision) return;
    const used = new Set<string>();
    attachFiles.value = resolved.map((row) => {
      const key = comparableRestorePath(row.path);
      if (!key || used.has(key)) return { ...row, path: "" };
      used.add(key);
      return row;
    });
    database.value = (name || splitServerPath(path).name.replace(/\.mdf$/i, "")).slice(0, 128);
  } catch (cause) {
    if (!disposed && revision === attachRevision) attachError.value = describeError(cause);
  } finally {
    if (revision === attachRevision) checkingAttach.value = false;
  }
}

async function inspectBackupDisks(devices: readonly BackupDevice[], destructive: boolean) {
  return Promise.all(
    devices
      .filter(({ kind }) => kind === "disk")
      .map(async (device) => {
        const state = await probeFile(device.path);
        let mediaId: BackupMediaIdentity | undefined;
        if (state === "file" && destructive) {
          try {
            mediaId = readBackupMediaId(await queryMetadata(backupContentsSql([device], true)));
          } catch {
            // FORMAT must never overwrite a file that cannot be identified as SQL Server backup media.
          }
        }
        return { state, mediaId };
      }),
  );
}

watch(
  [backupDevices, backupDestructive],
  async ([devices, destructive], _previous, onCleanup) => {
    if (source.mode !== "backup") return;
    diskTargets.value = undefined;
    confirmed.value = false;
    if (!devices.length || devices[0]?.kind !== "disk" || !writable.value) return;
    let stale = false;
    onCleanup(() => (stale = true));
    const targets = await inspectBackupDisks(devices, destructive);
    if (!stale) diskTargets.value = targets;
  },
  { flush: "sync" },
);

async function inspectBackup(path: string) {
  const revision = ++headerRevision;
  backupSets.value = [];
  checkedPositions.value = [];
  database.value = "";
  replace.value = false;
  restoreOverrides.value = {};
  headerError.value = "";
  error.value = "";
  inspecting.value = true;
  try {
    const result = await queryMetadata(restoreHeaderSql(path));
    if (disposed || revision !== headerRevision) return;
    const sets = readRestoreHeader(result);
    if (!sets) {
      headerError.value = t("sqlServerMaintenance.headerUnavailable");
      return;
    }
    backupSets.value = sets;
    const latest = sets.filter(({ type }) => type === 1).pop();
    if (latest) {
      checkedPositions.value = [latest.position];
      database.value = latest.database;
    }
  } catch (cause) {
    if (!disposed && revision === headerRevision) headerError.value = `${t("sqlServerMaintenance.headerUnavailable")}\n${describeError(cause)}`;
  } finally {
    if (revision === headerRevision) inspecting.value = false;
  }
}

async function lookupRestoreTarget(target: string) {
  const result = readRestoreTarget(await queryMetadata(restoreTargetSql(target)));
  if (!result) throw new Error(t("sqlServerMaintenance.targetCheckFailed"));
  return result.database;
}

type RestoreTarget = Awaited<ReturnType<typeof lookupRestoreTarget>>;
type RestoreFile = Awaited<ReturnType<typeof lookupRestoreFiles>>[number];

function canBackUpTail(target: RestoreTarget | undefined) {
  return !!(target && target.id > 4 && target.logBackupSupported && (target.online || target.offline) && !target.inStandby);
}

watch([database, inspecting], async (_value, _previous, onCleanup) => {
  if (source.mode !== "restore") return;
  replace.value = false;
  restoreTarget.value = undefined;
  targetError.value = "";
  backupTail.value = false;
  tailLogPath.value = "";
  tailNoRecovery.value = true;
  if (!validTarget.value || inspecting.value || !writable.value) return;
  let stale = false;
  onCleanup(() => (stale = true));
  try {
    const target = await lookupRestoreTarget(database.value.trim());
    if (!stale) restoreTarget.value = target;
  } catch (cause) {
    if (!stale) targetError.value = describeError(cause);
  }
});

watch(recovery, (state) => {
  if (state !== "RECOVERY") {
    keepReplication.value = false;
    restrictedUser.value = false;
  }
  if (state === "STANDBY" && !standbyFile.value && validTarget.value) {
    const folder = defaults.value.backup || splitServerPath(file.value).directory;
    if (folder) standbyFile.value = joinServerPath(folder, defaultBackupFileName(database.value.trim()).replace(/\.bak$/, ".tuf"));
  }
});

watch(backupTail, (enabled) => {
  if (enabled && !tailLogPath.value) {
    const folder = defaults.value.backup || splitServerPath(file.value).directory;
    if (folder) tailLogPath.value = joinServerPath(folder, defaultBackupFileName(database.value.trim(), new Date(), "log"));
  }
});

async function lookupRestoreFiles(path: string, position: number) {
  const files = readRestoreFiles(await queryMetadata(restoreFileListSql(path, position)));
  if (!files) throw new Error(t("sqlServerMaintenance.replaceVerification"));
  return files;
}

watch([file, restoreBasePosition], async ([path, position], _previous, onCleanup) => {
  if (source.mode !== "restore") return;
  restoreFiles.value = [];
  restoreFilesError.value = "";
  restoreFileOverrides.value = new Map();
  if (position === undefined || !path || !writable.value) return;
  let stale = false;
  onCleanup(() => (stale = true));
  try {
    const files = await lookupRestoreFiles(path, position);
    if (!stale) restoreFiles.value = files;
  } catch (cause) {
    if (!stale) restoreFilesError.value = describeError(cause);
  }
});

function serverPathInput(event: Event) {
  const input = event.target as HTMLInputElement;
  return (input.value = input.value.trim());
}

function setRestoreFilePath(logicalName: string, path?: string) {
  const overrides = new Map(restoreFileOverrides.value);
  if (path === undefined) overrides.delete(logicalName);
  else overrides.set(logicalName, path);
  restoreFileOverrides.value = overrides;
}

function restoreFilePath(file: RestoreFile) {
  const override = restoreFileOverrides.value.get(file.logicalName) ?? restoreDestinations.value.get(file.logicalName);
  if (override !== undefined) return override;
  if (!relocateAll.value) return file.physicalName;
  const folder = restoreLocations.value[file.type === "L" ? "log" : "data"];
  return folder ? joinServerPath(folder, splitServerPath(file.physicalName).name) : "";
}

async function planRestoreLocations(path: string, target: string, files: RestoreFile[], database: RestoreTarget, { folders, overrides }: typeof restorePaths.value) {
  const catalog = readRestoreFileOwners(await queryMetadata(restoreFileOwnersSql));
  if (!catalog || (database && !catalog.databases.has(database.id))) throw new Error(t("sqlServerMaintenance.replaceVerification"));
  const { owners, canViewAll } = catalog;
  const unsafePath = (path: string) => new Error(t("sqlServerMaintenance.replaceUnsafePath", { path }));
  const used = new Set([comparableRestorePath(path)]);
  async function available(path: string) {
    if (!isRestoreFilePath(path)) throw unsafePath(path);
    const registered = owners.get(comparableRestorePath(path));
    if (registered && (!database || registered.size !== 1 || !registered.has(database.id))) return false;
    if (!registered && !canViewAll && database) throw new Error(t("sqlServerMaintenance.replaceVerification"));
    const state = await probePath(path);
    if (state === "unknown") throw unsafePath(path);
    // An offline database's catalog path alone cannot establish ownership of the file on disk.
    return state === "free" || !!(registered && (database?.online || database?.restoring));
  }
  const destinations = new Map<string, string>();
  for (const file of files) {
    const fixed = overrides.get(file.logicalName) ?? (folders ? undefined : file.physicalName);
    if (fixed === undefined) continue;
    if (!overrides.has(file.logicalName) && !isLocalPhysicalPath(fixed)) throw new Error(t("sqlServerMaintenance.confirmOriginalNetworkPath", { path: fixed }));
    const key = comparableRestorePath(fixed);
    // Reserve explicit destinations before disambiguating any auto-generated names.
    if (used.has(key) || !(await available(fixed))) throw unsafePath(fixed);
    used.add(key);
    destinations.set(file.logicalName, fixed);
  }
  if (folders) {
    const remaining = files.filter(({ logicalName }) => !destinations.has(logicalName));
    if (remaining.some(({ type }) => !isServerPath(type === "L" ? folders.log : folders.data))) throw new Error(t("sqlServerMaintenance.directoriesUnavailable"));
    for (const { logicalName, physicalName } of await planRestoreMoves(target, remaining, folders, available, used)) destinations.set(logicalName, physicalName);
  }
  return { destinations, used, owners: catalog.owners };
}

async function verifyNewRestoreFile(path: string) {
  if (!isRestoreFilePath(path) || (await probeFile(path)) !== "missing") throw new Error(t("sqlServerMaintenance.newRestoreFileRequired", { path }));
}

async function prepareRestore(path: string, inputName: string, sets: RestoreBackupSet[], paths: typeof restorePaths.value, options: typeof restoreOptions.value) {
  if (!isRestoreChainCompatible(sets)) throw new Error(t("sqlServerMaintenance.incompatibleRestoreChain"));
  const database = await lookupRestoreTarget(inputName);
  if (database && !options.replace) throw new Error(t("sqlServerMaintenance.targetExists", { database: database.name }));
  if (!database && options.replace) throw new Error(t("sqlServerMaintenance.replaceMissing"));
  if (database?.id === 1) throw new Error(t("sqlServerMaintenance.replaceMaster"));
  if (options.tailLog && !canBackUpTail(database)) throw new Error(t("sqlServerMaintenance.tailLogUnavailable"));
  const target = database?.name ?? inputName;
  const files = await lookupRestoreFiles(path, sets[0]!.position);
  // No later restore may introduce a file which would bypass the approved MOVE destinations.
  for (const { position } of sets.slice(1)) {
    const next = await lookupRestoreFiles(path, position);
    if (next.length !== files.length || next.some(({ logicalName, type, id }) => !files.some((file) => file.logicalName === logicalName && file.type === type && file.id === id))) throw new Error(t("sqlServerMaintenance.changedRestoreFiles"));
  }
  const { destinations, used, owners } = await planRestoreLocations(path, target, files, database, paths);
  const moves = files.map(({ logicalName }) => ({ logicalName, physicalName: destinations.get(logicalName)! }));
  const standby = options.recovery.recovery === "STANDBY" ? options.recovery.standbyFile : undefined;
  for (const extra of [options.tailLog?.path, standby]) {
    if (extra === undefined) continue;
    const key = comparableRestorePath(extra);
    if (used.has(key) || owners.has(key)) throw new Error(t("sqlServerMaintenance.newRestoreFileRequired", { path: extra }));
    await verifyNewRestoreFile(extra);
    used.add(key);
  }

  const restrictConnections = !!(database?.online && options.closeConnections);
  const before = restrictConnections ? [alterRestoreAccessSql(target, "SINGLE_USER")] : [];
  const tailIndex = before.length;
  if (options.tailLog) before.push(backupTailLogSql(target, options.tailLog.path, options.tailLog.leaveRestoring, !!database?.offline));
  const restore = restoreSequenceSql(target, path, sets, moves, options.replace, options.recovery);
  const lastRestoreIndex = before.length + restore.length - 1;
  const priorAccess = restrictConnections && database?.access !== "SINGLE_USER" ? database?.access : undefined;
  const after = priorAccess && options.recovery.recovery !== "NORECOVERY" && !options.recovery.restrictedUser ? [alterRestoreAccessSql(target, priorAccess)] : [];
  const newFiles = new Map<number, string>();
  if (options.tailLog) newFiles.set(tailIndex, options.tailLog.path);
  if (standby) newFiles.set(lastRestoreIndex, standby);
  return {
    database,
    target,
    destinations,
    statements: [...before, ...restore, ...after],
    firstRestoreIndex: before.length,
    lastRestoreIndex,
    tailRestoringIndex: options.tailLog?.leaveRestoring ? tailIndex : undefined,
    newFiles,
    backupPath: path,
    prompts: options.prompt ? sets : undefined,
    finalize: !options.prompt && restore.length > 1 && options.recovery.recovery === "RECOVERY" ? finalizeRestoreSql(target, { ...options.recovery, restrictedUser: options.recovery.restrictedUser || priorAccess === "RESTRICTED_USER" }) : undefined,
    cleanup: database && priorAccess ? recoverRestoreAccessSql(target, database.id, priorAccess) : undefined,
  };
}

async function verifyRestoreHeader(path: string, initial: RestoreBackupSet[]) {
  let current: ReturnType<typeof readRestoreHeader>;
  try {
    current = readRestoreHeader(await queryMetadata(restoreHeaderSql(path)));
  } catch (cause) {
    throw new Error(`${t("sqlServerMaintenance.replaceBackupChanged")}\n${describeError(cause)}`);
  }
  const selected = current?.filter(({ position }) => initial.some((set) => set.position === position));
  if (!selected || selected.length !== initial.length || selected.some(({ type, database, identity }, index) => !identity || type !== initial[index]!.type || database !== initial[index]!.database || identity !== initial[index]!.identity) || !isRestoreChainCompatible(selected)) {
    throw new Error(t("sqlServerMaintenance.replaceBackupChanged"));
  }
}

watch(restorePage, (page) => {
  if (page === "files") viewedRestoreFiles.value = true;
});

watch([viewedRestoreFiles, file, database, restoreFiles, restoreTarget, restorePaths], async (_values, _previous, onCleanup) => {
  restoreDestinations.value = new Map();
  previewError.value = "";
  previewPending.value = false;
  if (source.mode !== "restore" || !viewedRestoreFiles.value || restoreTarget.value === undefined || !restoreFiles.value.length) return;
  let stale = false;
  onCleanup(() => (stale = true));
  previewPending.value = true;
  try {
    const plan = await planRestoreLocations(file.value, restoreTarget.value?.name ?? database.value.trim(), restoreFiles.value, restoreTarget.value, restorePaths.value);
    if (!stale) restoreDestinations.value = plan.destinations;
  } catch (cause) {
    if (!stale) previewError.value = describeError(cause);
  } finally {
    if (!stale) previewPending.value = false;
  }
});

async function verifyAttachPaths(primaryPath: string, paths: AttachRow[], rebuilding: boolean) {
  for (const row of paths) {
    if (!row.path && rebuilding && row.kind === "log") {
      for (const [index, path] of attachCandidates(primaryPath, row).entries()) {
        const state = await probeFile(path);
        if (state === "file" || (index === 0 && state !== "missing")) throw new Error(t("sqlServerMaintenance.attachPathChanged", { path }));
      }
    } else {
      const state = await probeFile(row.path);
      if (state !== "file" && !(row.kind === "data" && state === "directory")) throw new Error(t("sqlServerMaintenance.attachPathChanged", { path: row.path }));
    }
  }
}

async function start() {
  if (!canStart.value || !connection.value) return;
  const config = connection.value;
  const target = source.mode === "backup" ? database.value : database.value.trim();
  const path = file.value;
  const sets = selection.value;
  const paths = restorePaths.value;
  const options = restoreOptions.value;
  const attached = attachFiles.value;
  const rebuilding = rebuildLog.value;
  const approvedDisks = diskTargets.value;
  const settings = backupOptions.value;
  const verify = source.mode === "backup" && backupVerify.value;
  const selectedDatabase = backupDatabase.value;
  preparing.value = true;
  error.value = "";
  try {
    await store.ensureConnected(source.connectionId);
    if (disposed || !writable.value) return;
    const plan = source.mode === "restore" ? await prepareRestore(path, target, sets, paths, options) : undefined;
    if (disposed || !writable.value) return;
    if (plan && viewedRestoreFiles.value && [...plan.destinations].some(([file, destination]) => restoreDestinations.value.get(file) !== destination)) {
      restoreDestinations.value = plan.destinations;
      restorePage.value = "files";
      throw new Error(t("sqlServerMaintenance.restoreDestinationsChanged"));
    }
    const statements = plan?.statements ?? [
      source.mode === "backup"
        ? buildBackupSql(target, settings, verify, approvedDisks)
        : attachDatabaseSql(
            target,
            attached.flatMap(({ path }) => (path ? [path] : [])),
            rebuilding,
          ),
    ];
    await executeWithProductionContextGuard({
      connection: config,
      scope: "connection",
      source: title.value,
      reviewText: [...statements, plan?.finalize, plan?.cleanup].filter(Boolean).join("\n"),
      execute: async () => {
        if (disposed || !writable.value) return;
        if (plan) {
          const current = await prepareRestore(path, target, sets, paths, options);
          if (current.database?.id !== plan.database?.id || current.statements.join("\n") !== statements.join("\n") || current.cleanup !== plan.cleanup) throw new Error(t("sqlServerMaintenance.replaceVerification"));
          if (disposed || !writable.value) return;
          await verifyRestoreHeader(path, sets);
          if (disposed || !writable.value) return;
          if (current.database && options.closeConnections) {
            await api.closeDatabaseConnection(source.connectionId, current.database.name);
            if (disposed || !writable.value) return;
            await verifyRestoreHeader(path, sets);
          }
        } else if (source.mode === "backup") {
          if (connection.value !== config || buildBackupSql(database.value, backupOptions.value, backupVerify.value, diskTargets.value) !== statements[0]) throw new Error(t("sqlServerMaintenance.backupSourceChanged"));
          if (settings.tail) {
            const current = readBackupDatabases(await queryMetadata(backupDatabasesSql)).find(({ name }) => name === target);
            if (!current || current.id !== selectedDatabase?.id || current.model !== selectedDatabase?.model) {
              backupTailConfirmed.value = false;
              throw new Error(t("sqlServerMaintenance.backupSourceChanged"));
            }
          }
          if (settings.devices[0]?.kind === "disk") {
            const current = await inspectBackupDisks(settings.devices, settings.media !== "append");
            if (
              current.some(({ state, mediaId }, index) => {
                const approved = approvedDisks?.[index];
                return state !== approved?.state || mediaId?.setId !== approved?.mediaId?.setId || mediaId?.familyId !== approved?.mediaId?.familyId;
              })
            ) {
              diskTargets.value = current;
              confirmed.value = false;
              throw new Error(t("sqlServerMaintenance.backupPathChanged"));
            }
          }
        } else if (source.mode === "attach") {
          await verifyAttachPaths(path, attached, rebuilding);
        }
        if (!disposed && writable.value && (source.mode !== "backup" || connection.value === config)) await run(statements, plan, source.mode === "backup" && (verify || (settings.devices[0]?.kind === "disk" && settings.media !== "append")));
      },
    });
  } catch (cause) {
    if (!disposed) error.value = describeError(cause);
  } finally {
    preparing.value = false;
  }
}

async function closeRunSession(clientSessionId: string): Promise<boolean> {
  try {
    return await api.closeClientConnectionSession(source.connectionId, "master", clientSessionId);
  } catch (cause) {
    if (!disposed) error.value = [error.value, describeError(cause)].filter(Boolean).join("\n");
    return false;
  }
}

async function run(statements: string[], restore?: Awaited<ReturnType<typeof prepareRestore>>, simple = false) {
  status.value = "running";
  stoppedRestoreMessage.value = "";
  const clientSessionId = `sqlserver-maintenance:${uuid()}`;
  const job: NonNullable<typeof activeRun> = { clientSessionId };
  const runConnection = connection.value;
  let pausedTargetId: number | undefined;
  activeRun = job;
  const startedAt = Date.now();
  elapsed.value = 0;
  const timer = setInterval(() => (elapsed.value = Math.floor((Date.now() - startedAt) / 1000)), 1000);
  const stopped = restore
    ? undefined
    : new Promise<false>((resolve) => {
        stopWaiting = () => resolve(false);
      });
  async function execute(sql: string) {
    const executionId = uuid();
    const transport = api.executeQuery(source.connectionId, "master", sql, undefined, executionId, { timeoutSecs: 0, clientSessionId, ...(simple ? { executionMode: "simple" as const } : {}) });
    job.current = { executionId, transport };
    const finished = transport.then((result) => {
      if (result.execution_error || result.error) throw new Error(result.error ? formatError(result.error) : t("sqlServerMaintenance.executionFailed"));
      return true as const;
    });
    return stopped ? Promise.race([finished, stopped]) : finished;
  }
  let lastCompleted = -1;
  let accessChangeStarted = false;
  let failure: { cause: unknown } | undefined;
  try {
    try {
      for (const [index, sql] of statements.entries()) {
        if (disposed || job.stop) break;
        const upcoming = restore && index > restore.firstRestoreIndex ? restore.prompts?.[index - restore.firstRestoreIndex] : undefined;
        if (upcoming && restore?.prompts) {
          if (pausedTargetId === undefined) {
            const current = await lookupRestoreTarget(restore.target);
            if (!current?.restoring || (restore.database && current.id !== restore.database.id)) throw new Error(t("sqlServerMaintenance.restoreTargetChanged"));
            pausedTargetId = current.id;
          }
          if (disposed || job.stop) break;
          await new Promise<void>((resolve) => {
            resumeRestore = resolve;
            nextRestoreSet.value = upcoming;
            void nextTick(() => (continueButton.value?.$el as HTMLButtonElement | undefined)?.focus());
          });
          resumeRestore = undefined;
          nextRestoreSet.value = undefined;
          if (disposed || job.stop) break;
          if (!writable.value || connection.value !== runConnection) throw new Error(t("sqlServerMaintenance.restoreTargetChanged"));
          await verifyRestoreHeader(restore.backupPath, restore.prompts);
          const current = await lookupRestoreTarget(restore.target);
          const catalog = readRestoreFileOwners(await queryMetadata(restoreFileOwnersSql));
          if (
            !current?.restoring ||
            current.id !== pausedTargetId ||
            [...restore.destinations.values()].some((path) => {
              const owners = catalog?.owners.get(comparableRestorePath(path));
              return owners?.size !== 1 || !owners.has(current.id);
            })
          )
            throw new Error(t("sqlServerMaintenance.restoreTargetChanged"));
        }
        const newFile = restore?.newFiles.get(index);
        if (newFile) await verifyNewRestoreFile(newFile);
        if (disposed || job.stop) break;
        if (restore?.cleanup && index === 0) accessChangeStarted = true;
        if (!(await execute(sql))) return;
        lastCompleted = index;
      }
    } catch (cause) {
      failure = { cause };
    }
    if (job.stop === "close") return;
    if (failure || job.stop || disposed) {
      let restoreMessage = "";
      const errors = failure ? [describeError(failure.cause)] : [];
      let cleanupFailed = false;
      if (restore) {
        recovering.value = true;
        const partial = lastCompleted >= restore.firstRestoreIndex && lastCompleted < restore.lastRestoreIndex;
        const tailOnly = restore.tailRestoringIndex !== undefined && lastCompleted === restore.tailRestoringIndex;
        if (partial && restore.finalize && !job.stop && !disposed) {
          try {
            await execute(restore.finalize);
            restoreMessage = t("sqlServerMaintenance.restorePartiallyRecovered");
          } catch (cause) {
            cleanupFailed = true;
            errors.push(describeError(cause));
          }
        } else if (partial || tailOnly) {
          restoreMessage = t("sqlServerMaintenance.restoreLeftRestoring");
        } else if (job.stop && !failure) {
          restoreMessage = t(lastCompleted >= restore.lastRestoreIndex ? "sqlServerMaintenance.restoreCompletedBeforeStop" : "sqlServerMaintenance.restoreStoppedBeforeApply");
        }
        if (restore.cleanup && accessChangeStarted && lastCompleted < statements.length - 1 && writable.value && connection.value === runConnection && !(partial && restore.prompts)) {
          try {
            await execute(restore.cleanup);
          } catch (cause) {
            cleanupFailed = true;
            errors.push(describeError(cause));
          }
        }
        if (cleanupFailed || !restoreMessage) errors.push(t("sqlServerMaintenance.restoreStateWarning"));
      }
      if (disposed) return;
      if (job.stop) {
        stoppedRestoreMessage.value = restoreMessage;
        error.value = [error.value, ...errors].filter(Boolean).join("\n");
        return;
      }
      const backupError = source.mode === "backup" ? errors[0] : undefined;
      if (backupError?.includes(backupVerificationErrorMarker)) {
        status.value = "backupVerifyFailed";
        error.value = backupError.slice(backupError.indexOf(backupVerificationErrorMarker) + backupVerificationErrorMarker.length).trim();
        return;
      }
      status.value = "configure";
      confirmed.value = false;
      if (source.mode === "backup") {
        backupTailConfirmed.value = false;
        if (backupError?.includes(backupDestinationChangedMarker)) {
          diskTargets.value = await inspectBackupDisks(backupDevices.value, backupDestructive.value);
          throw new Error(t("sqlServerMaintenance.backupPathChanged"));
        }
        if (usesTailLog.value) throw new Error([backupError, t("sqlServerMaintenance.backupTailState", { database: database.value })].filter(Boolean).join("\n"));
      }
      if (restore) throw new Error([restoreMessage, ...errors].filter(Boolean).join("\n"));
      throw failure?.cause;
    }
    status.value = "done";
    if (source.mode !== "backup") {
      try {
        await store.loadDatabases(source.connectionId, { force: true });
      } catch (cause) {
        if (!disposed) error.value = `${t("sqlServerMaintenance.refreshFailed")}\n${describeError(cause)}`;
      }
    }
  } finally {
    clearInterval(timer);
    stopWaiting = undefined;
    activeRun = undefined;
    if (job.stop !== "close") await closeRunSession(clientSessionId);
    if (job.stop && job.stop !== "close") {
      if (!disposed) status.value = "stopped";
      cancelling.value = false;
    }
    resumeRestore = undefined;
    nextRestoreSet.value = undefined;
    recovering.value = false;
  }
}

async function cancel() {
  const job = activeRun;
  const current = job?.current;
  if (!job || !current || job.stop || recovering.value) return;
  cancelling.value = true;
  if (source.mode === "restore") {
    // Local cancellation can resolve before SQL Server finishes the statement.
    job.stop = "afterStep";
    resumeRestore?.();
    return;
  }
  job.stop = "close";
  try {
    await api.cancelQuery(current.executionId);
  } catch (cause) {
    if (!disposed) error.value = describeError(cause);
  }
  try {
    if (!(await closeRunSession(job.clientSessionId))) {
      // The request may still be opening its dedicated session; retry cleanup after it settles.
      const closeAfterDispatch = () => closeRunSession(job.clientSessionId);
      void current.transport.then(closeAfterDispatch, closeAfterDispatch);
    }
  } finally {
    status.value = "stopped";
    stopWaiting?.();
    cancelling.value = false;
  }
}

function close() {
  if (!busy.value && !cancelling.value) emit("close");
}

onMounted(() => {
  if (writable.value)
    loadDefaults = initializeFolders().then(() => {
      void loadBackupMetadata();
    });
});
onBeforeUnmount(() => {
  disposed = true;
  resumeRestore?.();
  stopWaiting?.();
});
</script>

<template>
  <Dialog
    :open="true"
    @update:open="
      (value) => {
        if (!value) close();
      }
    "
  >
    <DialogScrollContent :show-close-button="!busy" class="flex max-h-[calc(var(--dbx-viewport-height)-4rem)] min-h-0 flex-col gap-3 overflow-hidden sm:max-w-[820px]">
      <DialogHeader class="shrink-0 pr-8">
        <DialogTitle class="flex items-center gap-2 text-base"
          ><DatabaseBackup class="h-4 w-4 shrink-0" />{{ title }}<span v-if="source.mode === 'backup'" class="truncate font-normal text-muted-foreground">— {{ database }}</span></DialogTitle
        >
      </DialogHeader>
      <div class="min-h-0 flex-1 space-y-3 overflow-y-auto py-1 text-sm">
        <p v-if="source.mode === 'backup'" class="break-all border-b pb-2 text-xs text-muted-foreground">{{ connection?.name }}</p>
        <p v-else class="break-all border-b pb-2 font-medium">{{ connection?.name }}</p>
        <p v-if="!writable" class="text-xs text-destructive" role="alert">{{ t("sqlServerMaintenance.readonly") }}</p>
        <template v-if="status === 'configure'">
          <p v-if="source.mode !== 'backup'" class="text-xs text-muted-foreground">{{ t("sqlServerMaintenance.pathHint") }}</p>
          <template v-if="source.mode === 'attach'">
            <div class="space-y-1">
              <Label :for="`${id}-selected-path`">{{ t("sqlServerMaintenance.dataFile") }}</Label>
              <div class="flex items-center gap-2">
                <Input :id="`${id}-selected-path`" :model-value="file" :placeholder="t('sqlServerMaintenance.notSelected')" readonly class="font-mono" />
                <Button variant="outline" size="sm" :disabled="busy || !writable" @click="openPicker('main', $event)">{{ t("sqlServerMaintenance.browse") }}</Button>
              </div>
            </div>
            <div class="space-y-1">
              <Label :for="`${id}-database`">{{ t("sqlServerMaintenance.targetDatabase") }}</Label>
              <Input :id="`${id}-database`" v-model="database" maxlength="128" :disabled="busy || checkingAttach" />
            </div>
            <section class="space-y-1.5">
              <p class="font-medium">{{ t("sqlServerMaintenance.relatedFiles") }}</p>
              <p v-if="checkingAttach" class="text-xs text-muted-foreground" role="status">{{ t("sqlServerMaintenance.inspectingAttach") }}</p>
              <p v-if="attachError" class="whitespace-pre-wrap break-words text-xs text-destructive" role="alert">{{ attachError }}</p>
              <div class="min-h-24 max-h-52 overflow-auto rounded-md border" tabindex="0" role="region" :aria-label="t('sqlServerMaintenance.relatedFiles')">
                <table class="w-full text-left text-xs">
                  <thead class="sticky top-0 bg-muted text-muted-foreground">
                    <tr>
                      <th v-for="column in ['originalPath', 'fileType', 'currentPath']" :key="column" scope="col" class="whitespace-nowrap px-2 py-1.5 font-medium">{{ t(`sqlServerMaintenance.${column}`) }}</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr v-for="row in attachFiles" :key="row.id" class="border-t align-top">
                      <td class="break-all px-2 py-1.5 font-mono">{{ row.originalPath }}</td>
                      <td class="whitespace-nowrap px-2 py-1.5">{{ t(`sqlServerMaintenance.${row.kind === "primary" ? "attachPrimary" : row.kind === "data" ? "attachData" : "attachLog"}`) }}</td>
                      <td class="min-w-36 px-2 py-1.5">
                        <p v-if="row.path" class="break-all font-mono" data-slot="attach-path">{{ row.path }}</p>
                        <p v-else class="text-destructive">{{ t(row.kind === "log" && rebuildLog ? "sqlServerMaintenance.willRebuild" : "sqlServerMaintenance.fileMissing") }}</p>
                        <Button v-if="row.kind !== 'primary'" variant="ghost" size="sm" class="h-6 px-1" :aria-label="t('sqlServerMaintenance.relocateFile', { file: splitServerPath(row.originalPath).name })" :disabled="busy || !writable" @click="openPicker(row.id, $event)">{{
                          t("sqlServerMaintenance.relocate")
                        }}</Button>
                      </td>
                    </tr>
                    <tr v-if="!attachFiles.length && !checkingAttach && !attachError">
                      <td colspan="3" class="px-2 py-3 text-muted-foreground">{{ t("sqlServerMaintenance.noAttachFiles") }}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </section>
            <label v-if="canRebuildLog" class="flex items-start gap-2 text-xs"> <input v-model="rebuildLog" type="checkbox" class="mt-0.5 size-4 shrink-0 accent-primary" :disabled="busy" />{{ t("sqlServerMaintenance.rebuildLog") }} </label>
          </template>
          <Tabs v-if="source.mode === 'backup'" v-model="backupPage" :orientation="backupWide ? 'vertical' : 'horizontal'" class="flex-col items-start gap-4 sm:flex-row">
            <div class="w-full shrink-0 sm:w-32 sm:border-e sm:pe-3">
              <p class="mb-2 hidden text-xs font-medium text-muted-foreground sm:block">{{ t("sqlServerMaintenance.selectPage") }}</p>
              <TabsList :aria-label="t('sqlServerMaintenance.selectPage')" class="h-auto w-full justify-start sm:flex-col sm:items-stretch">
                <TabsTrigger v-for="page in ['general', 'mediaOptions', 'backupOptions']" :key="page" :value="page" class="px-2 text-xs sm:justify-start sm:text-sm">{{ t(`sqlServerMaintenance.${page}`) }}</TabsTrigger>
              </TabsList>
            </div>
            <TabsContent value="general" class="w-full min-w-0 flex-1 space-y-3">
              <fieldset class="min-w-0 space-y-2 rounded-md border px-3 pb-3" :disabled="busy || !writable">
                <legend class="px-1 font-medium">{{ t("sqlServerMaintenance.backupSourceGroup") }}</legend>
                <div class="grid items-center gap-x-3 gap-y-2 md:grid-cols-[10rem_minmax(0,1fr)]">
                  <Label :for="`${id}-backup-database`">{{ t("sqlServerMaintenance.backupSourceDatabase") }}</Label>
                  <select :id="`${id}-backup-database`" v-model="database" :class="backupSelectClass">
                    <option v-if="!backupDatabase" :value="database">{{ database }}</option>
                    <option v-for="item in backupDatabases" :key="item.id" :value="item.name">{{ item.name }}</option>
                  </select>
                  <Label :for="`${id}-backup-recovery`">{{ t("sqlServerMaintenance.recoveryModel") }}</Label>
                  <Input :id="`${id}-backup-recovery`" :model-value="backupRecoveryModel ? t(`sqlServerMaintenance.${backupRecoveryModel === 'SIMPLE' ? 'modelSimple' : backupRecoveryModel === 'FULL' ? 'modelFull' : 'modelBulkLogged'}`) : '—'" disabled />
                  <Label :for="`${id}-backup-type`">{{ t("sqlServerMaintenance.backupType") }}</Label>
                  <select :id="`${id}-backup-type`" v-model="backupKind" :class="backupSelectClass">
                    <option value="full">{{ t("sqlServerMaintenance.setFull") }}</option>
                    <option value="differential" :disabled="backupMaster">{{ t("sqlServerMaintenance.setDifferential") }}</option>
                    <option value="log" :disabled="!backupLogAllowed">{{ t("sqlServerMaintenance.transactionLog") }}</option>
                  </select>
                  <p v-if="backupRecoveryModel === 'SIMPLE' && !backupMaster" class="text-xs text-muted-foreground md:col-start-2">{{ t("sqlServerMaintenance.logBackupUnavailable") }}</p>
                  <label class="flex items-center gap-2 md:col-start-2"><input :id="`${id}-copy-only`" v-model="copyOnly" type="checkbox" class="size-4 accent-primary" :disabled="backupKind === 'differential' || usesTailLog" />{{ t("sqlServerMaintenance.copyOnly") }}</label>
                </div>
                <fieldset class="space-y-1.5" :disabled="!backupFilesAllowed">
                  <legend class="mb-1 text-xs font-medium text-muted-foreground">{{ t("sqlServerMaintenance.backupComponent") }}</legend>
                  <label class="flex items-center gap-2"><input v-model="backupScope" type="radio" :name="`${id}-scope`" value="database" class="size-4 accent-primary" />{{ t("sqlServerMaintenance.backupSourceDatabase") }}</label>
                  <div class="flex flex-wrap items-center gap-2 sm:flex-nowrap">
                    <label class="flex shrink-0 items-center gap-2"
                      ><input :checked="backupScope === 'files'" type="radio" :name="`${id}-scope`" value="files" class="size-4 accent-primary" @click.prevent="openBackupPopup('files', $event)" />{{ t("sqlServerMaintenance.backupFilesAndGroups") }}</label
                    >
                    <Input :model-value="backupScope === 'files' ? backupFiles.map(({ name }) => name).join(', ') : ''" :aria-label="t('sqlServerMaintenance.backupComponent')" readonly tabindex="-1" />
                    <Button ref="backupFileTrigger" variant="outline" size="sm" :disabled="!backupFilesAllowed || busy || !writable" :aria-label="t('sqlServerMaintenance.selectBackupFiles')" @click="openBackupPopup('files', $event)">…</Button>
                  </div>
                </fieldset>
              </fieldset>
              <fieldset class="min-w-0 space-y-2 rounded-md border px-3 pb-3" :disabled="busy || !writable">
                <legend class="px-1 font-medium">{{ t("sqlServerMaintenance.backupDestinationGroup") }}</legend>
                <div class="grid items-center gap-x-3 gap-y-2 md:grid-cols-[10rem_minmax(0,1fr)]">
                  <Label :for="`${id}-backup-to`">{{ t("sqlServerMaintenance.backupTo") }}</Label>
                  <select :id="`${id}-backup-to`" v-model="backupDeviceType" :class="backupSelectClass">
                    <option value="disk">{{ t("sqlServerMaintenance.backupDisk") }}</option>
                    <option value="tape" :disabled="!tapeChoices.length">{{ t("sqlServerMaintenance.backupTape") }}</option>
                    <option value="url" :disabled="!backupSettings?.url">URL</option>
                  </select>
                </div>
                <div class="grid items-start gap-2 sm:grid-cols-[minmax(0,1fr)_auto]">
                  <select
                    v-if="backupDevices.length"
                    :id="`${id}-backup-devices`"
                    v-model="selectedBackupDevices"
                    multiple
                    size="4"
                    :aria-label="t('sqlServerMaintenance.backupDestinations')"
                    class="min-h-24 w-full rounded-md border border-input bg-background p-1 text-sm focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <option v-for="device in backupDevices" :key="backupDeviceKey(device)" :value="backupDeviceKey(device)" :title="device.path">{{ device.name ? `${device.name} — ${device.path}` : device.path }}</option>
                  </select>
                  <p v-else class="flex min-h-24 items-center justify-center rounded-md border px-3 py-2 text-center text-sm text-muted-foreground">{{ t("sqlServerMaintenance.backupNoDestinations") }}</p>
                  <div class="flex flex-wrap gap-2 sm:flex-col sm:gap-1.5">
                    <Button ref="backupAddTrigger" variant="outline" size="sm" :disabled="backupDevices.length >= 64" @click="backupDeviceType === 'disk' ? openPicker('backupDisk', $event) : openBackupPopup('destination', $event)">{{ t("sqlServerMaintenance.backupAdd") }}</Button>
                    <Button variant="outline" size="sm" :disabled="!selectedBackupDevices.length" @click="removeBackupDevices">{{ t("sqlServerMaintenance.backupRemove") }}</Button>
                    <Button variant="outline" size="sm" :disabled="!highlightedDevice || highlightedDevice.kind === 'url'" @click="openBackupPopup('contents', $event)">{{ t("sqlServerMaintenance.backupContents") }}</Button>
                  </div>
                </div>
                <Button v-if="backupDeviceType === 'disk' && registeredBackupDevices.some(({ kind }) => kind === 'disk')" variant="ghost" size="sm" @click="openBackupPopup('destination', $event)">{{ t("sqlServerMaintenance.backupLogicalDevices") }}</Button>
                <p v-if="backupDeviceType === 'disk'" class="text-xs text-muted-foreground" role="status">{{ t(backupDevices.length && !diskTargets ? "sqlServerMaintenance.checkingBackupPath" : "sqlServerMaintenance.pathHint") }}</p>
              </fieldset>
              <details v-if="backupMetadataErrors.length" class="text-xs text-muted-foreground">
                <summary class="cursor-pointer">{{ t("sqlServerMaintenance.backupMetadataUnavailable") }}</summary>
                <p v-for="message in backupMetadataErrors" :key="message" class="mt-1 whitespace-pre-wrap break-words">{{ message }}</p>
              </details>
            </TabsContent>
            <TabsContent value="mediaOptions" class="w-full min-w-0 flex-1 space-y-3">
              <fieldset class="min-w-0 space-y-2 rounded-md border px-3 pb-3" :disabled="busy || !writable || backupDeviceType === 'url'">
                <legend class="px-1 font-medium">{{ t("sqlServerMaintenance.overwriteMediaGroup") }}</legend>
                <label class="backup-choice"><input v-model="backupNewMedia" type="radio" :name="`${id}-media`" :value="false" />{{ t("sqlServerMaintenance.existingMedia") }}</label>
                <fieldset :disabled="backupNewMedia" class="space-y-1.5 ps-5">
                  <label class="backup-choice"><input v-model="existingMediaMode" type="radio" :name="`${id}-existing-media`" value="append" />{{ t("sqlServerMaintenance.appendMedia") }}</label>
                  <label class="backup-choice"><input v-model="existingMediaMode" type="radio" :name="`${id}-existing-media`" value="overwrite" />{{ t("sqlServerMaintenance.overwriteMedia") }}</label>
                  <label class="backup-choice"><input v-model="checkBackupMedia" type="checkbox" />{{ t("sqlServerMaintenance.checkMedia") }}</label>
                  <div class="grid items-center gap-x-3 gap-y-1 md:grid-cols-[9rem_minmax(0,1fr)]">
                    <Label :for="`${id}-existing-media-name`">{{ t("sqlServerMaintenance.mediaName") }}</Label>
                    <Input :id="`${id}-existing-media-name`" v-model="existingMediaName" maxlength="128" :disabled="!checkBackupMedia" />
                  </div>
                </fieldset>
                <label class="backup-choice"><input v-model="backupNewMedia" type="radio" :name="`${id}-media`" :value="true" />{{ t("sqlServerMaintenance.formatMedia") }}</label>
                <fieldset :disabled="!backupNewMedia" class="grid items-center gap-x-3 gap-y-2 ps-5 md:grid-cols-[9rem_minmax(0,1fr)]">
                  <Label :for="`${id}-new-media-name`">{{ t("sqlServerMaintenance.newMediaName") }}</Label>
                  <Input :id="`${id}-new-media-name`" v-model="newMediaName" maxlength="128" />
                  <Label :for="`${id}-new-media-description`">{{ t("sqlServerMaintenance.newMediaDescription") }}</Label>
                  <Input :id="`${id}-new-media-description`" v-model="newMediaDescription" maxlength="255" />
                </fieldset>
              </fieldset>
              <fieldset class="min-w-0 space-y-1.5 rounded-md border px-3 pb-3" :disabled="busy || !writable">
                <legend class="px-1 font-medium">{{ t("sqlServerMaintenance.reliability") }}</legend>
                <label class="backup-choice"><input :id="`${id}-backup-verify`" v-model="backupVerify" type="checkbox" />{{ t("sqlServerMaintenance.verifyWhenFinished") }}</label>
                <label class="backup-choice"><input :id="`${id}-backup-checksum`" v-model="backupChecksum" type="checkbox" />{{ t("sqlServerMaintenance.backupChecksum") }}</label>
                <label class="backup-choice"><input :id="`${id}-backup-continue`" :checked="usesTailLog || backupContinue" type="checkbox" :disabled="usesTailLog" @change="backupContinue = ($event.target as HTMLInputElement).checked" />{{ t("sqlServerMaintenance.backupContinueOnError") }}</label>
              </fieldset>
              <fieldset class="min-w-0 space-y-1.5 rounded-md border px-3 pb-3" :disabled="busy || !writable || backupKind !== 'log' || !backupRecoveryModel">
                <legend class="px-1 font-medium">{{ t("sqlServerMaintenance.transactionLog") }}</legend>
                <label class="backup-choice"><input v-model="backupLogMode" type="radio" :name="`${id}-log-mode`" value="truncate" :disabled="copyOnly" />{{ t("sqlServerMaintenance.backupTruncateLog") }}</label>
                <label class="backup-choice"><input v-model="backupLogMode" type="radio" :name="`${id}-log-mode`" value="tail" :disabled="copyOnly" />{{ t("sqlServerMaintenance.backupTailAndRestore") }}</label>
                <p v-if="backupKind === 'log' && copyOnly" class="ps-5 text-xs text-muted-foreground">{{ t("sqlServerMaintenance.copyOnlyLogHint") }}</p>
              </fieldset>
              <fieldset class="min-w-0 space-y-1.5 rounded-md border px-3 pb-3" :disabled="busy || !writable || backupDeviceType !== 'tape'">
                <legend class="px-1 font-medium">{{ t("sqlServerMaintenance.backupTapeDrive") }}</legend>
                <label class="backup-choice"><input :id="`${id}-tape-unload`" v-model="backupUnload" type="checkbox" :disabled="backupDeviceType !== 'tape'" />{{ t("sqlServerMaintenance.backupUnloadTape") }}</label>
                <label class="backup-choice ps-5"><input :id="`${id}-tape-rewind`" type="checkbox" :checked="backupDeviceType === 'tape' && backupUnload" disabled />{{ t("sqlServerMaintenance.backupRewindTape") }}</label>
              </fieldset>
            </TabsContent>
            <TabsContent value="backupOptions" class="w-full min-w-0 flex-1 space-y-3">
              <fieldset class="min-w-0 space-y-2 rounded-md border px-3 pb-3" :disabled="busy || !writable">
                <legend class="px-1 font-medium">{{ t("sqlServerMaintenance.backupSetGroup") }}</legend>
                <div class="grid items-center gap-x-3 gap-y-2 md:grid-cols-[10rem_minmax(0,1fr)]">
                  <Label :for="`${id}-set-name`">{{ t("sqlServerMaintenance.setName") }}</Label>
                  <Input :id="`${id}-set-name`" :model-value="customSetName ?? suggestedSetName" maxlength="128" @update:model-value="customSetName = String($event)" />
                  <Label :for="`${id}-set-description`">{{ t("sqlServerMaintenance.setDescription") }}</Label>
                  <Input :id="`${id}-set-description`" v-model="backupDescription" maxlength="255" />
                </div>
                <fieldset class="space-y-1.5" :disabled="backupDeviceType === 'url'">
                  <legend class="mb-1 text-xs font-medium text-muted-foreground">{{ t("sqlServerMaintenance.backupSetExpiration") }}</legend>
                  <div class="grid grid-cols-[minmax(6rem,10rem)_minmax(0,1fr)] items-center gap-x-3 gap-y-2">
                    <label class="backup-choice"><input v-model="backupExpiry" type="radio" :name="`${id}-retention`" value="days" />{{ t("sqlServerMaintenance.backupExpireAfter") }}</label>
                    <div class="flex items-center gap-2">
                      <input :id="`${id}-retention-days`" v-model.number="backupRetainDays" type="number" min="0" max="99999" :class="[backupSelectClass, 'max-w-40']" :aria-label="t('sqlServerMaintenance.backupRetainDays')" :disabled="backupExpiry !== 'days'" @input="backupRetentionEdited = true" />
                      <span>{{ t("sqlServerMaintenance.daysUnit") }}</span>
                    </div>
                    <label class="backup-choice"><input v-model="backupExpiry" type="radio" :name="`${id}-retention`" value="date" />{{ t("sqlServerMaintenance.backupExpireOn") }}</label>
                    <input :id="`${id}-retention-date`" v-model="backupExpiryDate" type="date" min="1753-01-01" max="9999-12-31" :class="[backupSelectClass, 'max-w-40']" :aria-label="t('sqlServerMaintenance.backupExpireOn')" :disabled="backupExpiry !== 'date'" />
                  </div>
                </fieldset>
                <p v-if="backupDeviceType !== 'url' && (backupExpiry === 'days' ? !backupRetainDaysValid : !isBackupExpirationDate(backupExpiryDate))" class="text-xs text-destructive" role="alert">
                  {{ t(backupExpiry === "days" ? "sqlServerMaintenance.invalidRetentionDays" : "sqlServerMaintenance.invalidExpirationDate") }}
                </p>
              </fieldset>
              <fieldset class="min-w-0 rounded-md border px-3 pb-3" :disabled="busy || !writable || !backupSettings?.compression">
                <legend class="px-1 font-medium">{{ t("sqlServerMaintenance.compression") }}</legend>
                <div class="grid items-center gap-x-3 gap-y-2 md:grid-cols-[10rem_minmax(0,1fr)]">
                  <Label :for="`${id}-compression`">{{ t("sqlServerMaintenance.backupSetCompression") }}</Label>
                  <select :id="`${id}-compression`" v-model="backupCompression" :class="backupSelectClass">
                    <option value="default">{{ t("sqlServerMaintenance.compressionDefault") }}</option>
                    <option value="on">{{ t("sqlServerMaintenance.compressionOn") }}</option>
                    <option value="off">{{ t("sqlServerMaintenance.compressionOff") }}</option>
                  </select>
                </div>
              </fieldset>
              <fieldset class="min-w-0 space-y-2 rounded-md border px-3 pb-3" :disabled="busy || !writable">
                <legend class="px-1 font-medium">{{ t("sqlServerMaintenance.encryption") }}</legend>
                <label class="backup-choice"><input :id="`${id}-encrypt-backup`" v-model="backupEncrypt" type="checkbox" :disabled="!encryptionAvailable" />{{ t("sqlServerMaintenance.encryptBackup") }}</label>
                <div class="grid items-center gap-x-3 gap-y-2 md:grid-cols-[10rem_minmax(0,1fr)]">
                  <Label :for="`${id}-backup-algorithm`">{{ t("sqlServerMaintenance.backupAlgorithm") }}</Label>
                  <select :id="`${id}-backup-algorithm`" v-model="backupAlgorithm" :class="backupSelectClass" :disabled="!backupEncrypt || !encryptionAvailable">
                    <option v-for="algorithm in backupEncryptionAlgorithms" :key="algorithm" :value="algorithm">{{ algorithm === "TRIPLE_DES_3KEY" ? "Triple DES" : algorithm.replace("_", " ") }}</option>
                  </select>
                  <Label :for="`${id}-backup-encryptor`">{{ t("sqlServerMaintenance.backupEncryptor") }}</Label>
                  <select :id="`${id}-backup-encryptor`" v-model="backupEncryptor" :class="backupSelectClass" :disabled="!backupEncrypt || !encryptionAvailable || checkingBackupEncryptors">
                    <option value="">{{ t("sqlServerMaintenance.backupSelectEncryptor") }}</option>
                    <option v-for="({ kind, name }, index) in backupEncryptors" :key="`${kind}:${name}`" :value="index">{{ t(`sqlServerMaintenance.${kind}`) }} · {{ name }}</option>
                  </select>
                </div>
                <p v-if="!encryptionAvailable && backupSettings?.encryption" class="text-xs text-muted-foreground">{{ t("sqlServerMaintenance.backupEncryptionNeedsNewMedia") }}</p>
                <p v-else-if="!backupSettings?.encryption" class="text-xs text-muted-foreground">{{ t("sqlServerMaintenance.backupEncryptionUnsupported") }}</p>
                <p v-else-if="backupEncrypt && !backupEncryptors.length" class="whitespace-pre-wrap break-words text-xs text-muted-foreground" role="status">{{ encryptorsError || t(checkingBackupEncryptors ? "sqlServerMaintenance.browsing" : "sqlServerMaintenance.noBackupEncryptors") }}</p>
              </fieldset>
            </TabsContent>
          </Tabs>
          <Tabs v-if="source.mode === 'restore'" v-model="restorePage" orientation="vertical" class="flex-col gap-4 sm:flex-row">
            <TabsList :aria-label="t('sqlServerMaintenance.restore')" class="h-fit shrink-0 justify-start sm:w-28 sm:flex-col sm:items-stretch">
              <TabsTrigger v-for="page in ['general', 'files', 'options']" :key="page" :value="page" class="sm:justify-start">{{ t(`sqlServerMaintenance.${page}`) }}</TabsTrigger>
            </TabsList>
            <TabsContent value="general" class="min-w-0 space-y-3">
              <div class="space-y-1">
                <Label :for="`${id}-restore-source`">{{ t("sqlServerMaintenance.restoreSource") }}</Label>
                <div class="flex items-center gap-2">
                  <Input :id="`${id}-restore-source`" :model-value="file" :placeholder="t('sqlServerMaintenance.notSelected')" readonly class="font-mono" />
                  <Button variant="outline" size="sm" :disabled="busy || !writable" @click="openPicker('main', $event)">{{ t("sqlServerMaintenance.browse") }}</Button>
                </div>
              </div>
              <div class="space-y-1">
                <Label :for="`${id}-database`">{{ t("sqlServerMaintenance.targetDatabase") }}</Label>
                <Input :id="`${id}-database`" v-model="database" maxlength="128" :disabled="busy || inspecting" />
              </div>
              <p class="font-medium">{{ t("sqlServerMaintenance.backupSets") }}</p>
              <p v-if="inspecting" class="text-xs text-muted-foreground" role="status">{{ t("sqlServerMaintenance.inspecting") }}</p>
              <p v-if="headerError || selectionError" class="whitespace-pre-wrap break-words text-xs text-destructive" role="alert">{{ headerError || t(`sqlServerMaintenance.${selectionError}`) }}</p>
              <div class="min-h-28 max-h-48 overflow-auto rounded-md border" tabindex="0" role="region" :aria-label="t('sqlServerMaintenance.backupSets')">
                <table class="w-full text-left text-xs">
                  <thead class="sticky top-0 bg-muted text-muted-foreground">
                    <tr>
                      <th v-for="column in ['selectSet', 'setPosition', 'setType', 'setDatabase', 'setFinish', 'setSize']" :key="column" scope="col" class="whitespace-nowrap px-2 py-1.5 font-medium">{{ t(`sqlServerMaintenance.${column}`) }}</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr v-for="set in backupSets" :key="set.position" class="border-t">
                      <td class="px-2 py-1.5"><input v-model="checkedPositions" :value="set.position" type="checkbox" class="h-4 w-4 accent-primary" :aria-label="t('sqlServerMaintenance.selectPosition', { position: set.position })" :disabled="busy || !!picker" /></td>
                      <td class="px-2 py-1.5 tabular-nums">{{ set.position }}</td>
                      <td class="whitespace-nowrap px-2 py-1.5">{{ t(`sqlServerMaintenance.${set.type === 1 ? "setFull" : set.type === 5 ? "setDifferential" : set.type === 2 ? "setLog" : "setOther"}`) }}</td>
                      <td class="break-all px-2 py-1.5">{{ set.database }}</td>
                      <td class="whitespace-nowrap px-2 py-1.5 tabular-nums">{{ set.finish || "—" }}</td>
                      <td class="whitespace-nowrap px-2 py-1.5 tabular-nums">{{ set.size || "—" }}</td>
                    </tr>
                    <tr v-if="!backupSets.length">
                      <td colspan="6" class="px-2 py-3 text-muted-foreground">{{ t("sqlServerMaintenance.noBackupSets") }}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <p v-if="relocateAll && (restoreLocations.data || restoreLocations.log)" class="break-all text-xs text-muted-foreground">{{ t("sqlServerMaintenance.restoreDirectories", restoreLocations) }}</p>
            </TabsContent>
            <TabsContent value="files" class="min-w-0 space-y-3">
              <label class="flex items-start gap-2"> <input :id="`${id}-relocate-all`" v-model="relocateAll" type="checkbox" class="mt-0.5 size-4 shrink-0 accent-primary" :disabled="busy || !writable" :aria-describedby="`${id}-relocate-hint`" />{{ t("sqlServerMaintenance.relocateAll") }} </label>
              <div v-for="kind in ['data', 'log'] as const" :key="kind" class="space-y-1">
                <Label :for="`${id}-${kind}-directory`">{{ t(kind === "data" ? "sqlServerMaintenance.dataDirectory" : "sqlServerMaintenance.logDirectory") }}</Label>
                <div class="flex items-center gap-2">
                  <Input
                    :id="`${id}-${kind}-directory`"
                    :model-value="restoreLocations[kind]"
                    :disabled="!relocateAll || busy || !writable"
                    class="font-mono"
                    @change="restoreOverrides = { ...restoreOverrides, [kind]: serverPathInput($event) }"
                    @keydown.enter.prevent="($event.target as HTMLInputElement).blur()"
                  />
                  <Button variant="outline" size="sm" :disabled="!relocateAll || busy || !writable" @click="openPicker(kind === 'data' ? 'dataDirectory' : 'logDirectory', $event)">{{ t("sqlServerMaintenance.browse") }}</Button>
                  <Button
                    v-if="restoreOverrides[kind] !== undefined"
                    variant="ghost"
                    size="icon-sm"
                    :title="t('sqlServerMaintenance.resetFolder')"
                    :aria-label="t('sqlServerMaintenance.resetFolder')"
                    :disabled="!relocateAll || busy || !writable"
                    @click="restoreOverrides = { ...restoreOverrides, [kind]: undefined }"
                    ><RotateCcw
                  /></Button>
                </div>
              </div>
              <p :id="`${id}-relocate-hint`" class="text-xs text-muted-foreground">{{ t(relocateAll ? "sqlServerMaintenance.relocateAllHint" : "sqlServerMaintenance.originalRestoreHint") }}</p>
              <div class="min-h-28 max-h-52 overflow-auto rounded-md border" tabindex="0" role="region" :aria-label="t('sqlServerMaintenance.files')" :aria-busy="previewPending">
                <table class="w-full min-w-lg table-fixed text-left text-xs">
                  <colgroup>
                    <col class="w-[16%]" />
                    <col class="w-[10%]" />
                    <col class="w-[33%]" />
                    <col />
                  </colgroup>
                  <thead class="sticky top-0 z-10 bg-muted text-muted-foreground">
                    <tr>
                      <th v-for="column in ['logicalName', 'fileType', 'originalPath', 'restoreAs']" :key="column" scope="col" class="px-2 py-1.5 font-medium">{{ t(`sqlServerMaintenance.${column}`) }}</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr v-for="row in restoreFiles" :key="row.logicalName" class="border-t align-top">
                      <th scope="row" class="break-all px-2 py-2 font-medium">{{ row.logicalName }}</th>
                      <td class="px-2 py-2">{{ t(row.type === "L" ? "sqlServerMaintenance.attachLog" : row.type === "D" ? "sqlServerMaintenance.attachData" : "sqlServerMaintenance.setOther") }}</td>
                      <td class="break-all px-2 py-2 font-mono" :title="row.physicalName">{{ row.physicalName }}</td>
                      <td class="px-2 py-1.5" data-slot="restore-file-path">
                        <div class="flex items-center gap-1">
                          <Input
                            :model-value="restoreFilePath(row)"
                            :title="restoreFilePath(row)"
                            :aria-label="t('sqlServerMaintenance.restoreFilePath', { file: row.logicalName })"
                            :disabled="busy || !writable"
                            class="h-7 font-mono text-xs md:text-xs"
                            @change="setRestoreFilePath(row.logicalName, serverPathInput($event))"
                            @keydown.enter.prevent="($event.target as HTMLInputElement).blur()"
                          />
                          <Button
                            variant="outline"
                            size="icon-sm"
                            :aria-label="t('sqlServerMaintenance.relocateFile', { file: row.logicalName })"
                            :title="t('sqlServerMaintenance.relocateFile', { file: row.logicalName })"
                            :disabled="busy || !writable"
                            @click="openPicker({ logicalName: row.logicalName }, $event)"
                            ><FolderOpen
                          /></Button>
                          <Button
                            v-if="restoreFileOverrides.has(row.logicalName)"
                            variant="ghost"
                            size="icon-sm"
                            :aria-label="t('sqlServerMaintenance.resetRestoreFile', { file: row.logicalName })"
                            :title="t('sqlServerMaintenance.resetRestoreFile', { file: row.logicalName })"
                            :disabled="busy || !writable"
                            @click="setRestoreFilePath(row.logicalName)"
                            ><RotateCcw
                          /></Button>
                        </div>
                      </td>
                    </tr>
                    <tr v-if="!restoreFiles.length && !restoreFilesError">
                      <td colspan="4" class="px-2 py-3 text-muted-foreground">{{ t("sqlServerMaintenance.noRestoreFiles") }}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <p v-if="previewPending" class="text-xs text-muted-foreground" role="status">{{ t("sqlServerMaintenance.checkingRestorePaths") }}</p>
              <p v-else-if="previewError" class="whitespace-pre-wrap break-words text-xs text-destructive" role="alert">{{ previewError }}</p>
            </TabsContent>
            <TabsContent value="options" class="min-w-0 space-y-4">
              <fieldset class="min-w-0 space-y-2 rounded-md border px-3 pb-3">
                <legend class="px-1 font-medium">{{ t("sqlServerMaintenance.restoreOptions") }}</legend>
                <label class="flex items-start gap-2" data-slot="maintenance-confirmation">
                  <input v-model="replace" type="checkbox" class="mt-0.5 size-4 shrink-0 accent-primary" :disabled="busy || !writable || !backupSets.some(({ type }) => type === 1)" />{{ t("sqlServerMaintenance.replace") }}
                </label>
                <label class="flex items-start gap-2"> <input :id="`${id}-keep-replication`" v-model="keepReplication" type="checkbox" class="mt-0.5 size-4 shrink-0 accent-primary" :disabled="busy || !writable || recovery !== 'RECOVERY'" />{{ t("sqlServerMaintenance.keepReplication") }} </label>
                <label class="flex items-start gap-2"> <input :id="`${id}-restricted-user`" v-model="restrictedUser" type="checkbox" class="mt-0.5 size-4 shrink-0 accent-primary" :disabled="busy || !writable || recovery !== 'RECOVERY'" />{{ t("sqlServerMaintenance.restrictedUser") }} </label>
                <div class="space-y-1">
                  <Label :for="`${id}-recovery-state`">{{ t("sqlServerMaintenance.recoveryState") }}</Label>
                  <select :id="`${id}-recovery-state`" v-model="recovery" class="h-8 w-full rounded-md border border-input bg-background px-2 font-mono text-xs focus-visible:ring-2 focus-visible:ring-ring" :disabled="busy || !writable" :aria-describedby="`${id}-recovery-hint`">
                    <option v-for="state in ['RECOVERY', 'NORECOVERY', 'STANDBY']" :key="state" :value="state">RESTORE WITH {{ state }}</option>
                  </select>
                  <p :id="`${id}-recovery-hint`" class="text-xs text-muted-foreground">{{ t(`sqlServerMaintenance.${recoveryHint}`) }}</p>
                </div>
                <div v-if="recovery === 'STANDBY'" class="space-y-1">
                  <Label :for="`${id}-standby-file`">{{ t("sqlServerMaintenance.standbyFile") }}</Label>
                  <div class="flex items-center gap-2">
                    <Input :id="`${id}-standby-file`" v-model="standbyFile" class="font-mono" :disabled="busy || !writable" :aria-invalid="!!standbyFile && !isRestoreFilePath(standbyFile.trim())" :aria-describedby="`${id}-standby-path-hint`" required />
                    <Button variant="outline" size="sm" :disabled="busy || !writable" @click="openPicker('standbyFile', $event)">{{ t("sqlServerMaintenance.browse") }}</Button>
                  </div>
                  <p :id="`${id}-standby-path-hint`" class="text-xs text-muted-foreground">{{ t("sqlServerMaintenance.standbyPathHint") }}</p>
                </div>
              </fieldset>
              <fieldset class="min-w-0 space-y-2 rounded-md border px-3 pb-3">
                <legend class="px-1 font-medium">{{ t("sqlServerMaintenance.tailLog") }}</legend>
                <label class="flex items-start gap-2">
                  <input :id="`${id}-backup-tail`" v-model="backupTail" type="checkbox" class="mt-0.5 size-4 shrink-0 accent-primary" :disabled="busy || !writable || !tailAvailable" :aria-describedby="`${id}-tail-log-hint`" />{{ t("sqlServerMaintenance.backupTail") }}
                </label>
                <p :id="`${id}-tail-log-hint`" class="text-xs text-muted-foreground">{{ t(tailAvailable ? "sqlServerMaintenance.tailLogHint" : "sqlServerMaintenance.tailLogUnavailable") }}</p>
                <template v-if="backupTail">
                  <label class="flex items-start gap-2"> <input :id="`${id}-tail-no-recovery`" v-model="tailNoRecovery" type="checkbox" class="mt-0.5 size-4 shrink-0 accent-primary" :disabled="busy || !writable" />{{ t("sqlServerMaintenance.tailNoRecovery") }} </label>
                  <div class="space-y-1">
                    <Label :for="`${id}-tail-log-file`">{{ t("sqlServerMaintenance.tailLogFile") }}</Label>
                    <div class="flex items-center gap-2">
                      <Input :id="`${id}-tail-log-file`" v-model="tailLogPath" class="font-mono" :disabled="busy || !writable" :aria-invalid="!!tailLogPath && !validTailPath" :aria-describedby="`${id}-tail-log-path-hint`" required />
                      <Button variant="outline" size="sm" :disabled="busy || !writable" @click="openPicker('tailLog', $event)">{{ t("sqlServerMaintenance.browse") }}</Button>
                    </div>
                    <p :id="`${id}-tail-log-path-hint`" class="text-xs text-muted-foreground">{{ t("sqlServerMaintenance.tailLogPathHint") }}</p>
                  </div>
                </template>
              </fieldset>
              <fieldset class="min-w-0 space-y-2 rounded-md border px-3 pb-3">
                <legend class="px-1 font-medium">{{ t("sqlServerMaintenance.serverConnections") }}</legend>
                <label class="flex items-start gap-2">
                  <input :id="`${id}-close-connections`" v-model="closeConnections" type="checkbox" class="mt-0.5 size-4 shrink-0 accent-primary" :disabled="busy || !writable || !restoreTarget" :aria-describedby="`${id}-close-connections-hint`" />{{ t("sqlServerMaintenance.closeConnections") }}
                </label>
                <p :id="`${id}-close-connections-hint`" class="text-xs text-muted-foreground">{{ t("sqlServerMaintenance.closeConnectionsHint") }}</p>
              </fieldset>
              <fieldset class="min-w-0 space-y-2 rounded-md border px-3 pb-3">
                <legend class="px-1 font-medium">{{ t("sqlServerMaintenance.restorePrompt") }}</legend>
                <label class="flex items-start gap-2">
                  <input :id="`${id}-prompt-before-backup`" v-model="promptBeforeBackup" type="checkbox" class="mt-0.5 size-4 shrink-0 accent-primary" :disabled="busy || !writable" :aria-describedby="`${id}-restore-prompt-hint`" />{{ t("sqlServerMaintenance.promptBeforeBackup") }}
                </label>
                <p :id="`${id}-restore-prompt-hint`" class="text-xs text-muted-foreground">{{ t("sqlServerMaintenance.promptBeforeBackupHint") }}</p>
              </fieldset>
            </TabsContent>
          </Tabs>
          <p v-if="source.mode === 'restore' && (targetError || restoreFilesError || (restorePage !== 'files' && previewError))" class="whitespace-pre-wrap break-words text-xs text-destructive" role="alert">{{ targetError || restoreFilesError || previewError }}</p>
          <p v-if="source.mode === 'backup' && backupPathError" class="text-xs text-destructive" role="alert">{{ t(`sqlServerMaintenance.${backupPathError}`) }}</p>
          <label v-if="source.mode === 'attach' || (source.mode === 'backup' && backupNeedsConfirmation && !backupPathError)" class="flex items-start gap-2" data-slot="maintenance-confirmation">
            <input v-model="confirmed" type="checkbox" class="mt-0.5 size-4 shrink-0 accent-primary" :disabled="busy || !writable || (source.mode === 'attach' && !attachReady)" />{{
              t(source.mode === "attach" ? "sqlServerMaintenance.attachFilesConfirm" : backupMedia === "format" ? "sqlServerMaintenance.confirmFormatMedia" : backupDestructive ? "sqlServerMaintenance.backupConfirm" : "sqlServerMaintenance.confirmAppend")
            }}
          </label>
          <label v-if="source.mode === 'backup' && usesTailLog" class="flex items-start gap-2">
            <input :id="`${id}-confirm-tail-log`" v-model="backupTailConfirmed" type="checkbox" class="mt-0.5 size-4 shrink-0 accent-primary" :disabled="busy || !writable" />{{ t("sqlServerMaintenance.confirmBackupTail", { database }) }}
          </label>
        </template>
        <div v-else class="space-y-2" role="status">
          <p class="flex items-center gap-2 font-medium">
            <Loader2 v-if="status === 'running'" class="h-4 w-4 motion-safe:animate-spin" />{{
              t(`sqlServerMaintenance.${recovering ? "finishingRestore" : source.mode === "restore" && cancelling ? "waitingRestoreStep" : nextRestoreSet ? "restorePaused" : source.mode === "restore" && status === "stopped" ? "restoreStopped" : status}`)
            }}
          </p>
          <ul v-if="source.mode === 'backup'" class="space-y-1 break-all text-xs text-muted-foreground">
            <li v-for="device in backupDevices" :key="backupDeviceKey(device)">{{ device.path }}</li>
          </ul>
          <p v-else class="break-all text-xs text-muted-foreground">{{ file }}</p>
          <p v-if="source.mode === 'backup' && status !== 'running' && usesTailLog" class="text-xs text-muted-foreground">{{ t("sqlServerMaintenance.backupTailState", { database }) }}</p>
          <p class="text-xs tabular-nums text-muted-foreground">{{ t("sqlServerMaintenance.elapsed", { seconds: elapsed }) }}</p>
          <p v-if="status !== 'done' && source.mode !== 'restore'" class="text-xs text-muted-foreground">{{ t("sqlServerMaintenance.cancelHint") }}</p>
          <p v-if="status === 'stopped' && stoppedRestoreMessage" class="text-xs text-muted-foreground">{{ stoppedRestoreMessage }}</p>
          <p v-if="status === 'done' && source.mode === 'restore'" class="text-xs text-muted-foreground">{{ t(`sqlServerMaintenance.${recoveryHint}`) }}</p>
          <div v-if="nextRestoreSet" class="space-y-1 rounded-md border bg-muted/35 px-3 py-2 text-xs">
            <p class="font-medium">{{ t("sqlServerMaintenance.nextRestoreSet", { position: nextRestoreSet.position, type: t(`sqlServerMaintenance.${nextRestoreSet.type === 5 ? "setDifferential" : "setLog"}`) }) }}</p>
            <p class="text-muted-foreground">{{ t("sqlServerMaintenance.restorePauseHint") }}</p>
          </div>
        </div>
        <p v-if="error" class="whitespace-pre-wrap break-words border-l-2 border-destructive pl-3 text-xs text-destructive" role="alert">{{ error }}</p>
      </div>
      <DialogFooter class="shrink-0">
        <Button v-if="status === 'running'" variant="outline" :disabled="cancelling || recovering" @click="cancel">{{ t(nextRestoreSet ? "sqlServerMaintenance.stopAtPrompt" : source.mode === "restore" ? "sqlServerMaintenance.stopRestore" : "sqlServerMaintenance.cancelWait") }}</Button>
        <Button v-else variant="outline" :disabled="busy" @click="close">{{ t(source.mode === "backup" && status === "configure" ? "common.cancel" : "common.close") }}</Button>
        <Button v-if="nextRestoreSet" ref="continueButton" :disabled="cancelling" @click="resumeRestore?.()">{{ t("sqlServerMaintenance.continueRestore") }}</Button>
        <Button v-if="status === 'configure'" :variant="replace || (source.mode === 'backup' && (usesTailLog || backupDestructive)) ? 'destructive' : 'default'" :disabled="!canStart" @click="start"><Loader2 v-if="preparing" class="h-4 w-4 motion-safe:animate-spin" />{{ title }}</Button>
      </DialogFooter>
      <Dialog v-if="backupPopup" :open="true" @update:open="!$event && (backupPopup = undefined)">
        <DialogScrollContent class="flex min-h-0 flex-col sm:max-w-[680px]" @close-auto-focus="returnBackupPopupFocus">
          <DialogHeader class="pr-8">
            <DialogTitle class="text-base">{{ t(backupPopup === "files" ? "sqlServerMaintenance.selectBackupFiles" : backupPopup === "contents" ? "sqlServerMaintenance.backupContents" : "sqlServerMaintenance.locateBackupTarget") }}</DialogTitle>
          </DialogHeader>
          <p v-if="backupPopupLoading" class="text-sm text-muted-foreground" role="status">{{ t("sqlServerMaintenance.browsing") }}</p>
          <p v-if="backupPopupError" class="whitespace-pre-wrap break-words text-sm text-destructive" role="alert">{{ backupPopupError }}</p>
          <template v-if="backupPopup === 'files'">
            <div v-if="availableFileChoices.length" class="min-h-0 space-y-1 overflow-auto rounded-md border p-2" :aria-label="t('sqlServerMaintenance.selectBackupFiles')" role="group">
              <label v-for="choice in availableFileChoices" :key="`${choice.kind}:${choice.name}`" class="backup-choice rounded-sm p-1" :class="choice.kind === 'group' ? 'font-medium' : 'ps-6'">
                <input
                  type="checkbox"
                  :checked="draftFiles.some((file) => sameBackupChoice(file, choice) || (choice.kind === 'file' && file.kind === 'group' && file.group === choice.group))"
                  :disabled="choice.kind === 'file' && draftFiles.some((file) => file.kind === 'group' && file.group === choice.group)"
                  @change="updateDraftFiles(choice, ($event.target as HTMLInputElement).checked)"
                />
                <span class="break-all">{{ choice.name }}</span>
                <span v-if="choice.kind === 'group'" class="text-xs font-normal text-muted-foreground">{{ t("sqlServerMaintenance.fileGroup") }}</span>
              </label>
            </div>
            <p v-else-if="!backupPopupLoading && !backupPopupError" class="text-sm text-muted-foreground">{{ t(backupRecoveryModel === "SIMPLE" ? "sqlServerMaintenance.simpleFileGroupsOnly" : "sqlServerMaintenance.noBackupFiles") }}</p>
          </template>
          <template v-else-if="backupPopup === 'destination'">
            <div v-if="backupDeviceType === 'url'" class="space-y-2">
              <Label :for="`${id}-backup-url`">{{ t("sqlServerMaintenance.backupBlobUrl") }}</Label>
              <Input :id="`${id}-backup-url`" v-model="popupValue" maxlength="259" placeholder="https://account.blob.core.windows.net/container/backup.bak" class="font-mono" :aria-describedby="`${id}-backup-url-help`" @keydown.enter.prevent="commitPopupDestination" />
              <p :id="`${id}-backup-url-help`" class="text-xs text-muted-foreground">{{ t("sqlServerMaintenance.backupUrlHint") }}</p>
              <p v-if="popupValue && !isAzureBackupUrl(popupValue.trim())" class="text-xs text-destructive" role="alert">{{ t("sqlServerMaintenance.invalidBackupUrl") }}</p>
            </div>
            <div v-else class="space-y-2">
              <Label :for="`${id}-backup-device-choice`">{{ t(backupDeviceType === "tape" ? "sqlServerMaintenance.backupTapeDrive" : "sqlServerMaintenance.backupLogicalDevices") }}</Label>
              <select :id="`${id}-backup-device-choice`" v-model="popupValue" :class="backupSelectClass">
                <option value="">{{ t("sqlServerMaintenance.selectBackupDevice") }}</option>
                <option v-for="device in popupDevices" :key="backupDeviceKey(device)" :value="backupDeviceKey(device)">{{ device.name ? `${device.name} — ${device.path}` : device.path }}</option>
              </select>
            </div>
          </template>
          <template v-else-if="backupPopup === 'contents'">
            <p class="break-all font-mono text-xs text-muted-foreground">{{ highlightedDevice?.path }}</p>
            <div v-if="backupContents.length" class="min-h-0 overflow-auto rounded-md border" role="region" tabindex="0" :aria-label="t('sqlServerMaintenance.backupSets')">
              <table class="w-full text-left text-sm">
                <thead class="bg-muted text-muted-foreground">
                  <tr>
                    <th v-for="key in ['setPosition', 'setName', 'setDatabase', 'setType', 'setFinish']" :key="key" scope="col" class="whitespace-nowrap px-2 py-1.5 font-medium">{{ t(`sqlServerMaintenance.${key}`) }}</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="set in backupContents" :key="set.position" class="border-t align-top">
                    <td class="px-2 py-1.5">{{ set.position }}</td>
                    <td class="break-all px-2 py-1.5">{{ set.name || "—" }}</td>
                    <td class="break-all px-2 py-1.5">{{ set.database || "—" }}</td>
                    <td class="whitespace-nowrap px-2 py-1.5">
                      {{ t(`sqlServerMaintenance.${set.type === 1 ? "setFull" : set.type === 2 ? "transactionLog" : set.type === 5 ? "setDifferential" : set.type === 4 ? "backupFilesAndGroups" : set.type === 6 ? "differentialFilesAndGroups" : "setOther"}`) }}
                    </td>
                    <td class="whitespace-nowrap px-2 py-1.5">{{ set.finish || "—" }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
            <p v-else-if="!backupPopupLoading && !backupPopupError" class="text-sm text-muted-foreground">{{ t("sqlServerMaintenance.backupMediaEmpty") }}</p>
          </template>
          <DialogFooter class="shrink-0">
            <Button variant="outline" @click="backupPopup = undefined">{{ t(backupPopup === "contents" ? "common.close" : "common.cancel") }}</Button>
            <Button v-if="backupPopup === 'files'" :disabled="backupPopupLoading || !draftFileSelection.length || !!backupPopupError" @click="commitBackupFiles">{{ t("common.confirm") }}</Button>
            <Button v-else-if="backupPopup === 'destination'" :disabled="!backupCanAddPopupDevice" @click="commitPopupDestination">{{ t("sqlServerMaintenance.backupAdd") }}</Button>
          </DialogFooter>
        </DialogScrollContent>
      </Dialog>
      <SqlServerFilePicker
        v-if="picker"
        :any-backup-extension="picker.field === 'backupDisk'"
        :mode="picker.mode"
        :initial-directory="picker.initialDirectory"
        :initial-name="picker.initialName"
        :backup-kind="picker.field === 'tailLog' ? 'log' : backupKind"
        :query="queryMetadata"
        :restore-focus="restorePickerFocus"
        @close="picker = undefined"
        @choose="choosePath"
      />
    </DialogScrollContent>
  </Dialog>
</template>

<style scoped>
@reference "../../styles/globals.css";

.backup-choice {
  @apply flex items-start gap-2 has-disabled:text-muted-foreground;
}

.backup-choice > input {
  @apply mt-0.5 size-4 shrink-0 accent-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-50;
}
</style>
