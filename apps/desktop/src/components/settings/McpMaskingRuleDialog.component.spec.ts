// @vitest-environment happy-dom
import { createApp, h, nextTick, ref } from "vue";
import { createI18n } from "vue-i18n";
import { describe, expect, it, vi } from "vitest";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import * as api from "@/lib/backend/api";
import type en from "@/i18n/locales/en";
import zhCNRaw from "@/i18n/locales/zh-CN";
import { normalizeDataMaskingPolicy, type DataMaskingPolicy, type McpCustomMaskingRule } from "@/lib/mcp/mcpMasking";
import { DEFAULT_MCP_GLOBAL_POLICY } from "@/stores/settingsStore";
import DataMaskingStatusStrip from "./DataMaskingStatusStrip.vue";
import McpDataMaskingPanel from "./McpDataMaskingPanel.vue";
import McpMaskingPlayground from "./McpMaskingPlayground.vue";
import McpMaskingRuleDialog from "./McpMaskingRuleDialog.vue";
import McpMaskingScopePicker from "./McpMaskingScopePicker.vue";

const zhCN = zhCNRaw as unknown as typeof en;

describe("McpMaskingRuleDialog nested layer stacking & draggable controls", () => {
  it("stacks above parent Settings Dialog in useDialogLayerOrder so both Match Mode and Action Select menus render on top and remain interactive", async () => {
    const parentOpen = ref(true);
    const ruleDialogOpen = ref(true);
    const savedRules: McpCustomMaskingRule[] = [];

    const host = document.createElement("div");
    document.body.append(host);
    const i18n = createI18n({ legacy: false, locale: "zh-CN", messages: { "zh-CN": zhCN } });

    const app = createApp({
      render: () =>
        h(Dialog, { open: parentOpen.value }, () =>
          h(DialogContent, { "data-parent-settings-dialog": "" }, () => [
            h(DialogTitle, null, () => "Settings"),
            h(McpMaskingRuleDialog, {
              open: ruleDialogOpen.value,
              mode: "create",
              visibleConnections: [],
              "onUpdate:open": (val: boolean) => {
                ruleDialogOpen.value = val;
              },
              onSave: (rule: McpCustomMaskingRule) => {
                savedRules.push(rule);
              },
            }),
          ]),
        ),
    });
    app.use(i18n);

    try {
      app.mount(host);
      await nextTick();
      await nextTick();

      const parentPositioner = document.querySelector<HTMLElement>("[data-parent-settings-dialog]")?.closest<HTMLElement>("[data-slot='dialog-positioner']");
      const ruleDialog = document.querySelector<HTMLElement>("[data-mcp-masking-rule-dialog]");
      const rulePositioner = ruleDialog?.closest<HTMLElement>("[data-slot='dialog-positioner']");
      expect(parentPositioner).toBeTruthy();
      expect(ruleDialog).toBeTruthy();
      expect(rulePositioner).toBeTruthy();

      const parentZ = Number.parseInt(parentPositioner!.style.zIndex, 10);
      const ruleZ = Number.parseInt(rulePositioner!.style.zIndex, 10);
      const floatingZ = Number.parseInt(document.documentElement.style.getPropertyValue("--dbx-floating-layer-z-index"), 10);

      // Parent dialog = 51, Rule dialog = 52, Floating Select/Popover layer = 53 (> Rule dialog!)
      expect(ruleZ).toBeGreaterThan(parentZ);
      expect(floatingZ).toBeGreaterThan(ruleZ);

      // 1. Open Match Mode Select (#1 in user report) and verify its portal wrapper is tagged as floating layer above ruleZ
      const matchTrigger = document.querySelector<HTMLButtonElement>("[data-mcp-masking-rule-match-mode]")!;
      expect(matchTrigger).toBeTruthy();
      matchTrigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
      matchTrigger.click();
      await nextTick();
      await nextTick();

      const openSelectContent = document.querySelector<HTMLElement>("[data-slot='select-content'][data-state='open']");
      expect(openSelectContent).toBeTruthy();
      const popperWrapper = openSelectContent!.closest<HTMLElement>("[data-dbx-floating-layer]");
      expect(popperWrapper).toBeTruthy();
      const regexOption = [...openSelectContent!.querySelectorAll<HTMLElement>("[role='option']")].find((el) => el.textContent?.includes(zhCN.settings.mcpMasking.matchModeColumnRegex));
      expect(regexOption).toBeTruthy();
      regexOption!.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerType: "mouse" }));
      regexOption!.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0, pointerType: "mouse" }));
      regexOption!.click();
      await nextTick();
      await nextTick();
      expect(document.querySelector("[data-slot='select-content'][data-state='open']")).toBeNull();

      // 2. Open Action Type Select (#2 in user report) and select "移除该列"
      const actionTrigger = document.querySelector<HTMLButtonElement>("[data-mcp-masking-rule-action-type]")!;
      expect(actionTrigger).toBeTruthy();
      actionTrigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
      actionTrigger.click();
      await nextTick();
      await nextTick();

      const actionSelectContent = document.querySelector<HTMLElement>("[data-slot='select-content'][data-state='open']");
      expect(actionSelectContent).toBeTruthy();
      expect(actionSelectContent!.closest<HTMLElement>("[data-dbx-floating-layer]")).toBeTruthy();
      const removeOption = [...actionSelectContent!.querySelectorAll<HTMLElement>("[role='option']")].find((el) => el.textContent?.includes(zhCN.settings.mcpMasking.actionRemoveColumn));
      expect(removeOption).toBeTruthy();
      removeOption!.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerType: "mouse" }));
      removeOption!.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0, pointerType: "mouse" }));
      removeOption!.click();
      await nextTick();
      await nextTick();
      expect(document.querySelector("[data-slot='select-content'][data-state='open']")).toBeNull();

      // 3. Drag header and verify transform updates cleanly
      const header = document.querySelector<HTMLElement>("[data-mcp-masking-rule-dialog-header]")!;
      expect(ruleDialog!.style.transform).toBe("");
      header.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 1, clientX: 300, clientY: 200 }));
      header.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: 1, clientX: 360, clientY: 240 }));
      header.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1, clientX: 360, clientY: 240 }));
      await nextTick();
      expect(ruleDialog!.style.transform).toContain("translate(");

      // 4. Fill pattern and submit
      const patternInput = document.querySelector<HTMLInputElement>("[data-mcp-masking-rule-pattern]")!;
      patternInput.value = "^salary_.*$";
      patternInput.dispatchEvent(new Event("input", { bubbles: true }));
      await nextTick();

      const submitBtn = document.querySelector<HTMLButtonElement>("[data-mcp-masking-rule-submit]")!;
      expect(submitBtn.disabled).toBe(false);
      submitBtn.click();
      await nextTick();

      expect(savedRules).toHaveLength(1);
      expect(savedRules[0].matchMode).toBe("column_regex");
      expect(savedRules[0].action).toEqual({ type: "remove_column" });
    } finally {
      app.unmount();
      host.remove();
    }
  });

  it("mounts the full McpDataMaskingPanel & McpMaskingPlayground cleanly with built-in match hints and 4-column comparison table", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const i18n = createI18n({ legacy: false, locale: "zh-CN", messages: { "zh-CN": zhCN } });
    const masking = normalizeDataMaskingPolicy({ enabled: true });

    const app = createApp({
      render: () =>
        h(McpDataMaskingPanel, {
          masking,
          mcpPolicy: DEFAULT_MCP_GLOBAL_POLICY,
          layout: { groups: [], order: [{ type: "connection", id: "conn-1" }] },
          connections: [
            {
              id: "conn-1",
              name: "local-mysql",
              db_type: "mysql",
              host: "127.0.0.1",
              port: 3306,
              username: "root",
              password: "",
              database: "bb",
            },
          ],
        }),
    });
    app.use(i18n);

    try {
      app.mount(host);
      await nextTick();
      await nextTick();

      const panel = host.querySelector("[data-mcp-data-masking-panel]");
      expect(panel).toBeTruthy();
      const helpButtons = panel!.querySelectorAll("[data-mcp-masking-builtin-help] button[aria-label]");
      expect(helpButtons).toHaveLength(7);
      expect([...helpButtons].some((btn) => btn.getAttribute("aria-label")?.includes("user@domain"))).toBe(true);

      const compareHeaders = [...host.querySelectorAll("[data-mcp-masking-compare-table] thead th")].map((th) => th.textContent?.trim());
      expect(compareHeaders).toEqual(["返回列（物理源表.源列）", "数据库原始值", "命中规则", "AI 实际收到的结果"]);
      expect(host.querySelectorAll("[data-mcp-masking-compare-rule-cell]").length).toBeGreaterThan(0);
    } finally {
      app.unmount();
      host.remove();
    }
  });

  it("separates multi-table and field pills without ambiguous .col concatenation and reveals wrapped multi-name tooltips on hover", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const i18n = createI18n({ legacy: false, locale: "zh-CN", messages: { "zh-CN": zhCN } });
    const masking = normalizeDataMaskingPolicy({
      enabled: true,
      customRules: [
        {
          id: "long-fields",
          name: "身份证脱敏",
          enabled: true,
          scopeMode: "selected",
          scopes: [{ connectionId: "conn-1", databaseMode: "selected", databases: ["bb"] }],
          matchMode: "column_wildcard",
          pattern: "aaaaaaaaaaaaa,bbbbbbbbbbbbbbbbbbbb,ccccccccccccccc,dddddddddddddddddddddddddd,eeeeeeeeeeeeeeeeeeeeeeeeee",
          action: { type: "partial_mask", prefixKeep: 2, suffixKeep: 2, maskChar: "*" },
        },
        {
          id: "multi-tables",
          name: "abc",
          enabled: true,
          scopeMode: "selected",
          scopes: [{ connectionId: "conn-1", databaseMode: "selected", databases: ["bb"] }],
          tablePattern: "aaaaaaaaaaaaa,bbbbbbbbbbbbbbbbbbbb,ccccccccccccccc",
          matchMode: "column_wildcard",
          pattern: "abc*",
          action: { type: "partial_mask", prefixKeep: 2, suffixKeep: 2, maskChar: "*" },
        },
      ],
    });

    const app = createApp({
      render: () =>
        h(McpDataMaskingPanel, {
          masking,
          mcpPolicy: DEFAULT_MCP_GLOBAL_POLICY,
          layout: { groups: [], order: [{ type: "connection", id: "conn-1" }] },
          connections: [
            {
              id: "conn-1",
              name: "local-mysql-5.7",
              db_type: "mysql",
              host: "127.0.0.1",
              port: 3306,
              username: "root",
              password: "",
              database: "bb",
            },
          ],
        }),
    });
    app.use(i18n);

    try {
      app.mount(host);
      await nextTick();
      await nextTick();

      const row1 = host.querySelector<HTMLElement>('[data-mcp-masking-rule-row="custom:long-fields"]')!;
      const row2 = host.querySelector<HTMLElement>('[data-mcp-masking-rule-row="custom:multi-tables"]')!;
      expect(row1).toBeTruthy();
      expect(row2).toBeTruthy();

      // Row 1: no table pill, Field(5) pill + single-line inline remark
      expect(row1.querySelector("[data-mcp-masking-custom-table-pill]")).toBeNull();
      const row1FieldPill = row1.querySelector<HTMLElement>("[data-mcp-masking-custom-field-pill]")!;
      expect(row1FieldPill.textContent).toContain("字段(5)");
      expect(row1.querySelector("[data-mcp-masking-custom-rule-name]")?.textContent?.trim()).toBe("(身份证脱敏)");

      // Row 2: separate Table(3) pill and Field pill — never glues `.abc*` onto the 3rd table only
      const row2TablePill = row2.querySelector<HTMLElement>("[data-mcp-masking-custom-table-pill]")!;
      const row2FieldPill = row2.querySelector<HTMLElement>("[data-mcp-masking-custom-field-pill]")!;
      expect(row2TablePill.textContent).toContain("表(3)");
      expect(row2TablePill.textContent).toContain("aaaaaaaaaaaaa, bbbbbbbbbbbbbbbbbbbb, ccccccccccccccc");
      expect(row2FieldPill.textContent).toContain("字段");
      expect(row2FieldPill.textContent).toContain("abc*");
      expect(row2.textContent).not.toContain("ccccccccccccccc.abc*");

      // Hover Row 1 target -> floating popover tooltip renders all 5 long field names as wrapped chips
      const row1Target = row1.querySelector<HTMLElement>("[data-mcp-masking-custom-rule-target]")!;
      vi.spyOn(row1Target, "matches").mockImplementation((selector) => selector === ":hover");
      row1Target.parentElement!.dispatchEvent(new MouseEvent("mouseenter"));
      await new Promise((resolve) => setTimeout(resolve, 180));
      await nextTick();

      const tooltip = document.querySelector<HTMLElement>('[role="tooltip"] [data-mcp-masking-custom-rule-tooltip]');
      expect(tooltip).toBeTruthy();
      expect(tooltip!.textContent).toContain("身份证脱敏");
      expect(tooltip!.textContent).toContain("dddddddddddddddddddddddddd");
      expect(tooltip!.textContent).toContain("eeeeeeeeeeeeeeeeeeeeeeeeee");
      expect(tooltip!.querySelectorAll("code")).toHaveLength(5);
    } finally {
      vi.restoreAllMocks();
      app.unmount();
      host.remove();
    }
  });

  it("renders DataMaskingStatusStrip channel linkage, dual-channel toggles, and handles tenant_* wildcard exemption removal & capsule deactivation in Playground", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const i18n = createI18n({ legacy: false, locale: "zh-CN", messages: { "zh-CN": zhCN } });
    let navigated = 0;
    const maskingState = ref<DataMaskingPolicy>(
      normalizeDataMaskingPolicy({
        enabled: true,
        applyToMcp: true,
        applyToAiChat: true,
        exemptScopes: [{ connectionId: "conn-1", databaseMode: "selected", databases: ["tenant_*"] }],
        customRules: [
          {
            id: "tenant-memo",
            name: "租户备注",
            enabled: true,
            scopeMode: "selected",
            scopes: [{ connectionId: "conn-1", databaseMode: "selected", databases: ["tenant_*"] }],
            matchMode: "column_wildcard",
            pattern: "memo",
            action: { type: "fixed_replace", replacement: "[REDACTED]" },
          },
        ],
      }),
    );

    const app = createApp({
      render: () =>
        h("div", [
          h(DataMaskingStatusStrip, {
            masking: maskingState.value,
            channel: "ai_chat",
            onNavigate: () => {
              navigated += 1;
            },
          }),
          h(McpDataMaskingPanel, {
            masking: maskingState.value,
            mcpPolicy: DEFAULT_MCP_GLOBAL_POLICY,
            layout: { groups: [], order: [{ type: "connection", id: "conn-1" }] },
            connections: [
              {
                id: "conn-1",
                name: "prod-mysql",
                db_type: "mysql",
                host: "127.0.0.1",
                port: 3306,
                username: "root",
                password: "",
                database: "tenant_01",
              },
            ],
            "onUpdate:masking": (next: DataMaskingPolicy) => {
              maskingState.value = next;
            },
          }),
        ]),
    });
    app.use(i18n);

    try {
      app.mount(host);
      await nextTick();
      await nextTick();

      // 1. Status strip displays active dual-channel summary and navigates on click
      const strip = host.querySelector<HTMLElement>('[data-data-masking-status-strip="ai_chat"]')!;
      expect(strip).toBeTruthy();
      expect(strip.textContent).toContain("MCP");
      host.querySelector<HTMLButtonElement>("[data-data-masking-status-strip-goto]")!.click();
      expect(navigated).toBe(1);

      // 2. Playground target `tenant_01` matches wildcard exemption `tenant_*`; clicking "移除此免脱敏例外" removes `tenant_*`!
      expect(maskingState.value.exemptScopes).toHaveLength(1);
      const removeExemptBtn = [...host.querySelectorAll<HTMLButtonElement>("[data-mcp-masking-playground] button")].find((btn) => btn.textContent?.includes(zhCN.settings.mcpMasking.playgroundRemoveExemption));
      expect(removeExemptBtn).toBeTruthy();
      removeExemptBtn!.click();
      await nextTick();
      expect(maskingState.value.exemptScopes).toEqual([]);

      // 3. Deactivating `tenant_*` targeted rule on `tenant_01` keeps its capsule visible in consoleCapsules so user can re-enable in place!
      const capsuleToggle = host.querySelector<HTMLButtonElement>('[data-mcp-masking-capsule-toggle="custom:tenant-memo"]')!;
      expect(capsuleToggle).toBeTruthy();
      capsuleToggle.click();
      await nextTick();
      expect(maskingState.value.customRules[0].enabled).toBe(false);
      const capsuleToggleAfterOff = host.querySelector<HTMLButtonElement>('[data-mcp-masking-capsule-toggle="custom:tenant-memo"]');
      expect(capsuleToggleAfterOff).toBeTruthy();
      capsuleToggleAfterOff!.click();
      await nextTick();
      expect(maskingState.value.customRules[0].enabled).toBe(true);
    } finally {
      app.unmount();
      host.remove();
    }
  });

  it("preserves all comma-separated manual databases added in one submission in McpMaskingScopePicker", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const i18n = createI18n({ legacy: false, locale: "zh-CN", messages: { "zh-CN": zhCN } });
    const scopes = ref<DataMaskingPolicy["exemptScopes"]>([]);

    const app = createApp({
      render: () =>
        h(McpMaskingScopePicker, {
          modelValue: scopes.value,
          visibleConnections: [
            {
              connection: {
                id: "conn-1",
                name: "prod-mysql",
                db_type: "mysql",
                host: "127.0.0.1",
                port: 3306,
                username: "root",
                password: "",
                database: "shop",
              },
              groupPath: "",
              mcpVisible: true,
              databaseScope: "all",
              allowedDatabases: [],
            },
          ],
          "onUpdate:modelValue": (next: DataMaskingPolicy["exemptScopes"]) => {
            scopes.value = next;
          },
        }),
    });
    app.use(i18n);

    try {
      app.mount(host);
      await nextTick();

      host.querySelector<HTMLButtonElement>("[data-mcp-masking-mode-selected]")!.click();
      await nextTick();

      const manualInput = [...host.querySelectorAll<HTMLInputElement>("input")].find((input) => input.placeholder === zhCN.settings.mcpMasking.scopeManualWildcardPlaceholder)!;
      expect(manualInput).toBeTruthy();
      manualInput.value = "shop, tenant_*, order_2026";
      manualInput.dispatchEvent(new Event("input", { bubbles: true }));
      await nextTick();

      const addBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((btn) => btn.textContent?.trim() === zhCN.settings.mcpToolCustomAdd)!;
      expect(addBtn).toBeTruthy();
      addBtn.click();
      await nextTick();

      expect(scopes.value).toEqual([
        {
          connectionId: "conn-1",
          databaseMode: "selected",
          databases: ["order_2026", "shop", "tenant_*"],
        },
      ]);
    } finally {
      app.unmount();
      host.remove();
    }
  });

  it("switches smoothly between unified and per_channel tabs, syncs rules across channels, and merges back with chosen baseline", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const i18n = createI18n({ legacy: false, locale: "zh-CN", messages: { "zh-CN": zhCN } });
    const maskingState = ref<DataMaskingPolicy>(
      normalizeDataMaskingPolicy({
        enabled: true,
        applyToMcp: true,
        applyToAiChat: false,
      }),
    );

    const app = createApp({
      render: () =>
        h("div", [
          h(DataMaskingStatusStrip, { masking: maskingState.value, channel: "mcp" }),
          h(DataMaskingStatusStrip, { masking: maskingState.value, channel: "ai_chat" }),
          h(McpDataMaskingPanel, {
            masking: maskingState.value,
            mcpPolicy: DEFAULT_MCP_GLOBAL_POLICY,
            layout: { groups: [], order: [{ type: "connection", id: "conn-1" }] },
            connections: [
              {
                id: "conn-1",
                name: "prod-mysql",
                db_type: "mysql",
                host: "127.0.0.1",
                port: 3306,
                username: "root",
                password: "",
                database: "shop",
              },
            ],
            "onUpdate:masking": (next: DataMaskingPolicy) => {
              maskingState.value = next;
            },
          }),
        ]),
    });
    app.use(i18n);

    try {
      app.mount(host);
      await nextTick();
      await nextTick();

      // Switch Unified -> Per-Channel
      host.querySelector<HTMLButtonElement>('[data-mcp-masking-mode-btn="per_channel"]')!.click();
      await nextTick();
      await nextTick();

      expect(maskingState.value.channelMode).toBe("per_channel");
      expect(maskingState.value.mcpProfile?.enabled).toBe(true);
      expect(maskingState.value.aiChatProfile?.enabled).toBe(false);
      expect(host.querySelector('[data-mcp-masking-channel-tab="mcp"]')).toBeTruthy();
      expect(host.querySelector('[data-mcp-masking-channel-tab="ai_chat"]')).toBeTruthy();

      // Status strip reflects split mode per channel
      const mcpStrip = host.querySelector<HTMLElement>('[data-data-masking-status-strip="mcp"]')!;
      const aiStrip = host.querySelector<HTMLElement>('[data-data-masking-status-strip="ai_chat"]')!;
      expect(mcpStrip.textContent).toContain("独立配置");
      expect(aiStrip.textContent).toContain("未对 AI 对话开启");

      // Switch Per-Channel -> Unified opens confirmation modal, select AI Chat baseline & confirm
      host.querySelector<HTMLButtonElement>('[data-mcp-masking-mode-btn="unified"]')!.click();
      await nextTick();
      await nextTick();

      const mergeModal = document.querySelector<HTMLElement>("[data-mcp-masking-merge-modal]");
      expect(mergeModal).toBeTruthy();
      const aiRadio = mergeModal!.querySelector<HTMLInputElement>('[data-mcp-masking-merge-option="ai_chat"] input[type="radio"]')!;
      aiRadio.checked = true;
      aiRadio.dispatchEvent(new Event("change", { bubbles: true }));
      await nextTick();

      mergeModal!.querySelector<HTMLButtonElement>("[data-mcp-masking-merge-confirm]")!.click();
      await nextTick();

      expect(maskingState.value.channelMode).toBe("unified");
      expect(maskingState.value.enabled).toBe(true);
      expect(maskingState.value.applyToMcp).toBe(true);
      expect(maskingState.value.applyToAiChat).toBe(false);
    } finally {
      app.unmount();
      host.remove();
    }
  });

  it("renders fetched databases immediately on first switch to specific databases in McpMaskingScopePicker even with a plain Map cache", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const i18n = createI18n({ legacy: false, locale: "zh-CN", messages: { "zh-CN": zhCN } });
    const targets = ref<Array<{ connectionId: string; databaseMode: "all" | "selected"; databases: string[] }>>([]);
    const plainSharedCache = new Map<string, string[]>();
    const loadDatabases = vi.fn().mockResolvedValue(["dbxrun", "mysql", "sys", "information_schema", "performance_schema"]);

    const app = createApp({
      render: () =>
        h(McpMaskingScopePicker, {
          modelValue: targets.value,
          visibleConnections: [
            {
              connection: {
                id: "conn-mysql",
                name: "MySQL 8.4",
                db_type: "mysql",
                host: "127.0.0.1",
                port: 3306,
                username: "root",
                password: "",
                database: "dbxrun",
              },
              groupPath: "",
              databaseScope: "all",
              allowedDatabases: [],
              mcpVisible: true,
            },
          ],
          loadDatabases,
          databaseCache: plainSharedCache,
          "onUpdate:modelValue": (next: Array<{ connectionId: string; databaseMode: "all" | "selected"; databases: string[] }>) => {
            targets.value = next;
          },
        }),
    });
    app.use(i18n);

    try {
      app.mount(host);
      await nextTick();
      await nextTick();

      expect(loadDatabases).not.toHaveBeenCalled();

      // Switch right pane to "指定库" on first open
      const selectedBtn = host.querySelector<HTMLButtonElement>("[data-mcp-masking-mode-selected]")!;
      expect(selectedBtn).toBeTruthy();
      selectedBtn.click();
      await Promise.resolve();
      await nextTick();
      await nextTick();

      expect(loadDatabases).toHaveBeenCalledTimes(1);
      const statusText = host.querySelector<HTMLElement>('[role="status"]')?.textContent ?? "";
      expect(statusText).toContain("5");
      expect(host.textContent).toContain("dbxrun");
      expect(host.textContent).toContain("performance_schema");
    } finally {
      app.unmount();
      host.remove();
    }
  });

  it("renders fetched databases immediately on first open of target database dropdown in McpMaskingPlayground", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const i18n = createI18n({ legacy: false, locale: "zh-CN", messages: { "zh-CN": zhCN } });
    const plainSharedCache = new Map<string, string[]>();
    const loadDatabases = vi.fn().mockResolvedValue(["dbxrun", "mysql", "sys"]);
    const profile = normalizeDataMaskingPolicy({ enabled: true });

    const app = createApp({
      render: () =>
        h(McpMaskingPlayground, {
          masking: profile,
          visibleConnections: [
            {
              connection: {
                id: "conn-mysql",
                name: "MySQL 8.4",
                db_type: "mysql",
                host: "127.0.0.1",
                port: 3306,
                username: "root",
                password: "",
                database: "dbxrun",
              },
              groupPath: "",
              databaseScope: "all",
              allowedDatabases: [],
              mcpVisible: true,
            },
          ],
          loadDatabases,
          databaseCache: plainSharedCache,
        }),
    });
    app.use(i18n);

    try {
      app.mount(host);
      await nextTick();
      await nextTick();

      const trigger = host.querySelector<HTMLButtonElement>("[data-mcp-masking-playground-db-picker-trigger]")!;
      expect(trigger).toBeTruthy();
      trigger.click();
      await Promise.resolve();
      await nextTick();
      await nextTick();

      expect(loadDatabases).toHaveBeenCalledTimes(1);
      expect(host.textContent).toContain("dbxrun");
      expect(host.textContent).toContain("mysql");
      expect(host.textContent).toContain("sys");
    } finally {
      app.unmount();
      host.remove();
    }
  });

  it("groups selected databases by connection, collapses to 2 rows by default, and toggles full grouped details on demand", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const i18n = createI18n({ legacy: false, locale: "zh-CN", messages: { "zh-CN": zhCN } });
    const manyDbsA = Array.from({ length: 120 }, (_, i) => `db_a_${i + 1}`);
    const manyDbsB = Array.from({ length: 80 }, (_, i) => `db_b_${i + 1}`);
    const targets = ref<Array<{ connectionId: string; databaseMode: "all" | "selected"; databases: string[] }>>([
      { connectionId: "conn-a", databaseMode: "selected", databases: manyDbsA },
      { connectionId: "conn-b", databaseMode: "selected", databases: manyDbsB },
      { connectionId: "conn-c", databaseMode: "all", databases: [] },
    ]);

    const app = createApp({
      render: () =>
        h(McpMaskingScopePicker, {
          modelValue: targets.value,
          visibleConnections: [
            {
              connection: { id: "conn-a", name: "local-mysql-v8", db_type: "mysql", host: "127.0.0.1", port: 3306, username: "root", password: "", database: "" },
              groupPath: "",
              databaseScope: "all",
              allowedDatabases: [],
              mcpVisible: true,
            },
            {
              connection: { id: "conn-b", name: "local-mysql-5.7", db_type: "mysql", host: "127.0.0.1", port: 3307, username: "root", password: "", database: "" },
              groupPath: "",
              databaseScope: "all",
              allowedDatabases: [],
              mcpVisible: true,
            },
            {
              connection: { id: "conn-c", name: "local-redis-v7", db_type: "redis", host: "127.0.0.1", port: 6379, username: "", password: "", database: "" },
              groupPath: "",
              databaseScope: "all",
              allowedDatabases: [],
              mcpVisible: true,
            },
          ],
          "onUpdate:modelValue": (next: Array<{ connectionId: string; databaseMode: "all" | "selected"; databases: string[] }>) => {
            targets.value = next;
          },
        }),
    });
    app.use(i18n);

    try {
      app.mount(host);
      await nextTick();
      await nextTick();

      // Overview distinguishes connection count, all-DB connections, and specific DB count
      const overview = host.querySelector<HTMLElement>("[data-mcp-masking-summary-overview]")!;
      expect(overview.textContent).toContain("3 个连接");
      expect(overview.textContent).toContain("1 个全部库");
      expect(overview.textContent).toContain("200 个指定库");

      // Collapsed by default: strictly 2 connection rows max, no 200 individual chips rendered
      const summaryList = host.querySelector<HTMLElement>("[data-mcp-masking-summary-list]")!;
      expect(summaryList).toBeTruthy();
      expect(summaryList.querySelectorAll("[data-mcp-masking-summary-row]").length).toBe(2);
      expect(host.querySelector("[data-mcp-masking-group-dbs]")).toBeNull();

      // Expand ONLY conn-a independently: conn-a shows its 120 DB chips while conn-b stays collapsed
      const connAToggle = host.querySelector<HTMLButtonElement>('[data-mcp-masking-group-toggle="conn-a"]')!;
      expect(connAToggle.textContent).toContain("展开");
      connAToggle.click();
      await nextTick();
      const connADbs = host.querySelector<HTMLElement>('[data-mcp-masking-group-dbs="conn-a"]')!;
      expect(connADbs).toBeTruthy();
      expect(connADbs.querySelectorAll("[data-mcp-masking-summary-db-chip]").length).toBe(120);
      expect(host.querySelector('[data-mcp-masking-group-dbs="conn-b"]')).toBeNull();
      expect(connAToggle.textContent).toContain("收起");

      // Top toggle reveals the 3rd connection row without expanding conn-b's chips
      const toggleBtn = host.querySelector<HTMLButtonElement>("[data-mcp-masking-summary-toggle]")!;
      expect(toggleBtn.textContent).toContain("展开");
      expect(toggleBtn.textContent).toContain("+1 个连接");
      toggleBtn.click();
      await nextTick();
      expect(summaryList.querySelectorAll("[data-mcp-masking-summary-row]").length).toBe(3);
      expect(host.querySelector('[data-mcp-masking-group-dbs="conn-b"]')).toBeNull();

      // Remove a single DB from conn-a's expanded chips updates count cleanly
      const firstDbChipDelete = connADbs.querySelector<HTMLButtonElement>('[data-mcp-masking-summary-db-chip="conn-a::db_a_1"] button')!;
      firstDbChipDelete.click();
      await nextTick();
      expect(targets.value.find((t) => t.connectionId === "conn-a")?.databases.length).toBe(119);

      // Collapse conn-a and collapse extra rows
      connAToggle.click();
      toggleBtn.click();
      await nextTick();
      expect(host.querySelector('[data-mcp-masking-group-dbs="conn-a"]')).toBeNull();
      expect(summaryList.querySelectorAll("[data-mcp-masking-summary-row]").length).toBe(2);
    } finally {
      app.unmount();
      host.remove();
    }
  });

  it("closes and resets the Playground table picker menu when switching target database", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const i18n = createI18n({ legacy: false, locale: "zh-CN", messages: { "zh-CN": zhCN } });
    const listTablesSpy = vi.spyOn(api, "listTables").mockImplementation(async (_connId, db) => {
      if (db === "aaa") return [{ name: "apis" }, { name: "casbin_rule" }] as never;
      if (db === "bb") return [{ name: "orders_bb" }] as never;
      return [] as never;
    });
    const loadDatabases = vi.fn().mockResolvedValue(["aaa", "bb"]);
    const profile = normalizeDataMaskingPolicy({ enabled: true });

    const app = createApp({
      render: () =>
        h(McpMaskingPlayground, {
          masking: profile,
          visibleConnections: [
            {
              connection: {
                id: "conn-mysql",
                name: "local-mysql-5.7",
                db_type: "mysql",
                host: "127.0.0.1",
                port: 3307,
                username: "root",
                password: "",
                database: "aaa",
              },
              groupPath: "",
              databaseScope: "all",
              allowedDatabases: [],
              mcpVisible: true,
            },
          ],
          loadDatabases,
        }),
    });
    app.use(i18n);

    try {
      app.mount(host);
      await nextTick();
      await nextTick();

      // Switch to real SQL mode
      const sqlModeBtn = host.querySelector<HTMLButtonElement>("[data-mcp-masking-source-sql]")!;
      expect(sqlModeBtn).toBeTruthy();
      sqlModeBtn.click();
      await nextTick();

      // 1. Open table picker for `aaa`
      const tableTrigger = host.querySelector<HTMLButtonElement>("[data-mcp-masking-playground-table-trigger]")!;
      tableTrigger.click();
      await Promise.resolve();
      await nextTick();
      await nextTick();
      expect(host.querySelector("[data-mcp-masking-playground-table-menu]")?.textContent).toContain("apis");

      // 2. Open DB picker and switch to `bb`: table menu closes immediately
      const dbTrigger = host.querySelector<HTMLButtonElement>("[data-mcp-masking-playground-db-picker-trigger]")!;
      dbTrigger.click();
      await Promise.resolve();
      await nextTick();
      await nextTick();
      expect(host.querySelector("[data-mcp-masking-playground-table-menu]")).toBeNull();

      const bbBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((btn) => btn.textContent?.trim() === "bb")!;
      expect(bbBtn).toBeTruthy();
      bbBtn.click();
      await nextTick();
      expect(host.querySelector("[data-mcp-masking-playground-table-menu]")).toBeNull();

      // 3. Reopen table picker: loads `bb`'s tables without showing stale `aaa` tables
      tableTrigger.click();
      await Promise.resolve();
      await nextTick();
      await nextTick();
      const menuText = host.querySelector("[data-mcp-masking-playground-table-menu]")?.textContent ?? "";
      expect(menuText).toContain("orders_bb");
      expect(menuText).not.toContain("apis");
    } finally {
      listTablesSpy.mockRestore();
      app.unmount();
      host.remove();
    }
  });

  it("clears the Playground revert baseline once parent unsaved changes are applied or discarded", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const i18n = createI18n({ legacy: false, locale: "zh-CN", messages: { "zh-CN": zhCN } });
    const hasUnsaved = ref(false);
    const masking = ref<DataMaskingPolicy>(
      normalizeDataMaskingPolicy({
        enabled: true,
        customRules: [
          {
            id: "rule-custom",
            name: "薪资脱敏",
            enabled: true,
            scopeMode: "selected",
            scopes: [{ connectionId: "conn-1", databaseMode: "selected", databases: ["shop"] }],
            matchMode: "column_wildcard",
            tablePattern: "users",
            pattern: "salary",
            action: { type: "fixed_replace", replacement: "[SALARY]" },
          },
        ],
      }),
    );

    const app = createApp({
      render: () =>
        h(McpDataMaskingPanel, {
          masking: masking.value,
          mcpPolicy: DEFAULT_MCP_GLOBAL_POLICY,
          layout: { groups: [], order: [{ type: "connection", id: "conn-1" }] },
          connections: [
            {
              id: "conn-1",
              name: "prod-mysql",
              db_type: "mysql",
              host: "127.0.0.1",
              port: 3306,
              username: "root",
              password: "",
              database: "shop",
            },
          ],
          hasUnsaved: hasUnsaved.value,
          "onUpdate:masking": (next: DataMaskingPolicy) => {
            masking.value = next;
            hasUnsaved.value = true;
          },
          onApply: () => {
            hasUnsaved.value = false;
          },
          onDiscard: () => {
            hasUnsaved.value = false;
          },
        }),
    });
    app.use(i18n);

    try {
      app.mount(host);
      await nextTick();
      await nextTick();

      expect(host.querySelector("[data-data-masking-unsaved-banner]")).toBeNull();
      expect(host.querySelector("[data-mcp-masking-playground-revert]")).toBeNull();

      // Toggle scoped custom rule capsule inside Playground -> captures revert baseline & triggers unsaved banner
      const customCapsuleDot = host.querySelector<HTMLButtonElement>('[data-mcp-masking-capsule-toggle="custom:rule-custom"]')!;
      expect(customCapsuleDot).toBeTruthy();
      customCapsuleDot.click();
      await nextTick();

      expect(host.querySelector("[data-data-masking-unsaved-banner]")).toBeTruthy();
      expect(host.querySelector("[data-mcp-masking-playground-revert]")).toBeTruthy();

      // Clicking "立即应用" clears hasUnsaved -> Playground revert button must disappear too
      host.querySelector<HTMLButtonElement>("[data-data-masking-apply-banner]")!.click();
      await nextTick();
      await nextTick();

      expect(host.querySelector("[data-data-masking-unsaved-banner]")).toBeNull();
      expect(host.querySelector("[data-mcp-masking-playground-revert]")).toBeNull();
    } finally {
      app.unmount();
      host.remove();
    }
  });
});
