import { normalizeSidebarMenuActionIds, SIDEBAR_MENU_SCOPES, type SidebarMenuScope } from "./sidebarMenuPreferences";

/** Navigation and the SQL editor each keep their own layout. */
export const MENU_DOMAINS = {
  view: ["query", "view", "generateSql", "execute", "debug", "connectionState", "refresh", "expand", "filter", "pin"],
  edit: ["edit", "rename", "delete", "copyObject", "pasteObject", "copyInfo"],
  create: ["create", "clone"],
  transfer: ["transfer"],
  organize: ["createGroup", "toggleGroups", "moveGroup", "defaultObject", "setSidebarAlias"],
  tools: ["ai", "tools"],
} as const;

export const EDITOR_MENU_DOMAINS = {
  execution: ["execute", "explain", "debug", "preview"],
  objects: ["view", "edit", "importData"],
  clipboard: ["cut", "copyInfo", "pasteObject", "find"],
  text: ["format", "text", "select", "fold", "ai", "transfer"],
} as const;

export type MenuDomain = keyof typeof MENU_DOMAINS;
export type EditorMenuDomain = keyof typeof EDITOR_MENU_DOMAINS;
export type MenuRegion = MenuDomain | EditorMenuDomain;
export type MenuAction = (typeof MENU_DOMAINS)[MenuDomain][number];
export type MenuCustomizationScope = "navigation" | "editor";
export interface MenuCustomizationProfile {
  hidden: string[];
  order: Partial<Record<MenuRegion, string[]>>;
}
type LegacyMenuChoices = { pinned: string[]; hidden: string[]; order: string[] };
type LegacyMenuPreferences = Partial<Record<SidebarMenuScope, LegacyMenuChoices>>;
export interface StoredMenuCustomizationProfile extends MenuCustomizationProfile {
  fullLayout?: true;
  legacy?: LegacyMenuPreferences;
}
export const MENU_CUSTOMIZATION_SETTING = { navigation: "navigationMenuCustomization", editor: "sqlEditorMenuCustomization" } as const;
export const LEGACY_SIDEBAR_MENU_SETTING = { pinned: "sidebarMenuPinnedActions", hidden: "sidebarMenuHiddenPrimaryActions", order: "sidebarMenuOrder" } as const;
export type MenuCustomizationSettings = Record<(typeof MENU_CUSTOMIZATION_SETTING)[MenuCustomizationScope], StoredMenuCustomizationProfile>;

export interface MenuCustomization {
  version: 2;
  navigation: MenuCustomizationProfile;
  editor: MenuCustomizationProfile;
  legacy?: LegacyMenuPreferences;
}

export function emptyMenuCustomizationProfile(): MenuCustomizationProfile {
  return { hidden: [], order: {} };
}

export function emptyMenuCustomization(): MenuCustomization {
  return { version: 2, navigation: emptyMenuCustomizationProfile(), editor: emptyMenuCustomizationProfile() };
}

export function menuCustomizationProfile(settings: Partial<MenuCustomizationSettings>, scope: MenuCustomizationScope): StoredMenuCustomizationProfile {
  return settings[MENU_CUSTOMIZATION_SETTING[scope]] ?? emptyMenuCustomizationProfile();
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function normalizeMenuCustomizationProfile(value: unknown, scope: MenuCustomizationScope): MenuCustomizationProfile {
  const result = emptyMenuCustomizationProfile();
  if (!record(value)) return result;
  const domains = menuDomains(scope);
  const known = new Set<string>(Object.values(domains).flat());
  if (Array.isArray(value.hidden)) result.hidden = [...new Set(value.hidden.filter((id): id is string => typeof id === "string" && known.has(id)))];
  if (!record(value.order)) return result;
  for (const domain of Object.keys(domains) as MenuRegion[]) {
    const order = value.order[domain];
    if (!Array.isArray(order)) continue;
    const allowed = new Set<string>(domains[domain] ?? []);
    result.order[domain] = [...new Set(order.filter((id): id is string => typeof id === "string" && id !== "pin" && allowed.has(id)))];
  }
  return result;
}

function fields(value: unknown): Record<string, unknown> {
  return record(value) ? value : {};
}

function legacyProfile(value: unknown, scope: MenuCustomizationScope, upstream: Record<string, unknown> = {}): LegacyMenuPreferences | undefined {
  const saved = fields(value);
  const legacy: LegacyMenuPreferences = {};
  for (const target of SIDEBAR_MENU_SCOPES) {
    if ((target === "sql-editor") !== (scope === "editor")) continue;
    const choices = fields(saved[target]);
    const pinned = normalizeSidebarMenuActionIds(choices.pinned ?? fields(upstream.sidebarMenuPinnedActions)[target]);
    const hidden = normalizeSidebarMenuActionIds(choices.hidden ?? fields(upstream.sidebarMenuHiddenPrimaryActions)[target]);
    const order = normalizeSidebarMenuActionIds(choices.order ?? fields(upstream.sidebarMenuOrder)[target]);
    if (pinned.length || hidden.length || order.length) legacy[target] = { pinned, hidden, order };
  }
  return Object.keys(legacy).length ? legacy : undefined;
}

export function normalizeStoredMenuCustomizationProfile(value: unknown, scope: MenuCustomizationScope): StoredMenuCustomizationProfile {
  const profile: StoredMenuCustomizationProfile = normalizeMenuCustomizationProfile(value, scope);
  if (fields(value).fullLayout === true) profile.fullLayout = true;
  const legacy = legacyProfile(fields(value).legacy, scope);
  return legacy ? { ...profile, legacy } : profile;
}

function isMenuCustomizationProfile(value: unknown): value is Record<string, unknown> {
  return record(value) && Array.isArray(value.hidden) && record(value.order);
}

export function menuCustomizationSettingsPatch(value: unknown): Partial<MenuCustomizationSettings> {
  const settings = fields(value);
  const combined = fields(settings.menuCustomization);

  function read(scope: MenuCustomizationScope): StoredMenuCustomizationProfile | undefined {
    const current = settings[MENU_CUSTOMIZATION_SETTING[scope]];
    if (isMenuCustomizationProfile(current)) return normalizeStoredMenuCustomizationProfile(current, scope);

    const previous = combined[scope];
    if (combined.version === 2 && isMenuCustomizationProfile(previous)) return normalizeStoredMenuCustomizationProfile({ ...previous, legacy: combined.legacy }, scope);

    // Older personal schemas deliberately discarded the pre-v2 choices. An upstream-only
    // snapshot has no marker and its scope still matters when choices disagree.
    const upstream = settings.menuCustomization == null || combined.version === 2 ? settings : {};
    const legacy = legacyProfile(undefined, scope, upstream);
    if (upstream.sidebarMenuLayout === "full") return { ...emptyMenuCustomizationProfile(), fullLayout: true, legacy };
    if (legacy) return { ...emptyMenuCustomizationProfile(), legacy };

    // An explicitly empty old scope is a reset. An absent scope must not create a patch.
    const upstreamFields = [upstream.sidebarMenuPinnedActions, upstream.sidebarMenuHiddenPrimaryActions, upstream.sidebarMenuOrder].map(fields);
    if (SIDEBAR_MENU_SCOPES.some((target) => (target === "sql-editor") === (scope === "editor") && upstreamFields.some((field) => Array.isArray(field[target])))) return emptyMenuCustomizationProfile();
  }

  const navigation = read("navigation");
  const editor = read("editor");
  return { ...(navigation ? { navigationMenuCustomization: navigation } : {}), ...(editor ? { sqlEditorMenuCustomization: editor } : {}) };
}

export function normalizeMenuCustomizationSettings(value: unknown): MenuCustomizationSettings {
  const patch = menuCustomizationSettingsPatch(value);
  return { navigationMenuCustomization: patch.navigationMenuCustomization ?? emptyMenuCustomizationProfile(), sqlEditorMenuCustomization: patch.sqlEditorMenuCustomization ?? emptyMenuCustomizationProfile() };
}

/** The backup selects legacy fields independently, and each field can contain only some object scopes. */
export function restoreLegacySidebarMenuChoices(profile: StoredMenuCustomizationProfile, scope: MenuCustomizationScope, selected: Record<string, unknown>): StoredMenuCustomizationProfile | undefined {
  const legacy = { ...profile.legacy };
  let imported = false;
  for (const target of SIDEBAR_MENU_SCOPES) {
    if ((target === "sql-editor") !== (scope === "editor")) continue;
    const choices: LegacyMenuChoices = { ...(legacy[target] ?? { pinned: [], hidden: [], order: [] }) };
    for (const choice of Object.keys(LEGACY_SIDEBAR_MENU_SETTING) as (keyof LegacyMenuChoices)[]) {
      const incoming = fields(selected[LEGACY_SIDEBAR_MENU_SETTING[choice]])[target];
      if (!Array.isArray(incoming)) continue;
      choices[choice] = normalizeSidebarMenuActionIds(incoming);
      imported = true;
    }
    if (choices.pinned.length || choices.hidden.length || choices.order.length) legacy[target] = choices;
    else delete legacy[target];
  }
  const layout = selected.sidebarMenuLayout;
  if (layout === "full" || layout === "grouped") {
    const restored = { ...profile };
    if (layout === "full") restored.fullLayout = true;
    else delete restored.fullLayout;
    if (imported) restored.legacy = Object.keys(legacy).length ? legacy : undefined;
    return restored;
  }
  if (imported) return { ...profile, legacy: Object.keys(legacy).length ? legacy : undefined };
}

/** Ranking cannot move actions across domains, and pin remains the last viewing action. */
export function menuDomains(scope: MenuCustomizationScope): Readonly<Record<string, readonly string[]>> {
  return scope === "editor" ? EDITOR_MENU_DOMAINS : MENU_DOMAINS;
}

export function customizedMenuOrder(domain: MenuRegion, profile: MenuCustomizationProfile, scope: MenuCustomizationScope = "navigation"): string[] {
  const defaults = menuDomains(scope)[domain] ?? [];
  const saved = (profile.order[domain] ?? []).filter((id) => defaults.includes(id) && id !== "pin");
  const order = [...new Set([...saved, ...defaults.filter((id) => id !== "pin")])];
  if (defaults.includes("pin")) order.push("pin");
  return order;
}
