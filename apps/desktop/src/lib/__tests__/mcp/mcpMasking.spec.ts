import { describe, expect, it } from "vitest";
import {
  builtinPresetSampleValue,
  countDeletedConnectionMaskingBindings,
  countStaleMaskingBindings,
  describeCustomRuleTarget,
  evaluateTabularPreview,
  forkUnifiedPolicyToPerChannel,
  formatCustomRuleCompactTarget,
  isDatabasePatternAllowedByConnectionScope,
  isMaskingEnabledForChannel,
  isPlaygroundTargetPersistedInSavedConnections,
  isScopeTargetCoveredByMcp,
  maskTabularRowsForChannel,
  maskTextForChannel,
  mergePerChannelPolicyToUnified,
  normalizeDataMaskingPolicy,
  normalizeMcpMaskingPolicy,
  removeDeletedConnectionMaskingBindings,
  removeStaleMaskingBindings,
  resolveAllConnectionsForMasking,
  resolveChannelMaskingProfile,
  sampleValueForCustomRule,
  syncChannelMaskingProfile,
  updateEditingMaskingProfile,
  wildcardMatchCaseInsensitive,
  type MaskingVisibleConnectionItem,
  type McpMaskingSqlPreviewSnapshot,
} from "@/lib/mcp/mcpMasking";
import { buildAiContext } from "@/lib/ai/ai";
import type { ConnectionConfig, QueryResult } from "@/types/database";

function fakeConnection(id: string, name: string): ConnectionConfig {
  return {
    id,
    name,
    db_type: "postgres",
    host: "127.0.0.1",
    port: 5432,
    username: "postgres",
    database: "app",
  } as ConnectionConfig;
}

describe("mcpMasking model & isomorphic evaluation engine", () => {
  it("normalizes partial/empty policy into canonical 7 built-in presets with top 5 enabled by default", () => {
    const policy = normalizeMcpMaskingPolicy(null);
    expect(policy.enabled).toBe(false);
    expect(policy.resolveSqlSourceColumns).toBe(true);
    expect(policy.maskStructuredJson).toBe(true);
    expect(policy.strictMode).toBe(false);
    expect(policy.builtinRules.map((r) => r.id)).toEqual(["credentials", "phone", "email", "id_card", "bank_card", "full_name", "address"]);
    expect(policy.builtinRules.filter((r) => r.enabled).map((r) => r.id)).toEqual(["credentials", "phone", "email", "id_card", "bank_card"]);
  });

  it("supports case-insensitive database and column wildcards such as tenant_*", () => {
    expect(wildcardMatchCaseInsensitive("tenant_*", "tenant_0042")).toBe(true);
    expect(wildcardMatchCaseInsensitive("order_*_db", "ORDER_2026_DB")).toBe(true);
    expect(wildcardMatchCaseInsensitive("tenant_*", "analytics")).toBe(false);
  });

  it("evaluates SQL JOIN aliases, table-scoped rules, whitelists, false-positive guards, and column removal", () => {
    const policy = normalizeMcpMaskingPolicy({
      enabled: true,
      customRules: [
        {
          id: "order-memo",
          name: "Order memo",
          enabled: true,
          scopeMode: "selected",
          scopes: [{ connectionId: "prod-pg", databaseMode: "selected", databases: ["tenant_*"] }],
          tablePattern: "orders",
          matchMode: "column_wildcard",
          pattern: "buyer_memo",
          action: { type: "fixed_replace", replacement: "[隐私备注]" },
        },
        {
          id: "allow-tip",
          enabled: true,
          scopeMode: "all",
          scopes: [],
          tablePattern: "articles",
          matchMode: "column_wildcard",
          pattern: "access_token",
          action: { type: "allow" },
        },
        {
          id: "strip-salary",
          enabled: true,
          scopeMode: "all",
          scopes: [],
          matchMode: "column_wildcard",
          pattern: "salary, *_pay",
          action: { type: "remove_column" },
        },
      ],
    });

    const snapshot: McpMaskingSqlPreviewSnapshot = {
      columns: ["remark", "note", "tip", "base_pay", "total_tokens"],
      columnTypes: ["varchar", "varchar", "varchar", "numeric", "bigint"],
      rows: [["13800138000", "门卫代收", "public-token-doc", "35000.00", 4096]],
      columnLineages: [
        { resultName: "remark", sourceTable: "users", sourceColumn: "phone", isDirect: true, isPureCount: false, isConstant: false },
        { resultName: "note", sourceTable: "orders", sourceColumn: "buyer_memo", isDirect: true, isPureCount: false, isConstant: false },
        { resultName: "tip", sourceTable: "articles", sourceColumn: "access_token", isDirect: true, isPureCount: false, isConstant: false },
        { resultName: "base_pay", sourceTable: "users", sourceColumn: "base_pay", isDirect: true, isPureCount: false, isConstant: false },
        { resultName: "total_tokens", sourceTable: "users", sourceColumn: "total_tokens", isDirect: true, isPureCount: false, isConstant: false },
      ],
      executionTimeMs: 4,
    };

    const res = evaluateTabularPreview(policy, "prod-pg", "tenant_0088", snapshot);
    expect(res.visibleColumns.map((c) => c.resultName)).toEqual(["remark", "note", "tip", "total_tokens"]);
    expect(res.maskedRows[0]).toEqual(["138****8000", "[隐私备注]", "public-token-doc", 4096]);
    expect(res.hitColumnCount).toBe(3); // remark, note, base_pay (removed)
  });

  it("detects and cleans stale connection bindings when Permission Management revokes visibility", () => {
    const policy = normalizeMcpMaskingPolicy({
      enabled: true,
      exemptScopes: [
        { connectionId: "local-dev", databaseMode: "all", databases: [] },
        { connectionId: "revoked-conn", databaseMode: "all", databases: [] },
      ],
      customRules: [
        {
          id: "r1",
          enabled: true,
          scopeMode: "selected",
          scopes: [{ connectionId: "revoked-conn", databaseMode: "selected", databases: ["shop"] }],
          matchMode: "column_wildcard",
          pattern: "secret_*",
          action: { type: "fixed_replace", replacement: "***" },
        },
      ],
    });

    const visible: MaskingVisibleConnectionItem[] = [
      {
        connection: fakeConnection("local-dev", "Local Dev"),
        groupPath: "",
        databaseScope: "all",
        allowedDatabases: [],
      },
    ];

    expect(countStaleMaskingBindings(policy, visible)).toBe(2);
    const cleaned = removeStaleMaskingBindings(policy, visible);
    expect(countStaleMaskingBindings(cleaned, visible)).toBe(0);
    expect(cleaned.exemptScopes.map((s) => s.connectionId)).toEqual(["local-dev"]);
    // Rule whose sole target connection was removed becomes disabled instead of widening globally!
    expect(cleaned.customRules[0].enabled).toBe(false);
  });

  it("detects and prunes revoked individual sub-databases and validates manual scope patterns under selected databaseScope", () => {
    const visible: MaskingVisibleConnectionItem[] = [
      {
        connection: fakeConnection("mysql-prod", "MySQL Prod"),
        groupPath: "Production",
        databaseScope: "selected",
        allowedDatabases: ["db_a", "tenant_01"],
      },
    ];

    expect(isDatabasePatternAllowedByConnectionScope("db_a", visible[0])).toBe(true);
    expect(isDatabasePatternAllowedByConnectionScope("db_secret", visible[0])).toBe(false);
    expect(isDatabasePatternAllowedByConnectionScope("tenant_*", visible[0])).toBe(true);
    expect(isDatabasePatternAllowedByConnectionScope("order_*", visible[0])).toBe(false);

    const policy = normalizeMcpMaskingPolicy({
      enabled: true,
      exemptScopes: [{ connectionId: "mysql-prod", databaseMode: "selected", databases: ["db_a", "db_revoked"] }],
      customRules: [
        {
          id: "partial-revoke",
          enabled: true,
          scopeMode: "selected",
          scopes: [{ connectionId: "mysql-prod", databaseMode: "selected", databases: ["db_a", "db_b", "order_*"] }],
          matchMode: "column_wildcard",
          pattern: "memo",
          action: { type: "fixed_replace", replacement: "***" },
        },
        {
          id: "all-dbs-revoked",
          enabled: true,
          scopeMode: "selected",
          scopes: [{ connectionId: "mysql-prod", databaseMode: "selected", databases: ["db_b"] }],
          matchMode: "column_wildcard",
          pattern: "secret_*",
          action: { type: "fixed_replace", replacement: "***" },
        },
      ],
    });

    // Stale items: db_revoked (1) + db_b & order_* (2) + db_b (1) = 4
    expect(countStaleMaskingBindings(policy, visible)).toBe(4);

    const cleaned = removeStaleMaskingBindings(policy, visible);
    expect(countStaleMaskingBindings(cleaned, visible)).toBe(0);
    expect(cleaned.exemptScopes[0].databases).toEqual(["db_a"]);
    expect(cleaned.customRules[0].enabled).toBe(true);
    expect(cleaned.customRules[0].scopes[0].databases).toEqual(["db_a"]);
    expect(cleaned.customRules[1].enabled).toBe(false);
    expect(cleaned.customRules[1].scopes).toEqual([]);
  });

  it("masks secret_value columns, database URI passwords, Stripe keys, and honors backend StableHash digests 1:1", () => {
    const policy = normalizeMcpMaskingPolicy({
      enabled: true,
      customRules: [
        {
          id: "hash-phone",
          enabled: true,
          scopeMode: "all",
          scopes: [],
          matchMode: "column_wildcard",
          pattern: "mobile",
          action: { type: "stable_hash" },
        },
      ],
    });

    const snapshot: McpMaskingSqlPreviewSnapshot = {
      columns: ["credential_type", "secret_value", "mobile", "remark"],
      columnTypes: ["varchar", "varchar", "varchar", "varchar"],
      rows: [["mysql_dsn", "mysql://root:P@ssw0rd@10.0.0.5:3306/bb", "13800138000", "dsn=mysql://root:P@ssw0rd@db.company.com:3306/bb stripe=rk_live_51Nabcdefghijklmnop"]],
      columnLineages: [
        { resultName: "credential_type", sourceTable: "payment_credential", sourceColumn: "credential_type", isDirect: true, isPureCount: false, isConstant: false },
        { resultName: "secret_value", sourceTable: "payment_credential", sourceColumn: "secret_value", isDirect: true, isPureCount: false, isConstant: false },
        { resultName: "mobile", sourceTable: "customer_profile", sourceColumn: "mobile", isDirect: true, isPureCount: false, isConstant: false },
        { resultName: "remark", sourceTable: "payment_credential", sourceColumn: "remark", isDirect: true, isPureCount: false, isConstant: false },
      ],
      stableHashes: {
        "13800138000": "masked_backend99",
      },
      executionTimeMs: 2,
    };

    const res = evaluateTabularPreview(policy, "local-mysql", "bb", snapshot);
    expect(res.maskedRows[0]).toEqual(["mysql_dsn", "******", "masked_backend99", "dsn=mysql://root:******@db.company.com:3306/bb stripe=******"]);
  });

  it("enforces cross-database column sourceDatabase rules even when active database is exempt, guards unsaved Playground targets, and localizes samples", () => {
    const policy = normalizeMcpMaskingPolicy({
      enabled: true,
      exemptScopes: [{ connectionId: "mysql-1", databaseMode: "selected", databases: ["sandbox_db"] }],
      customRules: [
        {
          id: "prod-vip",
          enabled: true,
          scopeMode: "selected",
          scopes: [{ connectionId: "mysql-1", databaseMode: "selected", databases: ["prod_db"] }],
          tablePattern: "customer_profile",
          matchMode: "column_wildcard",
          pattern: "vip_note",
          action: { type: "fixed_replace", replacement: "[PROD_VIP]" },
        },
      ],
    });

    const crossSnapshot: McpMaskingSqlPreviewSnapshot = {
      columns: ["s_phone", "p_phone", "vip_note"],
      columnTypes: ["varchar", "varchar", "varchar"],
      rows: [["13800138000", "13912345678", "top secret"]],
      columnLineages: [
        { resultName: "s_phone", sourceDatabase: "sandbox_db", sourceTable: "customer_profile", sourceColumn: "phone", isDirect: true, isPureCount: false, isConstant: false },
        { resultName: "p_phone", sourceDatabase: "prod_db", sourceTable: "customer_profile", sourceColumn: "phone", isDirect: true, isPureCount: false, isConstant: false },
        { resultName: "vip_note", sourceDatabase: "prod_db", sourceTable: "customer_profile", sourceColumn: "vip_note", isDirect: true, isPureCount: false, isConstant: false },
      ],
      executionTimeMs: 3,
    };

    const evaluated = evaluateTabularPreview(policy, "mysql-1", "sandbox_db", crossSnapshot);
    expect(evaluated.exempt).toBe(false);
    expect(evaluated.maskedRows[0]).toEqual(["13800138000", "139****5678", "[PROD_VIP]"]);

    // Multi-table cross-database JOIN computed expressions (`CONCAT(p.phone, '-bak')`, `SUBSTR(p.phone, 1, 3)`, `CONCAT(p.vip_note, '-tag')`)
    // when active database `sandbox_db` is exempt and `sourceDatabase` on the multi-source expression is null
    const crossJoinExprSnapshot: McpMaskingSqlPreviewSnapshot = {
      columns: ["s_id", "info", "phone_prefix", "vip_tag"],
      columnTypes: ["bigint", "varchar", "varchar", "varchar"],
      rows: [[101, "13912345678-bak", "139", "top-secret-tag"]],
      columnLineages: [
        { resultName: "s_id", sourceDatabase: "sandbox_db", sourceTable: "customer_profile", sourceColumn: "id", isDirect: true, isPureCount: false, isConstant: false },
        {
          resultName: "info",
          referencedColumns: [["customer_profile", "phone"]],
          referencedColumnScopes: [["prod_db", "customer_profile", "phone"]],
          isDirect: false,
          isPureCount: false,
          isConstant: false,
        },
        {
          resultName: "phone_prefix",
          referencedColumns: [["customer_profile", "phone"]],
          referencedColumnScopes: [["prod_db", "customer_profile", "phone"]],
          isDirect: false,
          isPureCount: false,
          isConstant: false,
        },
        {
          resultName: "vip_tag",
          referencedColumns: [["customer_profile", "vip_note"]],
          referencedColumnScopes: [["prod_db", "customer_profile", "vip_note"]],
          isDirect: false,
          isPureCount: false,
          isConstant: false,
        },
      ],
      executionTimeMs: 4,
    };
    const evaluatedJoinExpr = evaluateTabularPreview(policy, "mysql-1", "sandbox_db", crossJoinExprSnapshot);
    expect(evaluatedJoinExpr.exempt).toBe(false);
    expect(evaluatedJoinExpr.maskedRows[0]).toEqual([101, "139****5678-bak", "******", "[PROD_VIP]"]);

    const savedVisible: MaskingVisibleConnectionItem[] = [
      {
        connection: fakeConnection("mysql-1", "MySQL"),
        groupPath: "",
        databaseScope: "selected",
        allowedDatabases: ["sandbox_db"],
      },
    ];
    expect(isPlaygroundTargetPersistedInSavedConnections("mysql-1", "sandbox_db", savedVisible)).toBe(true);
    expect(isPlaygroundTargetPersistedInSavedConnections("mysql-1", "newly_checked_db", savedVisible)).toBe(true);
    expect(isPlaygroundTargetPersistedInSavedConnections("newly_checked_conn", "app", savedVisible)).toBe(false);

    // Default neutral English fallback vs localized sample overrides
    expect(builtinPresetSampleValue("full_name")).toBe("Alex Morgan");
    expect(builtinPresetSampleValue("full_name", { fullName: "山田太郎" })).toBe("山田太郎");
    const memoSample = sampleValueForCustomRule({
      id: "m1",
      enabled: true,
      scopeMode: "all",
      scopes: [],
      matchMode: "column_wildcard",
      pattern: "buyer_memo",
      action: { type: "fixed_replace", replacement: "***" },
    });
    expect(memoSample.value).toContain("4829");
    expect(memoSample.value).not.toMatch(/[\u4e00-\u9fff]/);
  });

  it("formats multi-table and multi-column custom rules unambiguously without attaching .col only to the last table", () => {
    const threeTablesOneCol = describeCustomRuleTarget({
      name: "abc",
      tablePattern: "aaaaaaaaaaaaa,bbbbbbbbbbbbbbbbbbbb,ccccccccccccccc",
      matchMode: "column_wildcard",
      pattern: "abc*",
    });
    expect(threeTablesOneCol.tableTokens).toEqual(["aaaaaaaaaaaaa", "bbbbbbbbbbbbbbbbbbbb", "ccccccccccccccc"]);
    expect(threeTablesOneCol.patternTokens).toEqual(["abc*"]);
    expect(threeTablesOneCol.compactTarget).toBe("{aaaaaaaaaaaaa, bbbbbbbbbbbbbbbbbbbb, ccccccccccccccc}.abc*");
    expect(threeTablesOneCol.compactTarget).not.toContain("ccccccccccccccc.abc*");
    expect(threeTablesOneCol.compactLabel).toBe("abc");

    expect(
      formatCustomRuleCompactTarget({
        tablePattern: "orders",
        matchMode: "column_wildcard",
        pattern: "abc*",
      }),
    ).toBe("orders.abc*");

    expect(
      formatCustomRuleCompactTarget({
        tablePattern: "orders",
        matchMode: "column_wildcard",
        pattern: "salary, bonus, *_pay",
      }),
    ).toBe("orders.{salary, bonus, *_pay}");

    expect(
      formatCustomRuleCompactTarget({
        tablePattern: "t1, t2",
        matchMode: "column_regex",
        pattern: "^(?:secret|private)_[0-9]{1,3}$",
      }),
    ).toBe("{t1, t2}./^(?:secret|private)_[0-9]{1,3}$/");
  });

  it("supports dual-channel toggles, full-connection visibility with MCP metadata, deleted-only stale detection, and AI Chat context masking", async () => {
    const defaultPolicy = normalizeDataMaskingPolicy(null);
    expect(defaultPolicy.applyToMcp).toBe(true);
    expect(defaultPolicy.applyToAiChat).toBe(true);
    expect(isMaskingEnabledForChannel(defaultPolicy, "mcp")).toBe(false);

    const mcpOnly = normalizeDataMaskingPolicy({ enabled: true, applyToMcp: true, applyToAiChat: false });
    expect(isMaskingEnabledForChannel(mcpOnly, "mcp")).toBe(true);
    expect(isMaskingEnabledForChannel(mcpOnly, "ai_chat")).toBe(false);

    // 1. All saved connections appear in Data Masking (excluding one_time), carrying mcpVisible metadata
    const mcpOpenConn = fakeConnection("conn-mcp", "MCP Prod");
    const aiOnlyConn = fakeConnection("conn-ai-only", "AI Internal Prod");
    const oneTimeConn = { ...fakeConnection("conn-temp", "One Time"), one_time: true };
    const allItems = resolveAllConnectionsForMasking(
      {
        readOnly: true,
        allowDangerousSql: false,
        allowedConnectionIds: ["conn-mcp"],
        allowedGroupIds: [],
        connectionPolicies: [{ connectionId: "conn-mcp", readOnly: true, allowDangerousSql: false, databaseScope: "selected", allowedDatabases: ["shop"], databasePolicies: [] }],
        groupPolicies: [],
      },
      {
        groups: [],
        order: [
          { type: "connection", id: "conn-mcp" },
          { type: "connection", id: "conn-ai-only" },
        ],
      },
      [mcpOpenConn, aiOnlyConn, oneTimeConn],
    );
    expect(allItems.map((i) => ({ id: i.connection.id, mcpVisible: i.mcpVisible }))).toEqual([
      { id: "conn-mcp", mcpVisible: true },
      { id: "conn-ai-only", mcpVisible: false },
    ]);

    // 2. Non-MCP connections are NOT treated as deleted/stale bindings; only deleted connections trigger cleanup!
    const policyWithBindings = normalizeDataMaskingPolicy({
      enabled: true,
      exemptScopes: [
        { connectionId: "conn-ai-only", databaseMode: "all", databases: [] },
        { connectionId: "conn-deleted", databaseMode: "all", databases: [] },
      ],
      customRules: [
        {
          id: "drop-salary",
          enabled: true,
          scopeMode: "all",
          scopes: [],
          matchMode: "column_wildcard",
          pattern: "salary",
          action: { type: "remove_column" },
        },
      ],
    });
    expect(isScopeTargetCoveredByMcp({ connectionId: "conn-mcp", databaseMode: "selected", databases: ["shop"] }, allItems[0])).toBe(true);
    expect(isScopeTargetCoveredByMcp({ connectionId: "conn-ai-only", databaseMode: "all", databases: [] }, allItems[1])).toBe(false);
    expect(countDeletedConnectionMaskingBindings(policyWithBindings, allItems)).toBe(1);
    const cleaned = removeDeletedConnectionMaskingBindings(policyWithBindings, allItems);
    expect(cleaned.exemptScopes.map((s) => s.connectionId)).toEqual(["conn-ai-only"]);

    // 3. AI Chat context masking (`maskTextForChannel`, `maskTabularRowsForChannel`, and `buildAiContext`)
    expect(maskTextForChannel(policyWithBindings, "ai_chat", "conn-mcp", "shop", "Error on phone=13800138000 email=alice@example.com")).toBe("Error on phone=138****8000 email=a***@example.com");
    expect(maskTabularRowsForChannel(policyWithBindings, "ai_chat", "conn-mcp", "shop", ["phone", "salary"], [["13800138000", "50000"]])).toEqual({
      columns: ["phone"],
      rows: [["138****8000"]],
      blocked: false,
    });

    const sampleResult: QueryResult = {
      columns: ["id", "phone", "salary"],
      column_types: ["int", "varchar", "numeric"],
      rows: [[1, "13800138000", "50000"]],
      affected_rows: 0,
      execution_time_ms: 1,
      truncated: false,
    };
    const aiCtxMasked = await buildAiContext(
      {
        connectionId: "conn-mcp",
        database: "shop",
        sql: "SELECT id, phone, salary FROM users",
        result: sampleResult,
        tableMeta: { tableName: "users", columns: [] },
      },
      mcpOpenConn,
      {
        includeQueryResult: true,
        selections: [{ id: "sel-1", source: "query-error", content: "Duplicate entry '13800138000' for key users.phone" }],
        dataMaskingPolicy: policyWithBindings,
      },
    );
    expect(aiCtxMasked.lastResultPreview).toBe('id=1, phone="138****8000"');
    expect(aiCtxMasked.lastResultPreview).not.toContain("salary");
    expect(aiCtxMasked.selections?.[0].content).toContain("138****8000");
    expect(aiCtxMasked.currentSql).toContain("138****8000");

    // When `applyToAiChat = false`, `buildAiContext` preserves raw preview and selections
    const aiCtxUnmasked = await buildAiContext(
      {
        connectionId: "conn-mcp",
        database: "shop",
        sql: "SELECT id, phone, salary FROM users",
        result: sampleResult,
        tableMeta: { tableName: "users", columns: [] },
      },
      mcpOpenConn,
      {
        includeQueryResult: true,
        dataMaskingPolicy: { ...policyWithBindings, applyToAiChat: false },
      },
    );
    expect(aiCtxUnmasked.lastResultPreview).toContain("13800138000");
    expect(aiCtxUnmasked.lastResultPreview).toContain("50000");
  });

  it("supports per_channel mode fork, independent channel evaluation, rule sync, baseline merge, and cross-channel deleted binding cleanup", async () => {
    const unified = normalizeDataMaskingPolicy({
      enabled: true,
      applyToMcp: true,
      applyToAiChat: false,
      exemptScopes: [{ connectionId: "conn-dev", databaseMode: "all", databases: [] }],
      customRules: [
        {
          id: "salary-rule",
          name: "Hide salary",
          enabled: true,
          scopeMode: "all",
          scopes: [],
          matchMode: "column_wildcard",
          pattern: "salary",
          action: { type: "fixed_replace", replacement: "[MCP_SECRET]" },
        },
      ],
    });

    // 1. Fork unified -> per_channel preserves enabled intent per channel and clones rules
    const forked = forkUnifiedPolicyToPerChannel(unified);
    expect(forked.channelMode).toBe("per_channel");
    expect(resolveChannelMaskingProfile(forked, "mcp").enabled).toBe(true);
    expect(resolveChannelMaskingProfile(forked, "ai_chat").enabled).toBe(false);
    expect(resolveChannelMaskingProfile(forked, "ai_chat").customRules).toHaveLength(1);

    // 2. Customize AI Chat independently (enable + remove salary + exempt staging + deleted conn)
    let split = updateEditingMaskingProfile(forked, "ai_chat", {
      enabled: true,
      exemptScopes: [
        { connectionId: "conn-prod", databaseMode: "selected", databases: ["staging"] },
        { connectionId: "conn-deleted-ai", databaseMode: "all", databases: [] },
      ],
      customRules: [
        {
          id: "ai-drop-salary",
          name: "Drop salary for AI",
          enabled: true,
          scopeMode: "all",
          scopes: [],
          matchMode: "column_wildcard",
          pattern: "salary",
          action: { type: "remove_column" },
        },
      ],
    });
    split = updateEditingMaskingProfile(split, "mcp", {
      exemptScopes: [{ connectionId: "conn-deleted-mcp", databaseMode: "all", databases: [] }],
    });

    // Independent masking outcomes on the exact same connection & database
    expect(maskTabularRowsForChannel(split, "mcp", "conn-prod", "shop", ["phone", "salary"], [["13800138000", "50000"]])).toEqual({
      columns: ["phone", "salary"],
      rows: [["138****8000", "[MCP_SECRET]"]],
      blocked: false,
    });
    expect(maskTabularRowsForChannel(split, "ai_chat", "conn-prod", "shop", ["phone", "salary"], [["13800138000", "50000"]])).toEqual({
      columns: ["phone"],
      rows: [["138****8000"]],
      blocked: false,
    });
    expect(maskTabularRowsForChannel(split, "ai_chat", "conn-prod", "staging", ["phone", "salary"], [["13800138000", "50000"]])).toEqual({
      columns: ["phone", "salary"],
      rows: [["13800138000", "50000"]],
      blocked: false,
    });

    // 3. Deleted-connection detection & cleanup spans both mcpProfile and aiChatProfile
    const liveItems: MaskingVisibleConnectionItem[] = [{ connection: fakeConnection("conn-prod", "Prod"), groupPath: "", mcpVisible: true, databaseScope: "all", allowedDatabases: [] }];
    expect(countDeletedConnectionMaskingBindings(split, liveItems)).toBe(2);
    const cleaned = removeDeletedConnectionMaskingBindings(split, liveItems);
    expect(countDeletedConnectionMaskingBindings(cleaned, liveItems)).toBe(0);
    expect(resolveChannelMaskingProfile(cleaned, "mcp").exemptScopes).toEqual([]);
    expect(resolveChannelMaskingProfile(cleaned, "ai_chat").exemptScopes).toEqual([{ connectionId: "conn-prod", databaseMode: "selected", databases: ["staging"] }]);

    // 4. Sync from AI Chat -> MCP copies rules & exemptions while preserving target's own enabled toggle
    const mcpDisabled = updateEditingMaskingProfile(cleaned, "mcp", { enabled: false });
    const syncedMcp = syncChannelMaskingProfile(mcpDisabled, "mcp");
    expect(resolveChannelMaskingProfile(syncedMcp, "mcp").enabled).toBe(false);
    expect(resolveChannelMaskingProfile(syncedMcp, "mcp").customRules[0].id).toBe("ai-drop-salary");
    expect(resolveChannelMaskingProfile(syncedMcp, "mcp").exemptScopes).toEqual([{ connectionId: "conn-prod", databaseMode: "selected", databases: ["staging"] }]);

    // 5. Merge back to unified using AI Chat baseline preserves channel switches (`applyToMcp=false`, `applyToAiChat=true`, `enabled=true`)
    const merged = mergePerChannelPolicyToUnified(syncedMcp, "ai_chat");
    expect(merged.channelMode).toBe("unified");
    expect(merged.enabled).toBe(true);
    expect(merged.applyToMcp).toBe(false);
    expect(merged.applyToAiChat).toBe(true);
    expect(merged.customRules[0].id).toBe("ai-drop-salary");
    expect(merged.mcpProfile).toBeUndefined();
    expect(merged.aiChatProfile).toBeUndefined();
  });

  it("matches backend fail-closed semantics on multi-sensitive computed expressions and skips Chinese ID cards in bank_card value scan", () => {
    const policy = normalizeMcpMaskingPolicy({
      enabled: true,
      builtinRules: normalizeMcpMaskingPolicy({ enabled: true }).builtinRules.map((rule) => (rule.id === "id_card" ? { ...rule, enabled: false } : rule)),
      customRules: [
        {
          id: "card-wildcard",
          enabled: true,
          scopeMode: "all",
          scopes: [],
          matchMode: "column_wildcard",
          pattern: "card*",
          action: { type: "partial_mask", prefixKeep: 3, suffixKeep: 1, maskChar: "*" },
        },
      ],
    });

    const snapshot: McpMaskingSqlPreviewSnapshot = {
      columns: ["info_fwd", "info_rev", "card_secret_json", "merged_info", "merged_card_info", "agg_mobile", "id_card", "remark"],
      columnTypes: ["varchar", "varchar", "json", "varchar", "varchar", "varchar", "varchar", "varchar"],
      rows: [["13800138000 | Passw0rd!2024", "Passw0rd!2024 | 13800138000", '{"card_no":"6222 0212 3456 7890","secret_value":"plain-secret"}', "13800138000-ext", "6222 0212 3456 7890-tag", "13800138000,10086", "44030119951212002X", "id=44030119951212002X card=4532123456780366"]],
      columnLineages: [
        {
          resultName: "info_fwd",
          referencedColumns: [
            ["customer_profile", "mobile"],
            ["customer_profile", "login_password"],
          ],
          isDirect: false,
          isPureCount: false,
          isConstant: false,
        },
        {
          resultName: "info_rev",
          referencedColumns: [
            ["customer_profile", "login_password"],
            ["customer_profile", "mobile"],
          ],
          isDirect: false,
          isPureCount: false,
          isConstant: false,
        },
        {
          resultName: "card_secret_json",
          referencedColumns: [
            ["payment_credential", "card_no"],
            ["payment_credential", "secret_value"],
          ],
          isDirect: false,
          isPureCount: false,
          isConstant: false,
        },
        { resultName: "merged_info", referencedColumns: [["customer_profile", "mobile"]], isDirect: false, isPureCount: false, isConstant: false },
        { resultName: "merged_card_info", referencedColumns: [["payment_credential", "card_no"]], isDirect: false, isPureCount: false, isConstant: false },
        { resultName: "agg_mobile", referencedColumns: [["customer_profile", "mobile"]], isDirect: false, isPureCount: false, isConstant: false, disableValueScanFallback: true },
        { resultName: "id_card", sourceTable: "customer_profile", sourceColumn: "id_card", isDirect: true, isPureCount: false, isConstant: false },
        { resultName: "remark", sourceTable: "customer_profile", sourceColumn: "remark", isDirect: true, isPureCount: false, isConstant: false },
      ],
      executionTimeMs: 2,
    };

    const evaluated = evaluateTabularPreview(policy, "local-mysql", "bb", snapshot);
    expect(evaluated.maskedRows[0]).toEqual(["******", "******", "******", "138****8000-ext", "******", "******", "44030119951212002X", "id=44030119951212002X card=4532********0366"]);

    // Unconditional failClosedReason blocks in Playground even when strictMode is false (while exempt DBs stay passthrough)
    const depthBlocked = evaluateTabularPreview(policy, "local-mysql", "bb", {
      ...snapshot,
      failClosedReason: "SQL subquery nesting exceeded masking lineage safety depth limit (16).",
    });
    expect(depthBlocked.strictBlockedReason).toContain("depth limit (16)");
    expect(depthBlocked.maskedRows).toEqual([]);

    const exemptPolicy = normalizeMcpMaskingPolicy({
      ...policy,
      exemptScopes: [{ connectionId: "local-mysql", databaseMode: "selected", databases: ["sandbox_db"] }],
    });
    const exemptDepth = evaluateTabularPreview(exemptPolicy, "local-mysql", "sandbox_db", {
      ...snapshot,
      failClosedReason: "SQL subquery nesting exceeded masking lineage safety depth limit (16).",
    });
    expect(exemptDepth.exempt).toBe(true);
    expect(exemptDepth.strictBlockedReason).toBeNull();
  });
});
