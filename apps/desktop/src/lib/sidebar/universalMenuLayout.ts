import { MENU_ACTION_KEYS as ACTION_KEYS, RETIRED_MENU_ACTIONS as removed } from "./menuActionCatalog";
import type { ContextMenuItem } from "@/components/ui/customContextMenuRegistry";
import type { SidebarMenuTargetType } from "./sidebarMenuLayout";
import { MENU_DOMAINS, customizedMenuOrder, type MenuAction, type MenuCustomizationProfile, type MenuDomain } from "./menuCustomization";

type Translate = (key: string) => string;
type IdentifiedItem = { item: ContextMenuItem; key: string };

function disabled(item: ContextMenuItem): boolean {
  return typeof item.disabled === "function" ? item.disabled() : !!item.disabled;
}

/** Only wrappers flatten; leaf callbacks and their owner-captured targets are retained. */
export function menuLeaves(item: ContextMenuItem, prefix = ""): ContextMenuItem[] {
  if (item.separator || item.visible === false) return [];
  const label = prefix ? prefix + " · " + item.label : item.label;
  if (!item.children?.length) return [{ ...item, label }];
  return item.children.flatMap((child) =>
    menuLeaves(
      {
        ...child,
        disabled: () => disabled(item) || disabled(child),
        variant: child.variant ?? item.variant,
      },
      label,
    ),
  );
}

function identify(item: ContextMenuItem, labels: () => Map<string, string>): string {
  if (item.menuOrigin === "plugin") return "";
  if (item.sidebarActionId) return item.sidebarActionId;
  return labels().get(item.label) ?? "";
}

export function navigationMenuClassifier(t: Translate) {
  let aliases: Map<string, string> | undefined;
  const labels = () => (aliases ??= new Map([...Object.values(ACTION_KEYS).flat(), ...removed].filter((key): key is string => !!key).map((key) => [t(key), key])));
  return (item: ContextMenuItem) => {
    const key = identify(item, labels);
    const entry = Object.entries(ACTION_KEYS).find(([, keys]) => keys?.includes(key));
    return { key, action: entry?.[0] as MenuAction | undefined };
  };
}

function actions(items: readonly ContextMenuItem[]): ContextMenuItem[] {
  return items.flatMap((item) => (item.separator || item.visible === false ? [] : item.menuOrigin !== "plugin" && item.sidebarActionId === "common.more" && item.children ? actions(item.children) : [item]));
}

export function menuContainer(label: string, entries: ContextMenuItem[], first?: ContextMenuItem): ContextMenuItem | undefined {
  const available = entries.filter((item) => !item.separator && item.visible !== false);
  if (!available.length) return;
  if (available.length === 1 && first && !first.children?.length) return { ...first, label };
  const ordered = first ? [first, ...entries.filter((item) => item !== first)] : entries;
  return {
    label,
    icon: first?.icon ?? entries[0]?.icon,
    shortcut: first?.shortcut,
    title: first?.title,
    variant: first?.variant,
    executeFirstChild: !!first && !first.children?.length,
    children: ordered.flatMap((item) => (item.children?.length ? menuLeaves(item) : [item])),
    // A disabled default must not prevent opening another available child.
    disabled: () => available.every(disabled),
  };
}

const namedObjectTypes = new Set<string>([
  "table",
  "view",
  "materialized_view",
  "procedure",
  "function",
  "trigger",
  "column",
  "index",
  "sequence",
  "synonym",
  "event",
  "package",
  "package-body",
  "type",
  "type-body",
  "oracle-db-link",
  "native-job",
  "native-job-group",
  "oracle-db-links",
  "job",
  "extension",
  "event-trigger",
  "group-tables",
  "group-views",
  "group-materialized-views",
  "group-procedures",
  "group-functions",
  "group-internal-functions",
  "group-udf-functions",
  "group-triggers",
  "group-sequences",
  "group-events",
  "group-synonyms",
  "group-jobs",
  "group-packages",
  "group-package-bodies",
  "group-types",
]);

function objectLabel(action: "view" | "edit" | "rename" | "delete" | "copyInfo" | "createGroup" | "filter", type: SidebarMenuTargetType, fallback: string, t: Translate): string {
  if (!namedObjectTypes.has(type)) return fallback;
  const key = "menuCustomization.objectActions." + type + "." + action;
  const translated = t(key);
  return translated === key ? fallback : translated;
}

export function buildUniversalNavigationMenu(items: readonly ContextMenuItem[], type: SidebarMenuTargetType, t: Translate, profile: MenuCustomizationProfile): ContextMenuItem[] {
  const buckets = new Map<MenuAction, IdentifiedItem[]>();
  const unknown: ContextMenuItem[] = [];
  const classify = navigationMenuClassifier(t);
  for (const original of actions(items)) {
    const { key, action } = classify(original);
    const item = ["plDebug.recovery", "plDebug.recovery.title"].includes(key) ? { ...original, label: t("menuCustomization.recoveryDebug") } : original;
    if (removed.has(key)) continue;
    if (!action) {
      unknown.push(item);
      continue;
    }
    const bucket = buckets.get(action) ?? [];
    if (action === "toggleGroups" && bucket.some((entry) => entry.key === key)) continue;
    bucket.push({ item, key });
    buckets.set(action, bucket);
  }
  const firstBy = (entries: IdentifiedItem[], keys: string[]) => keys.map((key) => entries.find((entry) => entry.key === key)?.item).find(Boolean);
  const rendered = new Map<MenuAction, ContextMenuItem[]>();
  for (const [action, entries] of buckets) {
    const originals = entries.map((entry) => entry.item);
    let result: ContextMenuItem | undefined;
    if (action === "query") {
      const first = firstBy(entries, ["contextMenu.newQuery"]);
      const defaultEntry = first ? { ...first, label: t("menuCustomization.newTab") } : undefined;
      const children = originals.flatMap((item) => (item.children ? menuLeaves(item) : [item])).map((item) => (item === first ? defaultEntry! : item));
      result = menuContainer(t("contextMenu.newQuery"), children, defaultEntry);
    } else if (action === "view") {
      const independent = entries.filter((entry) => ["objects.loadCapacity", "sidebar.locateActiveTab", "contextMenu.revealDatabaseFile", "schemaIndex.parentUnavailable"].includes(entry.key)).map((entry) => entry.item);
      const grouped = entries.filter((entry) => !["objects.loadCapacity", "sidebar.locateActiveTab", "contextMenu.revealDatabaseFile", "schemaIndex.parentUnavailable"].includes(entry.key));
      const first = firstBy(grouped, [
        "contextMenu.viewData",
        "contextMenu.openObjectBrowser",
        "contextMenu.openDatabaseBrowser",
        "contextMenu.viewObjects",
        "contextMenu.viewSource",
        "contextMenu.viewObject",
        "contextMenu.viewDdl",
        "tree.openList",
        "extension.viewDetails",
        "eventTrigger.viewDetails",
        "contextMenu.viewDetails",
        "schemaIndex.parentUnavailable",
        "savedSql.open",
      ]);
      result = menuContainer(
        ["connection", "database", "schema"].includes(type)
          ? t("menuCustomization.browseObjects")
          : type === "table"
            ? t("menuCustomization.queryTable")
            : type === "materialized_view"
              ? objectLabel("view", type, first?.label ?? t("contextMenu.viewObject"), t)
              : type === "view"
                ? t("menuCustomization.queryView")
                : objectLabel("view", type, first?.label ?? t("contextMenu.viewObject"), t),
        grouped.map((entry) => entry.item).flatMap((item) => (item.children ? menuLeaves(item) : [item])),
        first,
      );
      if (independent.length) {
        if (result?.children?.length) result.sidebarActionId = "menu.navigation.view";
        rendered.set(action, [...(result ? [result] : []), ...independent]);
        continue;
      }
    } else if (action === "edit") {
      const first = firstBy(entries, ["contextMenu.editStructure", "contextMenu.editView", "contextMenu.editObject", "contextMenu.editConnection", "contextMenu.editColumn", "contextMenu.editIndex", "contextMenu.manageMongoIndexes", "nacos.editNamespace", "redis.setDatabaseAlias"]);
      result = menuContainer(objectLabel("edit", type, first?.label ?? t("contextMenu.editObject"), t), originals, first);
    } else if (action === "delete") {
      if (type === "database" || type === "schema") {
        const order = ["contextMenu.dropDatabase", "contextMenu.dropSchema", "databaseEmpty.menu", "databaseDrop.menu"];
        const children = [...entries].sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key)).map((entry) => entry.item);
        result = menuContainer(t("contextMenu.dropObject"), children);
      } else {
        const first = entries.find((entry) => /drop|delete/i.test(entry.key))?.item;
        const key = entries.find((entry) => entry.item === first)?.key;
        const label = first && key && first.label === t(key) ? objectLabel("delete", type, first.label, t) : (first?.label ?? originals[0]!.label);
        result = menuContainer(label, originals, first);
      }
    } else if (action === "copyInfo") {
      if (entries.length === 1 && entries[0]!.key === "contextMenu.copyName" && !originals[0]!.children?.length) {
        result = originals[0];
      } else {
        const children = entries.flatMap(({ item, key }) => {
          if (key === "contextMenu.copyName" && !item.children?.length) return [{ ...item, label: t("contextMenu.name") }];
          if (key === "contextMenu.copyFinalProxyPort") return [{ ...item, label: t("menuCustomization.finalProxyPort") }];
          if (key === "contextMenu.copyDdl") return [{ ...item, label: "DDL" }];
          return item.children ? item.children.flatMap((child) => menuLeaves(child, key === "contextMenu.copyStructureAs" ? t("menuCustomization.structure") : "")) : [item];
        });
        result = menuContainer(
          type === "connection" || type === "database" || type === "schema" ? t("contextMenu.copyConnectionInfo") : objectLabel("copyInfo", type, t("menuCustomization.objectInfo"), t),
          children.map((item) => (item.sidebarActionId === "contextMenu.copyQualifiedName" ? { ...item, label: t("menuCustomization.qualifiedName") } : item)),
        );
      }
    } else if (action === "moveGroup") {
      const children = originals.flatMap((item) => item.children ?? [item]).map((item) => (["connectionGroup.newGroup", "connectionGroup.moveToNewGroup", "tableVGroup.moveToNewGroup"].includes(item.sidebarActionId ?? "") ? { ...item, label: t("menuCustomization.createGroupAndMove") } : item));
      result = menuContainer(t("connectionGroup.moveToGroup"), children);
    } else if (action === "create") {
      const first = type === "connection" ? firstBy(entries, ["toolbar.newConnection"]) : undefined;
      const rank = ["toolbar.newConnection", "contextMenu.createSchema", "contextMenu.createDatabase", "contextMenu.createTable", "contextMenu.createView", "contextMenu.createProcedure", "contextMenu.createFunction", "contextMenu.createTrigger"];
      const ordered = [...entries].sort((a, b) => (rank.indexOf(a.key) < 0 ? rank.length : rank.indexOf(a.key)) - (rank.indexOf(b.key) < 0 ? rank.length : rank.indexOf(b.key))).map((entry) => entry.item);
      result = originals.length === 1 ? originals[0] : menuContainer(first?.label ?? t("menuCustomization.createObject"), ordered, first);
    } else if (action === "transfer") {
      result = menuContainer(
        t("menuCustomization.importExport"),
        originals.flatMap((item) => (item.children ? menuLeaves(item) : [item])),
      );
    } else if (action === "tools") {
      const priority = ["contextMenu.userAdmin", "contextMenu.openUserAdmin", "contextMenu.openXuguUserPermissions"];
      const sorted = [...entries].sort((a, b) => (priority.includes(a.key) ? priority.indexOf(a.key) : priority.length) - (priority.includes(b.key) ? priority.indexOf(b.key) : priority.length)).map((entry) => entry.item);
      result = sorted.length === 1 ? sorted[0] : menuContainer(t("menuCustomization.tools"), sorted);
    } else if (action === "rename" || action === "filter") {
      rendered.set(
        action,
        entries.map(({ item, key }) => ({ ...item, label: item.label === t(key) ? objectLabel(action, type, item.label, t) : item.label })),
      );
      continue;
    } else if (action === "execute") {
      rendered.set(
        action,
        entries.map(({ item, key }) => (key === "contextMenu.executeProcedure" ? { ...item, label: t("menuCustomization.executeProcedure") } : item)),
      );
      continue;
    } else if (action === "connectionState" && type === "nacos-namespace") {
      rendered.set(
        action,
        originals.map((item) => ({ ...item, label: t("menuCustomization.openNamespace") })),
      );
      continue;
    } else if (action === "refresh") {
      rendered.set(
        action,
        originals.map((item) => ({ ...item, label: t("menuCustomization.refreshObjects") })),
      );
      continue;
    } else if (action === "createGroup" && type === "connection-group") {
      rendered.set(
        action,
        originals.map((item) => ({ ...item, label: t("tableVGroup.newSubgroup") })),
      );
      continue;
    } else if (action === "createGroup") {
      rendered.set(
        action,
        originals.map((item) => ({ ...item, label: objectLabel("createGroup", type === "database" || type === "schema" ? "group-tables" : type, item.label, t) })),
      );
      continue;
    } else if (action === "debug") {
      rendered.set(
        action,
        originals.map((item) => ({ ...item, label: t(type === "function" ? "menuCustomization.debugFunction" : "menuCustomization.debugProcedure") })),
      );
      continue;
    } else {
      rendered.set(action, originals);
      continue;
    }
    if (result) {
      if (result.children?.length) result.sidebarActionId = "menu.navigation." + action;
      rendered.set(action, [result]);
    }
  }
  const output: ContextMenuItem[] = [];
  for (const domain of Object.keys(MENU_DOMAINS) as MenuDomain[]) {
    const section = customizedMenuOrder(domain, profile)
      .filter((id) => !profile.hidden.includes(id))
      .flatMap((id) => rendered.get(id as MenuAction) ?? []);
    if (!section.length) continue;
    if (output.length) output.push({ label: "", separator: true });
    output.push(...section);
  }
  // Unclassified and plugin contributions remain usable at their original level.
  if (unknown.length) {
    if (output.length) output.push({ label: "", separator: true });
    output.push(...unknown);
  }
  return output;
}
