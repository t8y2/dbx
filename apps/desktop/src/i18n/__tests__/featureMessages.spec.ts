import { describe, expect, it, vi } from "vitest";
import { createI18n } from "vue-i18n";
import az from "../locales/az";
import en from "../locales/en";
import es from "../locales/es";
import fr from "../locales/fr";
import id from "../locales/id";
import itLocale from "../locales/it";
import ja from "../locales/ja";
import ko from "../locales/ko";
import ptBR from "../locales/pt-BR";
import pl from "../locales/pl";
import ru from "../locales/ru";
import tr from "../locales/tr";
import th from "../locales/th";
import zhCN from "../locales/zh-CN";
import zhTW from "../locales/zh-TW";

// Non-English locales export `withEnglishFallback({ ... })`, which deep-merges
// English underneath at import time, so an imported locale always "has" every
// English key and a dropped translation is invisible. Swap the merge for the
// identity to read what each locale file itself declares; the runtime check
// below re-applies the real merge.
vi.mock("../locales/fallback", () => ({ withEnglishFallback: (messages: Record<string, unknown>) => messages }));

type Messages = Record<string, unknown>;
type Locale = "az" | "en" | "es" | "fr" | "id" | "it" | "ja" | "ko" | "pt-BR" | "pl" | "ru" | "th" | "tr" | "zh-CN" | "zh-TW";

const declared: Record<Locale, Messages> = { az, en, es, fr, id, it: itLocale, ja, ko, "pt-BR": ptBR, pl, ru, th, tr, "zh-CN": zhCN, "zh-TW": zhTW };
const ALL_LOCALES = Object.keys(declared) as Locale[];
const EXCEPT_AZ_TR = ALL_LOCALES.filter((locale) => locale !== "az" && locale !== "tr");

interface FeatureMessages {
  feature: string;
  /** `a.b.key`, `a.b.*` (whole namespace, no extra keys) or `a.b.prefix*`, resolved against English. */
  keys: string[];
  /** Locales whose own file must declare every key; the others may fall back to English. */
  locales?: Locale[];
  /** The declared text must also differ from English. */
  translated?: boolean;
}

const under = (namespace: string, keys: string[]) => keys.map((key) => `${namespace}.${key}`);
const snippetAutoUploadRequirements = under("settings", ["syncSnippetAutoUploadInvalidGitLabInstance", "syncSnippetAutoUploadMissingToken", "syncSnippetAutoUploadMissingPassphrase", "syncSnippetAutoUploadMissingSnippet", "syncSnippetAutoUploadMissingBaseline"]);
const snippetAutoUploadSeparator = "settings.syncSnippetAutoUploadRequirementSeparator";
const snippetAutoUploadSetup = "settings.syncSnippetAutoUploadNeedsSetup";

// Message sets that render in every UI language: a key missing from `en`
// leaks the raw key path, and a key missing from a locale silently shows
// English.
const FEATURE_MESSAGES: FeatureMessages[] = [
  {
    feature: "single-line snippet completion (#13598)",
    keys: under("settings", ["snippetCompletionSingleLine", "snippetCompletionSingleLineDescription"]),
    translated: true,
  },
  { feature: "SQL parameter request state (#15552)", keys: under("sqlParameters", ["requestPending", "targetChanged"]), translated: true },
  { feature: "snippet automatic upload setup (#12057)", keys: [snippetAutoUploadSetup, "settings.syncSnippetAutoUploadChecking", ...snippetAutoUploadRequirements], translated: true },
  { feature: "snippet automatic upload requirement separation (#12057)", keys: [snippetAutoUploadSeparator] },
  { feature: "PolarDB edition guidance (#15659)", keys: ["connection.polarDbPostgresPickerHint"], locales: ["en", "zh-CN", "zh-TW"], translated: true },
  {
    feature: "SQL format error diagnostics (#16320)",
    keys: under("toolbar", [
      "formatSqlFailed",
      "formatSqlFailedAtLocation",
      "formatSqlFailedWithReason",
      "formatSqlErrorLocationSummary",
      "formatSqlErrorUnexpected",
      "formatSqlErrorUnexpectedFullWidth",
      "formatSqlErrorUnexpectedToken",
      "formatSqlErrorUnexpectedEof",
      "formatSqlErrorTooLarge",
      "formatSqlErrorInvalidSql",
      "formatSqlErrorLocate",
    ]),
    translated: true,
  },
  { feature: "query connection group path preview", keys: ["connection.groupPath"], translated: true },
  { feature: "SQL file includes", keys: under("sqlFile", ["resolveIncludes", "resolveIncludesHint"]), translated: true },
  { feature: "AstraFlow provider", keys: ["ai.astraflowDescription"], translated: true },
  { feature: "APINebula provider", keys: ["ai.apinebulaDescription"], translated: true },
  { feature: "x6.ai provider", keys: ["ai.x6aiDescription"], translated: true },
  { feature: "Shengsuanyun provider", keys: ["ai.shengsuanyunDescription"], translated: true },
  { feature: "AI HTML preview (#6467)", keys: under("ai", ["htmlPreviewLabel", "htmlExpandPreview", "htmlExpandPreviewHint", "htmlSaveSafe", "htmlSaveFailed", "htmlCopySource", "htmlCopyRiskBody", "htmlCopyRiskAccept", "htmlCopyRiskRemember", "htmlCopyRiskToast"]) },
  { feature: "AI conversation export (#6467)", keys: under("ai", ["exportConversation", "conversationExportMarkdown", "conversationExportHtml", "conversationRoleUser", "conversationRoleAssistant", "conversationFailedMarker", "conversationExportEmpty"]) },
  { feature: "AI conversation management", keys: under("ai", ["renameConversation", "conversationRenameFailed", "clearDatabaseSelection", "searchDatabases", "noDatabasesFound"]) },
  { feature: "AI conversation pinning (#14226)", keys: [...under("ai", ["pinConversation", "unpinConversation", "conversationPinFailed"]), "history.pinnedGroup", "history.recentGroup"], translated: true },
  { feature: "AI auto routing (#9118)", keys: ["ai.actions.auto", "ai.routing.recognizing", "ai.routing.chip", "ai.routing.switchTo", "ai.defaultAutoRouting", "ai.defaultAutoRoutingDescription"] },
  {
    feature: "AI SQL action feedback (#11962)",
    keys: under("ai", ["sqlActionRunning", "sqlActionSucceeded", "sqlActionSucceededIn", "sqlActionSucceededRows", "sqlActionSucceededAffected", "sqlActionFailed", "sqlActionApplied", "sqlActionAppliedIn", "sqlActionEmptySql", "sqlActionBusy", "sqlActionNoConnection", "sqlActionViewTab"]),
    translated: true,
  },
  { feature: "plugin AI conversation", keys: ["ai.pluginHttpModelOnly", "ai.pluginWelcome", "ai.pluginFollowUp"] },
  {
    feature: "plugin update blocked by the host engine requirement",
    keys: under("pluginPlatform", ["marketplaceStatus.requires-newer-dbx", "marketplaceStatus.incompatible", "requiresNewerDbx", "requiresNewerDbxWithRequirement", "pluginVersionIncompatible", "updateBlockedByNewerDbx", "upgradeDbx"]),
  },
  { feature: "editor find whole word (#13287)", keys: ["editor.search.wholeWord"], translated: true },
  { feature: "quick open", keys: ["quickOpen.*", "settings.shortcutGlobalSearch"] },
  {
    feature: "editor tab context menu",
    keys: under("contextMenu", [
      "changeOrientation",
      "closeAllTabs",
      "closeLeftTabs",
      "closeOtherTabGroups",
      "closeOtherTabs",
      "closeOtherTabsInGroup",
      "closeRightTabs",
      "closeTab",
      "closeTabGroup",
      "closeTabsAbove",
      "closeTabsBelow",
      "compactTabTitle",
      "copyName",
      "editTabGroup",
      "fullTabTitle",
      "pinTab",
      "reopenClosedTab",
      "resetTabGroup",
      "saveAllTabs",
      "splitDown",
      "splitRight",
      "unpinTab",
      "unsplit",
    ]),
  },
  { feature: "offline Agent export", keys: ["driverStore.offlineExport*"] },
  { feature: "offline Agent import", keys: ["driverStore.offlineImport*", "driverStore.offlineJreImport*"] },
  { feature: "driver runtime connection-owned message (#10412)", keys: ["driverStore.runtimeControlConnectionOwned"], translated: true },
  { feature: "multi-database execution and export progress", keys: ["multiDbExecute.*", "exportProgress.*"], locales: ["en", "zh-CN"] },
  { feature: "PostgreSQL foreign table creation", keys: ["postgresForeignTable.*"], locales: ["en", "es", "it", "ja", "ko", "pt-BR", "ru", "th", "zh-CN", "zh-TW"], translated: true },
  { feature: "process list batch terminate", keys: under("processList", ["batchTerminate", "batchTerminateTitle", "batchTerminateConfirm", "batchTerminateRunning", "batchTerminateSummary"]) },
  { feature: "cached result fallback", keys: ["grid.cachedResultUnavailable", "grid.reexecuteQuery"] },
  { feature: "Nacos global replace", keys: ["nacos.contentReplace*", "nacos.replaceHistory.*"], locales: EXCEPT_AZ_TR, translated: true },
  { feature: "Nacos instance health and availability (#10116)", keys: under("nacos", ["serviceInstancesAllHealthy", "serviceInstancesPartiallyHealthy", "serviceInstancesNoHealthyInstances", "serviceInstancesNoInstances", "online", "offline"]) },
  { feature: "SQLite table rebuild notice", keys: ["structureEditor.sqliteRebuildNotice"] },
  { feature: "custom types", keys: ["customType.kinds.composite", "customType.tabs.properties", "customType.members.empty", "customType.properties.empty", "customType.ddl.empty", "customType.ddl.incomplete", "contextMenu.viewDetails"], translated: true },
  { feature: "Dameng object compilation", keys: ["contextMenu.compileObjectFailedTitle", "contextMenu.compileObjectFailedMessage"], locales: EXCEPT_AZ_TR, translated: true },
  { feature: "SunDB bundled JDBC driver (#10732)", keys: ["connection.sundbCustomDriverHint"], translated: true },
  { feature: "user administration Host change", keys: ["userAdmin.changeHost", "userAdmin.newHost"], translated: true },
  { feature: "plugin batch actions", keys: ["pluginPlatform.batchDuplicateSources", "pluginPlatform.batchRefreshFailed"], locales: EXCEPT_AZ_TR },
  { feature: "plugin marketplace sorting (#10078)", keys: under("pluginPlatform", ["sortBy", "sortByName", "sortByRecentlyUpdated", "sortByRecentlyListed", "sortByUpdatesFirst", "sortByInstalls", "installCount"]), locales: EXCEPT_AZ_TR, translated: true },
  { feature: "shared refresh action (#8768)", keys: ["common.refresh"] },
  { feature: "shared column label", keys: ["common.column"], translated: true },
  {
    feature: "Xugu field lineage scope and coverage",
    keys: under("lineage", ["xuguScopeNotice", "xuguPartialCoverage"]),
    locales: ["en", "es", "fr", "it", "ja", "ko", "pt-BR", "ru", "zh-CN", "zh-TW"],
    translated: true,
  },
  { feature: "transfer bulk select", keys: under("transfer", ["bulkSelectObjects", "bulkSelectTitle", "bulkSelectHint", "bulkSelectPlaceholder", "bulkSelectConfirm", "bulkSelectMatched", "bulkSelectUnmatched", "noMatchingObjects"]), translated: true },
  { feature: "transfer background acknowledgement (#8649)", keys: ["transfer.backgroundStarted"], translated: true },
  { feature: "table info pin", keys: ["grid.pinTableInfo", "grid.unpinTableInfo"], translated: true },
  { feature: "data grid row JSON preview", keys: ["grid.rowJsonPreview"], translated: true },
  {
    feature: "data grid structured sorting",
    keys: under("grid", [
      "sortBuilderTitle",
      "sortBuilderAddRule",
      "sortBuilderSelectColumn",
      "sortBuilderReorderRule",
      "sortBuilderApplyOnly",
      "sortBuilderEnableRule",
      "sortBuilderDisableRule",
      "sortBuilderEmpty",
      "sortBuilderApply",
      "sortBuilderReset",
      "sortBuilderCompleteRuleFirst",
      "sortSqlPreview",
      "sortSqlPreviewEmpty",
      "copySortSql",
      "sortSqlCopied",
      "resizeSortPanel",
      "sortTextView",
    ]),
    translated: true,
  },
  { feature: "Consul workspace", keys: ["consul.ui.*", "consul.tools.*"] },
  { feature: "MQTT max packet size", keys: ["connection.mqttMaxPacketSize"] },
  {
    feature: "MQTT message direction filter (#11848)",
    keys: under("connection", ["mqttMessageDirectionFilterLabel", "mqttDirectionFilterAll", "mqttDirectionFilterReceived", "mqttDirectionFilterSent"]),
    locales: ["en", "az", "es", "fr", "id", "it", "ja", "ko", "pt-BR", "ru", "tr", "zh-CN", "zh-TW"],
    translated: true,
  },
  { feature: "sidebar search skip hint", keys: ["sidebar.searchConnectionSkipped"] },
  { feature: "sidebar search match mode (#13505)", keys: under("sidebar", ["listOptions", "searchMatchMode", "searchMatchModeFuzzy", "searchMatchModeContains", "searchMatchModeTooltip"]), translated: true },
  { feature: "PostgreSQL legacy TLS", keys: ["connection.postgresLegacyTls", "connection.postgresLegacyTlsHint"] },
  { feature: "settings search sections", keys: ["settings.syncWebDavWebDescription", "settings.performanceSection"] },
  { feature: "sidebar connection endpoints (#14188)", keys: under("settings", ["sidebarShowConnectionEndpoints", "sidebarShowConnectionEndpointsDescription"]), translated: true },
  { feature: "local backup selection", keys: ["settings.localBackupSecretsPassphraseRequiredHint", "settings.localBackupPathLabel", "settings.localBackupPathUnset", "settings.localBackupChoosePath", "settings.localBackupPathRequired"], translated: true },
  { feature: "SQL table completion schema qualification (#9219)", keys: ["settings.tableCompletionSchemaQualification*"], translated: true },
  { feature: "Redis batch expiration", keys: under("redis", ["batchExpiry", "batchExpiryTitle", "batchExpirySelected", "batchExpiryApply", "batchExpirySuccess", "batchExpiryPartial"]) },
  {
    feature: "plugin AI tools and data access",
    keys: ["pluginPlatform.dataAccessConsent", "pluginPlatform.dataAccessConsentTitle", "pluginPlatform.aiTools.*", "pluginPlatform.dataAccess.*", "ai.toolApproval.*"],
    translated: true,
  },
  {
    feature: "plugin tool attachments (#13978)",
    keys: under("ai", ["pluginToolsEntry", "pluginToolsTitle", "pluginToolsDescription", "pluginToolsEmpty", "pluginToolsHowTo", "pluginToolsClosedHint", "pluginToolsFollowsTarget", "pluginToolsNoneTitle", "pluginToolsSelectedTitle", "pluginToolsSaveFailed", "pluginToolsOverflowHint"]),
    translated: true,
  },
  { feature: "schema diff deploy ignores foreign key checks", keys: under("diff", ["ignoreForeignKeyChecks", "ignoreForeignKeyChecksHint"]), translated: true },
  { feature: "shortcut recorder", keys: under("settings", ["shortcutRecordKeys", "shortcutRecordKeysRecordingHint", "shortcutRecordKeysWindowInactive"]), locales: ALL_LOCALES.filter((locale) => locale !== "th") },
  { feature: "select current statement", keys: ["settings.shortcutSelectCurrentStatement", "editor.contextMenu.selectCurrentStatement"] },
  {
    feature: "statement navigation shortcuts",
    keys: under("settings", ["shortcutPreviousStatement", "shortcutNextStatement", "shortcutStatementStart"]),
    translated: true,
  },
  {
    feature: "editor line bookmarks",
    keys: under("settings", ["shortcutToggleBookmark", "shortcutNextBookmark", "shortcutPreviousBookmark"]),
    translated: true,
  },
  { feature: "workspace bookmark list", keys: ["editor.bookmarks.*"], locales: ["en", "es", "it", "ja", "ko", "pt-BR", "ru", "th", "zh-CN", "zh-TW"], translated: true },
  { feature: "MCP history kind", keys: ["history.kinds.mcp"] },
  { feature: "editor selection to AI (#10058)", keys: under("ai", ["selectionChipLabel", "selectionChipDetail", "externalTargetUnavailable"]) },
  { feature: "SQL formatter layout style", keys: under("settings", ["sqlFormatterLayoutStyle", "sqlFormatterLayoutStyleDbx", "sqlFormatterLayoutStyleClassic", "sqlFormatterLayoutStyleClauseNewline", "sqlFormatterLayoutStyleDataGrip"]) },
  { feature: "sidebar table structure shortcut", keys: ["settings.shortcutEditSidebarTableStructure"], locales: ALL_LOCALES.filter((locale) => locale !== "th") },
  {
    feature: "sidebar table double-click action (#15901)",
    keys: under("settings", ["sidebarTableDoubleClickAction", "sidebarTableDoubleClickActionDescription", "sidebarTableDoubleClickDefault", "sidebarTableDoubleClickNewTab", "sidebarTableDoubleClickStructure"]),
    translated: true,
  },
  {
    feature: "hide common table fields (#15873)",
    keys: under("structureEditor", ["hideCommonColumns", "hideCommonColumnsDescription", "commonColumnFilterList", "commonColumnsHiddenCount", "resetCommonColumnFilter"]),
    locales: ["en", "es", "it", "ja", "ko", "pt-BR", "ru", "th", "zh-CN", "zh-TW"],
    translated: true,
  },
  { feature: "MySQL AUTO_INCREMENT warnings", keys: under("structureEditor", ["mysqlAutoIncrementSingleColumn", "mysqlAutoIncrementRequiresIndex", "mysqlAutoIncrementRequiresNativeColumn"]) },
  { feature: "MySQL system database visibility", keys: under("connection", ["showSystemDatabases", "showSystemDatabasesHint"]), translated: true },
  {
    feature: "MongoDB create collection",
    keys: under("contextMenu", ["createCollection", "createCollectionNamePlaceholder", "createCollectionSuccess"]),
    translated: true,
  },
];

function lookup(messages: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((node, key) => (node && typeof node === "object" ? (node as Messages)[key] : undefined), messages);
}

function leafPaths(value: unknown, prefix = ""): string[] {
  if (typeof value === "string") return [prefix];
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  return Object.entries(value as Messages).flatMap(([key, child]) => leafPaths(child, prefix ? `${prefix}.${key}` : key));
}

function resolveKeys(selector: string): string[] {
  if (!selector.endsWith("*")) return [selector];
  const dot = selector.lastIndexOf(".");
  const parent = selector.slice(0, dot);
  const stem = selector.slice(dot + 1, -1);
  const keys = leafPaths(lookup(en, parent))
    .filter((path) => path.startsWith(stem))
    .map((path) => `${parent}.${path}`);
  expect(keys.length, `${selector} matches no English messages`).toBeGreaterThan(0);
  return keys;
}

/** Named interpolations such as `{count}`; literal interpolations like `{'{'}` are text. */
function placeholders(message: unknown): string[] {
  if (typeof message !== "string") return [];
  return [...new Set([...message.matchAll(/\{\s*([A-Za-z_][\w]*)\s*\}/g)].map((match) => match[1]))].sort();
}

describe.each(FEATURE_MESSAGES)("$feature messages", ({ keys: selectors, locales = ALL_LOCALES, translated }) => {
  const keys = selectors.flatMap(resolveKeys);

  it.each(ALL_LOCALES)("%s declares its messages with the English placeholders", (locale) => {
    for (const key of keys) {
      const text = lookup(declared[locale], key);
      const english = lookup(en, key);
      if (text === undefined && !locales.includes(locale)) continue;
      expect(text, `${locale}: ${key}`).toBeTypeOf("string");
      expect((text as string).trim(), `${locale}: ${key}`).not.toBe("");
      expect(placeholders(text), `${locale}: ${key} placeholders`).toEqual(placeholders(english));
      if (translated && locale !== "en") expect(text, `${locale}: ${key} must not reuse the English text`).not.toBe(english);
    }
    for (const selector of selectors.filter((entry) => entry.endsWith(".*"))) {
      const namespace = selector.slice(0, -2);
      const extra = leafPaths(lookup(declared[locale], namespace)).filter((path) => !keys.includes(`${namespace}.${path}`));
      expect(extra, `${locale}: keys under ${namespace} that English does not declare`).toEqual([]);
    }
  });
});

describe("feature message rendering", () => {
  const keys = FEATURE_MESSAGES.flatMap((entry) => entry.keys.flatMap(resolveKeys));

  it.each(ALL_LOCALES)("%s renders every feature message through vue-i18n with its parameters", async (locale) => {
    const { withEnglishFallback } = await vi.importActual<typeof import("../locales/fallback")>("../locales/fallback");
    const messages = locale === "en" ? en : withEnglishFallback(declared[locale]);
    const i18n = createI18n({ legacy: false, locale, messages: { [locale]: messages }, missingWarn: false, fallbackWarn: false });
    for (const key of keys) {
      const params = Object.fromEntries(placeholders(lookup(messages, key)).map((name) => [name, `<${name}>`]));
      const text = i18n.global.t(key, params);
      expect(text, `${locale}: ${key}`).not.toBe(key);
      for (const value of Object.values(params)) expect(text, `${locale}: ${key}`).toContain(value);
    }
    i18n.dispose();
  });
});

describe("feature message content rules", () => {
  it.each(ALL_LOCALES)("%s renders snippet setup with its localized requirements", (locale) => {
    const i18n = createI18n({ legacy: false, locale, messages: { [locale]: declared[locale] } });
    const requirements = snippetAutoUploadRequirements.map((key) => i18n.global.t(key)).join(i18n.global.t(snippetAutoUploadSeparator));
    const hint = i18n.global.t(snippetAutoUploadSetup, { requirements });
    expect(hint).toContain(requirements);
    expect(hint).not.toContain("{requirements}");
    i18n.dispose();
  });

  it.each(ALL_LOCALES)("%s renders include syntax literally instead of resolving an i18n link", (locale) => {
    const i18n = createI18n({ legacy: false, locale, messages: { [locale]: declared[locale] } });
    expect(i18n.global.t("sqlFile.resolveIncludesHint")).toContain("-- @include");
    i18n.dispose();
  });
  it.each(ALL_LOCALES)("%s renders the sidebar connection endpoints suffix @ literally instead of resolving an i18n link", (locale) => {
    const i18n = createI18n({ legacy: false, locale, messages: { [locale]: declared[locale] } });
    expect(i18n.global.t("settings.sidebarShowConnectionEndpointsDescription")).toContain("@");
    expect(i18n.global.t("settings.sidebarShowConnectionEndpointsDescription")).not.toContain("{");
    i18n.dispose();
  });
  it.each(EXCEPT_AZ_TR)("%s keeps the Dameng validity labels as the database literals", (locale) => {
    const objects = (locale === "en" ? en : declared[locale]).objects as Messages | undefined;
    expect(objects?.validStatus ?? en.objects.validStatus).toBe("VALID");
    expect(objects?.invalidStatus ?? en.objects.invalidStatus).toBe("INVALID");
  });

  it.each(ALL_LOCALES)("%s warns that a SQLite rebuild forces CAST conversion with lossy 0.0 values", (locale) => {
    const notice = String(lookup(declared[locale], "structureEditor.sqliteRebuildNotice"));
    expect(notice).toContain("CAST");
    expect(notice).toContain("0.0");
  });
});
