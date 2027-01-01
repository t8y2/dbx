// @vitest-environment happy-dom

import { createApp, h, nextTick, reactive, ref, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createI18n } from "vue-i18n";

const apiMocks = vi.hoisted(() => ({
  listObjectStatistics: vi.fn(),
  getColumns: vi.fn(),
  listIndexes: vi.fn(),
  getTableComment: vi.fn(),
  getTableDdl: vi.fn(),
}));

vi.mock("@/lib/backend/api", () => apiMocks);

const sqlHighlighterRef = ref<((sql: string) => string) | undefined>((sql: string) => `<span class="hl">${sql}</span>`);
vi.mock("@/composables/useSqlHighlighter", () => ({
  useSqlHighlighter: () => ({
    sqlHighlighter: sqlHighlighterRef,
    highlight: (sql: string) => sqlHighlighterRef.value?.(sql) ?? sql,
  }),
}));

import NavicatRightInspector from "../NavicatRightInspector.vue";
import DataGridColumnHeader from "@/components/grid/DataGridColumnHeader.vue";
import { useUiShell } from "@/composables/useUiShell";
import zhCN from "@/i18n/locales/zh-CN";
import en from "@/i18n/locales/en";

const mountedApps: Array<{ app: App; host: HTMLElement }> = [];

async function flushPromises() {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 15));
  await nextTick();
}

function createTestI18n(locale: "zh-CN" | "en" = "zh-CN") {
  return createI18n({
    legacy: false,
    locale,
    messages: { "zh-CN": zhCN, en },
  });
}

function mountInspector(propsFactory: () => Record<string, unknown>, locale: "zh-CN" | "en" = "zh-CN") {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const app = createApp({
    render() {
      return h(NavicatRightInspector, propsFactory());
    },
  });
  app.use(createTestI18n(locale));
  app.mount(host);
  mountedApps.push({ app, host });
  return host;
}

function mountHeader(propsFactory: () => Record<string, unknown>) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const app = createApp({
    render() {
      return h(DataGridColumnHeader, {
        actualColumnIndex: 0,
        visibleColumnIndex: 0,
        name: "id",
        copyColumnNameLabel: "Copy",
        columnNameLabel: "Column",
        columnTypeLabel: "Type",
        columnCommentLabel: "Comment",
        columnSourceLabel: "Source",
        columnIndexLabel: "Index",
        columnPrimaryIndexLabel: "PK",
        columnUniqueIndexLabel: "Unique",
        columnRegularIndexLabel: "Regular",
        ...propsFactory(),
      });
    },
  });
  app.mount(host);
  mountedApps.push({ app, host });
  return host;
}

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  apiMocks.listObjectStatistics.mockResolvedValue([]);
  apiMocks.getColumns.mockResolvedValue([]);
  apiMocks.listIndexes.mockResolvedValue([]);
  apiMocks.getTableComment.mockResolvedValue("设备附件（照片/扫描件）");
  apiMocks.getTableDdl.mockResolvedValue(
    "CREATE TABLE `equip_ledger_attachment` (\n" +
      "  `id` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci NOT NULL COMMENT '主键',\n" +
      "  `equipment_id` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci NOT NULL COMMENT '设备id',\n" +
      "  PRIMARY KEY (`id`)\n" +
      ") ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;",
  );
  Object.defineProperty(window, "innerWidth", { value: 1440, writable: true, configurable: true });
});

afterEach(() => {
  for (const { app, host } of mountedApps.splice(0)) {
    app.unmount();
    host.remove();
  }
  document.body.innerHTML = "";
  const { setUiShell } = useUiShell();
  setUiShell("navicat");
});

describe("NavicatRightInspector resize & formatted DDL", () => {
  it("supports dragging the left resizer handle with clamping, persistence, and double-click reset", async () => {
    const host = mountInspector(() => ({}));
    await nextTick();
    const aside = host.querySelector<HTMLElement>("[data-navicat-right-inspector]");
    const resizer = host.querySelector<HTMLElement>("[data-navicat-inspector-resizer]");
    expect(aside?.style.width).toBe("280px");
    expect(resizer).not.toBeNull();

    // Drag left by 160px -> width increases from 280px to 440px
    resizer!.dispatchEvent(new PointerEvent("pointerdown", { button: 0, clientX: 1160, bubbles: true }));
    window.dispatchEvent(new PointerEvent("pointermove", { clientX: 1000 }));
    await nextTick();
    expect(aside?.style.width).toBe("440px");
    window.dispatchEvent(new PointerEvent("pointerup", {}));
    expect(localStorage.getItem("dbx-navicat-right-inspector-width")).toBe("440");

    // Drag way past max -> clamped to 680px
    resizer!.dispatchEvent(new PointerEvent("pointerdown", { button: 0, clientX: 1000, bubbles: true }));
    window.dispatchEvent(new PointerEvent("pointermove", { clientX: 100 }));
    await nextTick();
    expect(aside?.style.width).toBe("680px");
    window.dispatchEvent(new PointerEvent("pointerup", {}));

    // Double-click resets back to default 280px
    resizer!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    await nextTick();
    expect(aside?.style.width).toBe("280px");
    expect(localStorage.getItem("dbx-navicat-right-inspector-width")).toBe("280");
  });

  it("renders syntax-highlighted formatted DDL, supports Compact & Wrap toggles, and invalidates stale DDL on table switch", async () => {
    const state = reactive({
      activeTab: {
        id: "tab-1",
        mode: "data",
        connectionId: "conn-1",
        database: "jincheng",
        schema: "",
        tableMeta: { tableName: "equip_ledger_attachment" },
      },
      activeConnection: {
        id: "conn-1",
        name: "MySQL_8bxe",
        db_type: "mysql",
        host: "127.0.0.1",
        port: 13306,
      },
    });
    const host = mountInspector(() => ({
      activeTab: state.activeTab,
      activeConnection: state.activeConnection,
    }));
    await flushPromises();

    // Switch to DDL tab
    const ddlTabBtn = [...host.querySelectorAll("button")].find((btn) => btn.textContent?.trim() === "DDL");
    expect(ddlTabBtn).toBeDefined();
    ddlTabBtn!.click();
    await flushPromises();

    const codeRoot = host.querySelector<HTMLElement>("[data-navicat-ddl-code]");
    expect(codeRoot).not.toBeNull();
    expect(codeRoot!.querySelectorAll("code").length).toBeGreaterThanOrEqual(4);
    expect(codeRoot!.innerHTML).toContain('<span class="hl">');
    expect(codeRoot!.textContent).toMatch(/CHARACTER SET utf8mb4/i);

    // Toggle Compact -> strips verbose inline CHARACTER SET / COLLATE noise on MySQL
    const compactBtn = [...host.querySelectorAll("button")].find((btn) => btn.textContent?.includes("精简"));
    expect(compactBtn).toBeDefined();
    compactBtn!.click();
    await flushPromises();
    expect(codeRoot!.textContent).not.toMatch(/CHARACTER SET utf8mb4/i);
    expect(codeRoot!.textContent).toContain("主键");

    // Toggle Word Wrap -> switches code class from whitespace-pre to whitespace-pre-wrap
    const wrapBtn = [...host.querySelectorAll("button")].find((btn) => btn.getAttribute("title")?.includes("自动换行"));
    expect(wrapBtn).toBeDefined();
    expect(codeRoot!.querySelector("code")?.className).toContain("whitespace-pre");
    wrapBtn!.click();
    await nextTick();
    expect(codeRoot!.querySelector("code")?.className).toContain("whitespace-pre-wrap");

    // Switch back to Info tab, then switch to another table, then open DDL -> must fetch new table DDL, never stale!
    const infoTabBtn = [...host.querySelectorAll("button")].find((btn) => btn.textContent?.trim() === "信息");
    infoTabBtn!.click();
    await nextTick();

    apiMocks.getTableDdl.mockResolvedValueOnce("CREATE TABLE `dev_config` (`id` BIGINT NOT NULL);");
    state.activeTab = {
      id: "tab-2",
      mode: "data",
      connectionId: "conn-1",
      database: "jincheng",
      schema: "",
      tableMeta: { tableName: "dev_config" },
    };
    await flushPromises();

    const ddlTabBtn2 = [...host.querySelectorAll("button")].find((btn) => btn.textContent?.trim() === "DDL");
    ddlTabBtn2!.click();
    await flushPromises();
    expect(host.querySelector("[data-navicat-ddl-code]")?.textContent).toContain("dev_config");
    expect(host.querySelector("[data-navicat-ddl-code]")?.textContent).not.toContain("equip_ledger_attachment");
  });

  it("defers metadata fetches while collapsed and loads lazily when expanded", async () => {
    localStorage.setItem("dbx-navicat-right-inspector-collapsed", "1");
    const host = mountInspector(() => ({
      activeTab: {
        id: "tab-lazy",
        mode: "data",
        connectionId: "conn-1",
        database: "jincheng",
        schema: "",
        tableMeta: { tableName: "equip_ledger_attachment" },
      },
      activeConnection: {
        id: "conn-1",
        name: "MySQL_8bxe",
        db_type: "mysql",
        host: "127.0.0.1",
        port: 13306,
      },
    }));
    await flushPromises();

    expect(apiMocks.listObjectStatistics).not.toHaveBeenCalled();
    expect(apiMocks.getColumns).not.toHaveBeenCalled();
    expect(apiMocks.listIndexes).not.toHaveBeenCalled();
    expect(apiMocks.getTableComment).not.toHaveBeenCalled();
    expect(apiMocks.getTableDdl).not.toHaveBeenCalled();

    // Expanding inspector triggers metadata fetch once
    const expandBtn = host.querySelector<HTMLButtonElement>('button[title="展开信息面板"]');
    expect(expandBtn).not.toBeNull();
    expandBtn!.click();
    await flushPromises();

    expect(apiMocks.listObjectStatistics).toHaveBeenCalledTimes(1);
    expect(apiMocks.getColumns).toHaveBeenCalledTimes(1);
    expect(apiMocks.listIndexes).toHaveBeenCalledTimes(1);
    expect(apiMocks.getTableComment).toHaveBeenCalledTimes(1);
    expect(apiMocks.getTableDdl).not.toHaveBeenCalled();
  });

  it("redacts credentials from URL-style connection hosts in Info view", async () => {
    const host = mountInspector(() => ({
      activeConnection: {
        id: "conn-url",
        name: "Prod PG",
        db_type: "postgres",
        host: "postgresql://alice:super-secret@db.internal:5432/prod?password=leak",
        port: 5432,
      },
    }));
    await nextTick();
    const text = host.textContent ?? "";
    expect(text).toContain("db.internal");
    expect(text).not.toContain("super-secret");
    expect(text).not.toContain("leak");
    expect(text).not.toContain("alice");
  });
});

describe("DataGridColumnHeader Navicat inline Chinese comment", () => {
  it("displays column type and Chinese comment inline on one truncated line in Navicat shell when header comments are enabled", async () => {
    const { setUiShell } = useUiShell();
    setUiShell("navicat");
    const host = mountHeader(() => ({
      columnType: "varchar(20)",
      columnComment: "主键标识超长中文注释用于测试自动收起",
      tooltipColumnComment: "主键标识超长中文注释用于测试自动收起",
      showTypeLine: true,
      showCommentLine: true,
    }));
    await nextTick();

    const typeLine = host.querySelector<HTMLElement>("[data-grid-header-type-line]");
    const commentLine = host.querySelector<HTMLElement>("[data-grid-header-comment-line]");
    expect(typeLine?.textContent).toBe("varchar(20)");
    expect(commentLine?.textContent).toBe("主键标识超长中文注释用于测试自动收起");
    expect(commentLine?.className).toContain("truncate");
    expect(commentLine?.getAttribute("title")).toBe("主键标识超长中文注释用于测试自动收起");
    // Both share the compact single flex row in Navicat shell
    expect(typeLine?.parentElement).toBe(commentLine?.parentElement);
    expect(typeLine?.parentElement?.className).toContain("flex");
  });

  it("respects showCommentLine=false even in Navicat shell", async () => {
    const { setUiShell } = useUiShell();
    setUiShell("navicat");
    const host = mountHeader(() => ({
      columnType: "varchar(20)",
      columnComment: "",
      tooltipColumnComment: "主键",
      showTypeLine: true,
      showCommentLine: false,
    }));
    await nextTick();

    const typeLine = host.querySelector<HTMLElement>("[data-grid-header-type-line]");
    const commentLine = host.querySelector<HTMLElement>("[data-grid-header-comment-line]");
    expect(typeLine?.textContent).toBe("varchar(20)");
    expect(commentLine).toBeNull();
  });

  it("keeps native DBX stacked behavior when switched back to DBX shell", async () => {
    const { setUiShell } = useUiShell();
    setUiShell("dbx");
    const host = mountHeader(() => ({
      columnType: "varchar(20)",
      columnComment: "主键",
      tooltipColumnComment: "主键",
      showTypeLine: true,
      showCommentLine: true,
    }));
    await nextTick();

    const typeLine = host.querySelector<HTMLElement>("[data-grid-header-type-line]");
    const commentLine = host.querySelector<HTMLElement>("[data-grid-header-comment-line]");
    expect(typeLine?.textContent).toBe("varchar(20)");
    expect(commentLine?.textContent).toBe("主键");
    expect(typeLine?.parentElement?.className).toContain("block");
  });
});
