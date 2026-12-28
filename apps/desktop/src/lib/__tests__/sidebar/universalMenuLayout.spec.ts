import { createI18n } from "vue-i18n";
import { menuCustomizationZhCN } from "@/i18n/locales/menuCustomizationMessages";
import { describe, expect, it, vi } from "vitest";
import { buildUniversalNavigationMenu } from "@/lib/sidebar/universalMenuLayout";
import { emptyMenuCustomization, normalizeMenuCustomizationProfile } from "@/lib/sidebar/menuCustomization";
import { buildCustomizedSidebarMenu } from "@/lib/sidebar/customizedSidebarMenu";

const t = (key: string) => key;
describe("universal navigation layout", () => {
  it("applies one saved order separately within imported structure and copy groups", () => {
    const command = (id: string) => ({ sidebarActionId: id, label: id, action: vi.fn() });
    const query = command("contextMenu.newQuery");
    const edit = command("contextMenu.editObject");
    const source = command("contextMenu.viewSource");
    const rename = command("contextMenu.renameObject");
    const copyName = command("contextMenu.copyName");
    const copyTable = command("contextMenu.copyTable");
    const plugin = { label: "Plugin", menuOrigin: "plugin" as const, children: [edit, rename] };
    const items = [query, edit, source, rename, copyName, copyTable, plugin];
    const legacy = { table: { pinned: ["contextMenu.newQuery"], order: ["group.copy", "group.structure"], hidden: [] } };
    const order = { edit: ["copyObject", "rename", "copyInfo", "edit"] };
    const result = buildCustomizedSidebarMenu(items, "table", t, { legacy, order, hidden: [] });
    expect(result[0]).toBe(query);
    const groups = result.filter((item) => item.sidebarActionId?.startsWith("group."));
    expect(groups.map((item) => item.sidebarActionId)).toEqual(["group.copy", "group.structure"]);
    expect(groups[0]?.children).toEqual([copyTable, copyName]);
    expect(groups[1]?.children).toEqual([rename, source, edit]);
    expect(result.find((item) => item.menuOrigin === "plugin")?.children).toEqual([edit, rename]);
    const filtered = buildCustomizedSidebarMenu(items, "table", t, { legacy, order, hidden: ["edit", "copyInfo"] });
    expect(filtered.find((item) => item.sidebarActionId === "group.copy")?.children).toEqual([copyTable]);
    expect(filtered.find((item) => item.sidebarActionId === "group.structure")?.children).toEqual([source, rename]);
  });

  it("allows ordering and hiding aliases independently of the default database and schema", () => {
    const alias = { sidebarActionId: "contextMenu.setSidebarAlias", label: "Alias", action: vi.fn() };
    const setDefault = { sidebarActionId: "contextMenu.setDefaultSchema", label: "Default", action: vi.fn() };
    const profile = normalizeMenuCustomizationProfile({ order: { organize: ["setSidebarAlias", "defaultObject"] } }, "navigation");
    expect(buildCustomizedSidebarMenu([setDefault, alias], "schema", t, profile)).toEqual([alias, setDefault]);
    const hidden = normalizeMenuCustomizationProfile({ ...profile, hidden: ["setSidebarAlias"] }, "navigation");
    expect(buildCustomizedSidebarMenu([setDefault, alias], "database", t, hidden)).toEqual([setDefault]);
    expect(buildCustomizedSidebarMenu([{ ...alias, children: [alias] }], "relational-scope", t, hidden)).toEqual([]);
  });

  it("reorders alias actions inside imported groups without moving pinned actions", () => {
    const query = { sidebarActionId: "contextMenu.newQuery", label: "Query", action: vi.fn() };
    const alias = { sidebarActionId: "contextMenu.setSidebarAlias", label: "Alias", action: vi.fn() };
    const setDefault = { sidebarActionId: "contextMenu.setDefaultSchema", label: "Default", action: vi.fn() };
    const legacy = { schema: { pinned: ["contextMenu.newQuery"], order: ["group.organize"], hidden: [] } };
    const order = { organize: ["defaultObject", "setSidebarAlias"] };
    const items = [query, alias, setDefault];
    const result = buildCustomizedSidebarMenu(items, "schema", t, { legacy, order, hidden: [] });
    expect(result[0]).toBe(query);
    expect(result.find((item) => item.sidebarActionId === "group.organize")?.children?.map((item) => item.action)).toEqual([setDefault.action, alias.action]);
    const hidden = buildCustomizedSidebarMenu(items, "schema", t, { legacy, order, hidden: ["setSidebarAlias"] });
    expect(hidden.find((item) => item.sidebarActionId === "group.organize")?.children?.map((item) => item.action)).toEqual([setDefault.action]);
  });

  it.each([
    ["contextMenu.exportObjectDdl", "transfer"],
    ["oracleSecurity.tableGrants", "view"],
    ["tree.aggregateFunctions", "view"],
    ["contextMenu.viewPostgresRowLevelSecurity", "view"],
  ] as const)("applies existing visibility preferences to %s", (id, group) => {
    const profile = emptyMenuCustomization().navigation;
    const items = [{ sidebarActionId: id, label: id, action: vi.fn() }];
    expect(buildUniversalNavigationMenu(items, "table", t, profile)).toHaveLength(1);
    profile.hidden = [group];
    expect(buildUniversalNavigationMenu(items, "table", t, profile)).toEqual([]);
  });
  it("keeps function execution named, ordered before debugging and controlled by execution visibility", () => {
    const execute = vi.fn();
    const debug = vi.fn();
    const items = [
      { sidebarActionId: "plDebug.start.title", label: "Debug", action: debug },
      { sidebarActionId: "routineExecution.functionTitle", label: "Execute Function", action: execute },
    ];
    const profile = emptyMenuCustomization().navigation;
    const result = buildUniversalNavigationMenu(items, "function", t, profile);
    expect(result.map((item) => item.label)).toEqual(["Execute Function", "menuCustomization.debugFunction"]);
    expect(result[0]?.action).toBe(execute);
    expect(result[1]?.action).toBe(debug);
    profile.hidden = ["execute"];
    expect(buildUniversalNavigationMenu(items, "function", t, profile).map((item) => item.label)).toEqual(["menuCustomization.debugFunction"]);
  });
  it("preserves the translated unavailable-parent reason rather than renaming it", () => {
    const i18n = createI18n({ legacy: false, locale: "zh-CN", missingWarn: false, messages: { "zh-CN": { menuCustomization: menuCustomizationZhCN } } });
    const reason = "父对象不可用，无法读取索引详情";
    const result = buildUniversalNavigationMenu([{ sidebarActionId: "schemaIndex.parentUnavailable", label: reason, disabled: true }], "index", (key) => i18n.global.t(key), emptyMenuCustomization().navigation);
    expect(result[0]?.label).toBe(reason);
    expect(result[0]?.disabled).toBe(true);
  });
  it.each([
    ["nacos-namespace", "nacos.editNamespace", "编辑命名空间"],
    ["redis-db", "redis.setDatabaseAlias", "设置数据库别名"],
  ] as const)("keeps the independent %s edit action directly usable", (type, id, label) => {
    const action = vi.fn();
    const result = buildUniversalNavigationMenu([{ sidebarActionId: id, label, action }], type, t, emptyMenuCustomization().navigation);
    expect(result[0]?.children).toBeUndefined();
    expect(result[0]?.action).toBe(action);
    expect(result[0]?.label).toBe(label);
  });
  it.each(["contextMenu.dropColumn", "contextMenu.dropForeignKey", "contextMenu.dropTrigger", "contextMenu.dropIndex", "contextMenu.dropProcedure", "contextMenu.dropFunction", "contextMenu.dropObject"])("hides %s through the shared delete preference even with a batch label", (id) => {
    const profile = emptyMenuCustomization().navigation;
    profile.hidden = ["delete"];
    expect(buildUniversalNavigationMenu([{ sidebarActionId: id, label: "Delete 3 selected objects", action: vi.fn() }], id.endsWith("Column") ? "column" : "fkey", t, profile)).toEqual([]);
  });
  it("keeps exact trigger parent navigation inside its viewing submenu", () => {
    const parent = vi.fn();
    const result = buildUniversalNavigationMenu(
      [
        { sidebarActionId: "contextMenu.viewSource", label: "Source", action: vi.fn() },
        { sidebarActionId: "contextMenu.viewTriggerParent", label: "View · Owner.Table", action: parent },
      ],
      "trigger",
      t,
      emptyMenuCustomization().navigation,
    );
    expect(result[0]?.children?.[1]?.action).toBe(parent);
    expect(result[0]?.children?.[0]?.label).toBe("Source");
  });
  it("retains a create-and-move submenu even when no local group exists", () => {
    const move = vi.fn();
    const result = buildUniversalNavigationMenu([{ sidebarActionId: "connectionGroup.moveToNewGroup", label: "Move to new group", action: move }], "connection", t, emptyMenuCustomization().navigation);
    expect(result[0]?.sidebarActionId).toBe("menu.navigation.moveGroup");
    expect(result[0]?.executeFirstChild).toBe(false);
    expect(result[0]?.children?.[0]?.label).toBe("menuCustomization.createGroupAndMove");
    expect(result[0]?.children?.[0]?.action).toBe(move);
  });
  it("keeps a stable view container and a separate page-specific locate action", () => {
    const locate = vi.fn();
    const result = buildUniversalNavigationMenu(
      [
        { sidebarActionId: "contextMenu.viewData", label: "Data", action: vi.fn() },
        { sidebarActionId: "contextMenu.viewDdl", label: "DDL", action: vi.fn() },
        { sidebarActionId: "sidebar.locateActiveTab", label: "Locate", action: locate },
      ],
      "table",
      t,
      emptyMenuCustomization().navigation,
    );
    expect(result[0]?.sidebarActionId).toBe("menu.navigation.view");
    expect(result[0]?.children?.map((item) => item.label)).toEqual(["Data", "DDL"]);
    expect(result[1]?.action).toBe(locate);
  });
  it("never interprets or retires a plugin action by its built-in-looking label", () => {
    const run = vi.fn();
    const plugin = { label: "Plugin settings", menuOrigin: "plugin" as const, action: run };
    const translator = (key: string) => (key === "contextMenu.changeOpenMode" ? "Plugin settings" : key);
    const profile = emptyMenuCustomization().navigation;
    profile.hidden = ["tools"];
    expect(buildUniversalNavigationMenu([plugin], "connection", translator, profile)).toEqual([plugin]);
  });
  it("makes connection creation the fixed default while schema creation follows navigation", () => {
    const connect = vi.fn(),
      table = vi.fn(),
      schema = vi.fn();
    const items = [
      { sidebarActionId: "contextMenu.createTable", label: "Table", action: table },
      { sidebarActionId: "toolbar.newConnection", label: "Connection", action: connect },
      { sidebarActionId: "contextMenu.createSchema", label: "Schema", action: schema },
    ];
    const result = buildUniversalNavigationMenu(items, "connection", t, emptyMenuCustomization().navigation);
    expect(result[0]?.executeFirstChild).toBe(true);
    expect(result[0]?.children?.map((item) => item.label)).toEqual(["Connection", "Schema", "Table"]);
    result[0]?.children?.[0]?.action?.();
    expect(connect).toHaveBeenCalledTimes(1);
    expect(table).not.toHaveBeenCalled();
    expect(schema).not.toHaveBeenCalled();
  });
  it("keeps database deletion a classification rather than defaulting to dropping all tables", () => {
    const result = buildUniversalNavigationMenu(
      [
        { sidebarActionId: "databaseDrop.menu", label: "Drop all tables", action: vi.fn() },
        { sidebarActionId: "contextMenu.dropDatabase", label: "Drop database", action: vi.fn() },
      ],
      "database",
      t,
      emptyMenuCustomization().navigation,
    );
    expect(result[0]?.executeFirstChild).toBe(false);
    expect(result[0]?.children?.[0]?.label).toBe("Drop database");
  });

  it("keeps MongoDB's single database deletion command at the top level", () => {
    const dropDatabase = { sidebarActionId: "contextMenu.dropDatabase", label: "Drop database", action: vi.fn(), variant: "destructive" as const };
    expect(buildUniversalNavigationMenu([dropDatabase], "mongo-db", t, emptyMenuCustomization().navigation)).toEqual([dropDatabase]);
  });

  it("honors view clipboard preferences even when a source menu puts the action in More", () => {
    const copyView = { sidebarActionId: "contextMenu.copyView", label: "Copy view", action: vi.fn() };
    const pasteView = { sidebarActionId: "contextMenu.pasteView", label: "Paste view", action: vi.fn() };
    const more = { sidebarActionId: "common.more", label: "More", children: [pasteView, copyView] };
    const profile = emptyMenuCustomization().navigation;
    expect(buildUniversalNavigationMenu([more], "view", t, profile)).toEqual([copyView, pasteView]);
    profile.hidden = ["copyObject"];
    expect(buildUniversalNavigationMenu([more], "view", t, profile)).toEqual([pasteView]);
    profile.hidden = ["pasteObject"];
    expect(buildUniversalNavigationMenu([more], "view", t, profile)).toEqual([copyView]);
  });

  it("keeps full menus intact until the user customizes the profile", () => {
    const query = { sidebarActionId: "contextMenu.newQuery", label: "Query", action: vi.fn() };
    const view = { sidebarActionId: "contextMenu.viewData", label: "Data", action: vi.fn() };
    const items = [query, { label: "", separator: true }, view];
    expect(buildCustomizedSidebarMenu(items, "table", t, { fullLayout: true, hidden: [], order: {} })).toEqual(items);
    expect(buildCustomizedSidebarMenu(items, "table", t, { fullLayout: true, hidden: ["view"], order: {} })).not.toContain(view);
  });

  it("reorders only matching legacy slots and hides raw submenu commands before grouping", () => {
    const exportData = { sidebarActionId: "contextMenu.exportData", label: "Export", action: vi.fn() };
    const query = { sidebarActionId: "contextMenu.newQuery", label: "Query", action: vi.fn() };
    const data = { sidebarActionId: "contextMenu.viewData", label: "Data", action: vi.fn() };
    const edit = { sidebarActionId: "contextMenu.editStructure", label: "Edit", action: vi.fn() };
    const more = { sidebarActionId: "common.more", label: "More", children: [{ sidebarActionId: "contextMenu.importData", label: "Import", children: [{ label: "CSV", action: vi.fn() }] }] };
    const items = [query, data, edit, exportData, more];
    const legacy = { table: { pinned: ["contextMenu.exportData"], order: ["contextMenu.exportData", "contextMenu.newQuery", "contextMenu.viewData", "contextMenu.editStructure"], hidden: [] } };
    const ordered = buildCustomizedSidebarMenu(items, "table", t, { legacy, hidden: [], order: { view: ["view", "query"] } });
    expect(ordered.slice(0, 4)).toEqual([exportData, data, query, edit]);
    const hidden = buildCustomizedSidebarMenu(items, "table", t, { legacy, hidden: ["transfer"], order: {} });
    expect(hidden).toEqual([query, data, edit]);
  });

  it("uses one hidden semantic entry for tables and views", () => {
    const profile = emptyMenuCustomization().navigation;
    profile.hidden = ["view"];
    for (const type of ["table", "view"] as const) {
      const result = buildUniversalNavigationMenu([{ sidebarActionId: "contextMenu.viewData", label: "Data", action: vi.fn() }], type, t, profile);
      expect(result).toEqual([]);
    }
  });
  it("keeps the original default callback and does not replace a disabled default", () => {
    const query = vi.fn(),
      all = vi.fn();
    const result = buildUniversalNavigationMenu(
      [
        { sidebarActionId: "contextMenu.newQuery", label: "Query", action: query, disabled: true },
        { sidebarActionId: "savedSql.openDefaultQuery", label: "Saved", action: all },
      ],
      "table",
      t,
      emptyMenuCustomization().navigation,
    );
    expect(result[0]?.executeFirstChild).toBe(true);
    expect(result[0]?.children?.[0]?.action).toBe(query);
    expect(result[0]?.children?.[0]?.disabled).toBe(true);
    expect((result[0]!.disabled as () => boolean)()).toBe(false);
    expect(query).not.toHaveBeenCalled();
    expect(all).not.toHaveBeenCalled();
  });
  it("preserves unclassified contributions and does not flatten their children", () => {
    const item = { label: "Plugin", children: [{ label: "Child", action: vi.fn() }] };
    expect(buildUniversalNavigationMenu([item], "table", t, emptyMenuCustomization().navigation)).toEqual([item]);
  });
  it("keeps MySQL maintenance commands reachable alongside the other table tools", () => {
    const check = vi.fn();
    const result = buildUniversalNavigationMenu(
      [
        { sidebarActionId: "dataCompare.title", label: "Compare data", action: vi.fn() },
        { sidebarActionId: "contextMenu.mysqlTableMaintenance", label: "Maintenance", children: [{ label: "Check table", action: check }] },
      ],
      "table",
      t,
      emptyMenuCustomization().navigation,
    );
    const action = result.find((item) => item.sidebarActionId === "menu.navigation.tools")?.children?.find((item) => item.label === "Maintenance · Check table");
    expect(action?.action).toBe(check);
  });
  it("retains state and targets while removing only explicitly retired entries", () => {
    const rename = vi.fn();
    const result = buildUniversalNavigationMenu(
      [
        { sidebarActionId: "contextMenu.renameObject", label: "Rename", action: rename, disabled: true },
        { sidebarActionId: "contextMenu.changeOpenMode", label: "Settings", action: vi.fn() },
      ],
      "procedure",
      t,
      emptyMenuCustomization().navigation,
    );
    expect(result).toHaveLength(1);
    expect(result[0]?.action).toBe(rename);
    expect(result[0]?.disabled).toBe(true);
  });
});
