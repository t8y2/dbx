import { describe, expect, it } from "vitest";
import {
  createVirtualForeignKeyRuleId,
  exportPortableVirtualForeignKeyBundle,
  formatVirtualForeignKeyEndpoint,
  isVirtualForeignKeyIdentifierCaseSensitive,
  isVirtualForeignKeyName,
  mergeVirtualForeignKeyRules,
  normalizeVirtualForeignKeyRules,
  parsePortableVirtualForeignKeyBundle,
  upsertVirtualForeignKeyRule,
  virtualForeignKeyRuleIdFromName,
  virtualForeignKeysForConnection,
  virtualForeignKeysForTable,
  virtualForeignKeysTouchingTable,
  type VirtualForeignKeyRule,
} from "@/lib/dataGrid/virtualForeignKeys";

describe("virtualForeignKeys normalization and storage", () => {
  it("normalizes single-column rules, drops exact self-references, and merges reversed pairs into bidirectional", () => {
    const normalized = normalizeVirtualForeignKeyRules([
      {
        connectionId: "conn-1",
        source: { database: "app", schema: "public", table: "orders", columns: ["customer_id"] },
        target: { database: "app", schema: "public", table: "customers", columns: ["id"] },
        bidirectional: false,
      },
      {
        connectionId: "conn-1",
        source: { database: "app", schema: "public", table: "customers", columns: ["id"] },
        target: { database: "app", schema: "public", table: "orders", columns: ["customer_id"] },
        bidirectional: false,
        note: "Order customer relation",
      },
      {
        connectionId: "conn-1",
        source: { table: "orders", columns: ["id"] },
        target: { table: "orders", columns: ["id"] },
        bidirectional: true,
      },
    ]);

    expect(normalized).toHaveLength(1);
    expect(normalized[0]?.bidirectional).toBe(true);
    expect(normalized[0]?.note).toBe("Order customer relation");
    expect(normalized[0]?.id).toMatch(/^vfk_/);
  });

  it("preserves distinct quoted mixed-case identifiers in PostgreSQL and default storage", () => {
    const quotedRule = {
      connectionId: "pg-1",
      source: { database: "app", schema: "public", table: "orders", columns: ["CustomerID"] },
      target: { database: "app", schema: "public", table: "vip_customers", columns: ["ID"] },
      bidirectional: false,
      note: "Quoted mixed-case column",
    };
    const lowerRule = {
      connectionId: "pg-1",
      source: { database: "app", schema: "public", table: "orders", columns: ["customerid"] },
      target: { database: "app", schema: "public", table: "legacy_customers", columns: ["id"] },
      bidirectional: false,
      note: "Lowercase column",
    };

    expect(createVirtualForeignKeyRuleId("pg-1", quotedRule.source, quotedRule.target)).not.toBe(createVirtualForeignKeyRuleId("pg-1", lowerRule.source, lowerRule.target));

    const normalizedDefault = normalizeVirtualForeignKeyRules([quotedRule, lowerRule]);
    expect(normalizedDefault).toHaveLength(2);

    const pgOpts = { databaseType: "postgres" as const };
    const afterFirst = upsertVirtualForeignKeyRule([], quotedRule, pgOpts);
    const afterSecond = upsertVirtualForeignKeyRule(afterFirst, lowerRule, pgOpts);
    expect(afterSecond).toHaveLength(2);

    const mergedPg = mergeVirtualForeignKeyRules(
      afterFirst,
      "pg-1",
      [
        {
          source: { database: "app", schema: "public", table: "vip_customers", columns: ["id"] },
          target: { database: "app", schema: "public", table: "orders", columns: ["customerid"] },
          bidirectional: false,
        },
      ],
      pgOpts,
    );
    expect(mergedPg.added).toBe(1);
    expect(mergedPg.upgraded).toBe(0);
    expect(mergedPg.rules).toHaveLength(2);

    const distinctSameTable = parsePortableVirtualForeignKeyBundle(
      JSON.stringify([
        {
          source: { schema: "public", table: "orders", columns: ["CustomerID"] },
          target: { schema: "public", table: "orders", columns: ["customerid"] },
        },
      ]),
      pgOpts,
    );
    expect(distinctSameTable.error).toBeUndefined();
    expect(distinctSameTable.rules).toHaveLength(1);
  });

  it("folds identifiers case-insensitively for MySQL/SQLite and honors case-sensitive collations", () => {
    expect(isVirtualForeignKeyIdentifierCaseSensitive({ databaseType: "postgres" })).toBe(true);
    expect(isVirtualForeignKeyIdentifierCaseSensitive({ databaseType: "oracle" })).toBe(true);
    expect(isVirtualForeignKeyIdentifierCaseSensitive({ databaseType: "h2" })).toBe(true);
    expect(isVirtualForeignKeyIdentifierCaseSensitive({ databaseType: "mysql" })).toBe(false);
    expect(isVirtualForeignKeyIdentifierCaseSensitive({ databaseType: "sqlite" })).toBe(false);
    expect(isVirtualForeignKeyIdentifierCaseSensitive({ databaseType: "sqlserver" })).toBe(false);
    expect(isVirtualForeignKeyIdentifierCaseSensitive({ databaseType: "sqlserver", databaseInfo: { serverCollation: "SQL_Latin1_General_CP1_CS_AS" } })).toBe(true);
    expect(isVirtualForeignKeyIdentifierCaseSensitive({ databaseType: "mysql", databaseInfo: { quotedIdentifierCase: "mixed" } })).toBe(true);

    const mysqlOpts = { databaseType: "mysql" as const };
    const normalizedMysql = normalizeVirtualForeignKeyRules(
      [
        {
          connectionId: "mysql-1",
          source: { database: "shop", table: "orders", columns: ["customer_id"] },
          target: { database: "shop", table: "customers", columns: ["id"] },
          bidirectional: false,
        },
        {
          connectionId: "mysql-1",
          source: { database: "SHOP", table: "CUSTOMERS", columns: ["ID"] },
          target: { database: "SHOP", table: "ORDERS", columns: ["CUSTOMER_ID"] },
          bidirectional: false,
        },
      ],
      mysqlOpts,
    );
    expect(normalizedMysql).toHaveLength(1);
    expect(normalizedMysql[0]?.bidirectional).toBe(true);

    expect(parsePortableVirtualForeignKeyBundle(JSON.stringify([{ source: { table: "orders", columns: ["id"] }, target: { table: "ORDERS", columns: ["ID"] } }]), mysqlOpts).error).toContain("same column");
  });

  it("upserts new rules and upgrades existing direction when adding reverse", () => {
    const afterFirst = upsertVirtualForeignKeyRule([], {
      connectionId: "conn-1",
      source: { schema: "public", table: "ds_order", columns: ["customer_id"] },
      target: { schema: "public", table: "ds_customer", columns: ["id"] },
      bidirectional: false,
    });
    expect(afterFirst).toHaveLength(1);
    expect(afterFirst[0]?.bidirectional).toBe(false);

    const afterReverse = upsertVirtualForeignKeyRule(afterFirst, {
      connectionId: "conn-1",
      source: { schema: "public", table: "ds_customer", columns: ["id"] },
      target: { schema: "public", table: "ds_order", columns: ["customer_id"] },
      bidirectional: false,
    });
    expect(afterReverse).toHaveLength(1);
    expect(afterReverse[0]?.bidirectional).toBe(true);
  });
});

describe("virtualForeignKeysForTable projection", () => {
  const rules: VirtualForeignKeyRule[] = normalizeVirtualForeignKeyRules([
    {
      id: "rule-order-customer",
      connectionId: "pg-1",
      source: { database: "shop", schema: "public", table: "orders", columns: ["customer_id"] },
      target: { database: "shop", schema: "crm", table: "customers", columns: ["id"] },
      bidirectional: true,
    },
    {
      id: "rule-invoice-customer",
      connectionId: "pg-1",
      source: { database: "shop", schema: "billing", table: "invoices", columns: ["customer_id"] },
      target: { database: "shop", schema: "crm", table: "customers", columns: ["id"] },
      bidirectional: true,
    },
    {
      id: "rule-mysql-cross-db",
      connectionId: "mysql-1",
      source: { database: "trade_db", table: "t_order", columns: ["user_id"] },
      target: { database: "account_db", table: "t_user", columns: ["id"] },
      bidirectional: true,
    },
  ]);

  it("projects forward and bidirectional multi-target edges for PostgreSQL with exact identifier matching", () => {
    const forward = virtualForeignKeysForTable(rules, {
      connectionId: "pg-1",
      database: "shop",
      schema: "public",
      tableName: "orders",
      databaseTreeHierarchy: false,
      databaseType: "postgres",
    });
    expect(forward).toHaveLength(1);
    expect(forward[0]).toMatchObject({
      column: "customer_id",
      ref_schema: "crm",
      ref_table: "customers",
      ref_column: "id",
    });
    expect(isVirtualForeignKeyName(forward[0]?.name)).toBe(true);
    expect(virtualForeignKeyRuleIdFromName(forward[0]?.name)).toBe("rule-order-customer");

    expect(
      virtualForeignKeysForTable(rules, {
        connectionId: "pg-1",
        database: "shop",
        schema: "public",
        tableName: "Orders",
        databaseTreeHierarchy: false,
        databaseType: "postgres",
      }),
    ).toEqual([]);

    const reverse = virtualForeignKeysForTable(rules, {
      connectionId: "pg-1",
      database: "shop",
      schema: "crm",
      tableName: "customers",
      databaseTreeHierarchy: false,
      databaseType: "postgres",
    });
    expect(reverse.map((fk) => `${fk.column}->${fk.ref_schema}.${fk.ref_table}.${fk.ref_column}`)).toEqual(["id->public.orders.customer_id", "id->billing.invoices.customer_id"]);
  });

  it("keeps distinct edges when PostgreSQL table has both quoted mixed-case and lowercase columns", () => {
    const mixedRules = normalizeVirtualForeignKeyRules([
      {
        connectionId: "pg-1",
        source: { database: "shop", schema: "public", table: "orders", columns: ["CustomerID"] },
        target: { database: "shop", schema: "public", table: "customers", columns: ["id"] },
        bidirectional: false,
      },
      {
        connectionId: "pg-1",
        source: { database: "shop", schema: "public", table: "orders", columns: ["customerid"] },
        target: { database: "shop", schema: "public", table: "customers", columns: ["id"] },
        bidirectional: false,
      },
    ]);

    const projected = virtualForeignKeysForTable(mixedRules, {
      connectionId: "pg-1",
      database: "shop",
      schema: "public",
      tableName: "orders",
      databaseTreeHierarchy: false,
      databaseType: "postgres",
    });
    expect(projected.map((fk) => fk.column)).toEqual(["CustomerID", "customerid"]);
  });

  it("projects cross-database ref_schema for MySQL database-tree hierarchy", () => {
    const forward = virtualForeignKeysForTable(rules, {
      connectionId: "mysql-1",
      database: "TRADE_DB",
      schema: "",
      tableName: "T_ORDER",
      databaseTreeHierarchy: true,
      databaseType: "mysql",
    });
    expect(forward).toHaveLength(1);
    expect(forward[0]).toMatchObject({
      column: "user_id",
      ref_schema: "account_db",
      ref_table: "t_user",
      ref_column: "id",
    });

    const reverse = virtualForeignKeysForTable(rules, {
      connectionId: "mysql-1",
      database: "account_db",
      schema: "",
      tableName: "t_user",
      databaseTreeHierarchy: true,
      databaseType: "mysql",
    });
    expect(reverse).toHaveLength(1);
    expect(reverse[0]).toMatchObject({
      column: "id",
      ref_schema: "trade_db",
      ref_table: "t_order",
      ref_column: "user_id",
    });
  });

  it("does not leak rules across different connections or schemas", () => {
    expect(
      virtualForeignKeysForTable(rules, {
        connectionId: "pg-other",
        database: "shop",
        schema: "public",
        tableName: "orders",
        databaseTreeHierarchy: false,
        databaseType: "postgres",
      }),
    ).toEqual([]);

    expect(
      virtualForeignKeysForTable(rules, {
        connectionId: "pg-1",
        database: "shop",
        schema: "archive",
        tableName: "orders",
        databaseTreeHierarchy: false,
        databaseType: "postgres",
      }),
    ).toEqual([]);

    expect(virtualForeignKeysForConnection(rules, "pg-1")).toHaveLength(2);
    expect(
      virtualForeignKeysTouchingTable(rules, {
        connectionId: "pg-1",
        database: "shop",
        schema: "crm",
        tableName: "customers",
        databaseTreeHierarchy: false,
        databaseType: "postgres",
      }),
    ).toHaveLength(2);
  });
});

describe("portable JSON bundle import and export", () => {
  it("round-trips portable JSON and merges cleanly into a connection", () => {
    const initial = normalizeVirtualForeignKeyRules([
      {
        connectionId: "conn-a",
        source: { schema: "PUBLIC", table: "DS_ORDER", columns: ["CUSTOMER_ID"] },
        target: { schema: "PUBLIC", table: "DS_CUSTOMER", columns: ["ID"] },
        bidirectional: false,
        note: "Order customer",
      },
      {
        connectionId: "conn-b",
        source: { table: "logs", columns: ["actor_id"] },
        target: { table: "users", columns: ["id"] },
        bidirectional: false,
      },
    ]);

    const exported = exportPortableVirtualForeignKeyBundle(virtualForeignKeysForConnection(initial, "conn-a"));
    const parsed = parsePortableVirtualForeignKeyBundle(exported);
    expect(parsed.error).toBeUndefined();
    expect(parsed.rules).toHaveLength(1);
    expect(formatVirtualForeignKeyEndpoint(parsed.rules[0]!.source)).toBe("PUBLIC.DS_ORDER.CUSTOMER_ID");

    const merged = mergeVirtualForeignKeyRules(initial, "conn-a", [
      ...parsed.rules,
      {
        source: { schema: "PUBLIC", table: "DS_CUSTOMER", columns: ["ID"] },
        target: { schema: "PUBLIC", table: "DS_ORDER", columns: ["CUSTOMER_ID"] },
        bidirectional: false,
      },
      {
        source: { schema: "PUBLIC", table: "DS_PAYMENT", columns: ["ORDER_ID"] },
        target: { schema: "PUBLIC", table: "DS_ORDER", columns: ["ID"] },
        bidirectional: true,
      },
    ]);

    expect(merged.added).toBe(1);
    expect(merged.upgraded).toBe(1);
    expect(virtualForeignKeysForConnection(merged.rules, "conn-a")).toHaveLength(2);
    expect(virtualForeignKeysForConnection(merged.rules, "conn-a")[0]?.bidirectional).toBe(true);
    expect(virtualForeignKeysForConnection(merged.rules, "conn-b")).toHaveLength(1);
  });

  it("rejects invalid JSON, unsupported versions, unknown fields, and self-references", () => {
    expect(parsePortableVirtualForeignKeyBundle("{not-json").error).toBeTruthy();
    expect(parsePortableVirtualForeignKeyBundle(JSON.stringify({ version: 2, rules: [] })).error).toContain("Unsupported version");
    expect(parsePortableVirtualForeignKeyBundle(JSON.stringify([{ source: { table: "orders", columns: ["id"], extra: "bad" }, target: { table: "users", columns: ["id"] } }])).error).toContain('unsupported field "extra"');
    expect(parsePortableVirtualForeignKeyBundle(JSON.stringify([{ source: { table: "orders", columns: ["id"] }, target: { table: "orders", columns: ["id"] } }])).error).toContain("same column");
  });

  it("supports composite multi-column virtual foreign keys across normalization, projection, dedup, and JSON round-trip", () => {
    const normalized = normalizeVirtualForeignKeyRules(
      [
        {
          connectionId: "pg-1",
          source: { database: "app", schema: "public", table: "orders", columns: ["tenant_id", "customer_id"] },
          target: { database: "app", schema: "crm", table: "customers", columns: ["tenant_id", "id"] },
          bidirectional: false,
          note: "Composite tenant customer",
        },
        // Same composite mapping in reversed pair order must deduplicate
        {
          connectionId: "pg-1",
          source: { database: "app", schema: "public", table: "orders", columns: ["customer_id", "tenant_id"] },
          target: { database: "app", schema: "crm", table: "customers", columns: ["id", "tenant_id"] },
          bidirectional: false,
        },
        // Reverse direction in different column order must upgrade to bidirectional
        {
          connectionId: "pg-1",
          source: { database: "app", schema: "crm", table: "customers", columns: ["id", "tenant_id"] },
          target: { database: "app", schema: "public", table: "orders", columns: ["customer_id", "tenant_id"] },
          bidirectional: false,
        },
        // Multi-tenant self-table composite FK is valid
        {
          connectionId: "pg-1",
          source: { database: "app", schema: "public", table: "employees", columns: ["tenant_id", "manager_id"] },
          target: { database: "app", schema: "public", table: "employees", columns: ["tenant_id", "id"] },
          bidirectional: false,
        },
        // Invalid cases that must be dropped: identity self-ref, duplicate column, mismatched count
        {
          connectionId: "pg-1",
          source: { database: "app", schema: "public", table: "orders", columns: ["tenant_id", "customer_id"] },
          target: { database: "app", schema: "public", table: "orders", columns: ["tenant_id", "customer_id"] },
          bidirectional: false,
        },
        {
          connectionId: "pg-1",
          source: { database: "app", schema: "public", table: "orders", columns: ["tenant_id", "tenant_id"] },
          target: { database: "app", schema: "crm", table: "customers", columns: ["tenant_id", "id"] },
          bidirectional: false,
        },
        {
          connectionId: "pg-1",
          source: { database: "app", schema: "public", table: "orders", columns: ["tenant_id", "customer_id"] },
          target: { database: "app", schema: "crm", table: "customers", columns: ["id"] },
          bidirectional: false,
        },
      ],
      { databaseType: "postgres" },
    );

    expect(normalized).toHaveLength(2);
    const orderCustomer = normalized[0]!;
    expect(orderCustomer.bidirectional).toBe(true);
    expect(orderCustomer.source.columns).toEqual(["tenant_id", "customer_id"]);
    expect(orderCustomer.target.columns).toEqual(["tenant_id", "id"]);
    expect(formatVirtualForeignKeyEndpoint(orderCustomer.source)).toBe("app.public.orders.(tenant_id, customer_id)");
    expect(formatVirtualForeignKeyEndpoint(orderCustomer.target)).toBe("app.crm.customers.(tenant_id, id)");

    const forward = virtualForeignKeysForTable(normalized, {
      connectionId: "pg-1",
      database: "app",
      schema: "public",
      tableName: "orders",
      databaseTreeHierarchy: false,
      databaseType: "postgres",
    });
    expect(forward).toHaveLength(2);
    expect(forward[0]?.name).toBe(forward[1]?.name);
    expect(forward.map((fk) => `${fk.column}->${fk.ref_schema}.${fk.ref_table}.${fk.ref_column}`)).toEqual(["tenant_id->crm.customers.tenant_id", "customer_id->crm.customers.id"]);

    const reverse = virtualForeignKeysForTable(normalized, {
      connectionId: "pg-1",
      database: "app",
      schema: "crm",
      tableName: "customers",
      databaseTreeHierarchy: false,
      databaseType: "postgres",
    });
    expect(reverse).toHaveLength(2);
    expect(reverse[0]?.name).toBe(reverse[1]?.name);
    expect(reverse.map((fk) => `${fk.column}->${fk.ref_schema}.${fk.ref_table}.${fk.ref_column}`)).toEqual(["tenant_id->public.orders.tenant_id", "id->public.orders.customer_id"]);

    const exported = exportPortableVirtualForeignKeyBundle(normalized);
    const parsed = parsePortableVirtualForeignKeyBundle(exported, { databaseType: "postgres" });
    expect(parsed.error).toBeUndefined();
    expect(parsed.rules).toHaveLength(2);
    expect(parsed.rules[0]?.source.columns).toEqual(["tenant_id", "customer_id"]);

    expect(parsePortableVirtualForeignKeyBundle(JSON.stringify([{ source: { table: "orders", columns: ["a", "b"] }, target: { table: "customers", columns: ["a"] } }])).error).toContain("same number");
    expect(parsePortableVirtualForeignKeyBundle(JSON.stringify([{ source: { table: "orders", columns: ["a", "A"] }, target: { table: "customers", columns: ["x", "y"] } }]), { databaseType: "mysql" }).error).toContain("duplicate columns");
    expect(parsePortableVirtualForeignKeyBundle(JSON.stringify([{ source: { table: "orders", columns: [] }, target: { table: "customers", columns: ["id"] } }])).error).toContain("non-empty array");
  });
});

describe("ShardingSphere sharded table and database virtual foreign keys", () => {
  it("matches sharded child tables to single parent and resolves co-sharded binding tables across databases", () => {
    const rules = normalizeVirtualForeignKeyRules(
      [
        {
          id: "vfk_sharded_order_user",
          connectionId: "mysql-sharding",
          source: { database: "ds_${0..3}", table: "t_order_${0..15}", columns: ["user_id"] },
          target: { database: "ds_common", table: "t_user", columns: ["id"] },
          bidirectional: true,
          note: "Sharded orders -> broadcast users",
        },
        {
          id: "vfk_binding_order_item",
          connectionId: "mysql-sharding",
          source: { database: "ds_$->{0..3}", table: "t_order_$->{0..15}", columns: ["tenant_id", "order_id"] },
          target: { database: "ds_$->{0..3}", table: "t_order_item_$->{0..15}", columns: ["tenant_id", "order_id"] },
          bidirectional: true,
          note: "ShardingSphere binding tables (composite key)",
        },
      ],
      { databaseType: "mysql" },
    );
    expect(rules).toHaveLength(2);

    const fromOrderShard = virtualForeignKeysForTable(rules, {
      connectionId: "mysql-sharding",
      database: "ds_2",
      schema: "",
      tableName: "t_order_7",
      databaseTreeHierarchy: true,
      databaseType: "mysql",
    });
    expect(fromOrderShard.map((fk) => `${fk.column}->${fk.ref_schema}.${fk.ref_table}.${fk.ref_column}`)).toEqual(["user_id->ds_common.t_user.id", "tenant_id->ds_2.t_order_item_7.tenant_id", "order_id->ds_2.t_order_item_7.order_id"]);
    // Composite binding FK keeps shared name across both columns
    expect(fromOrderShard[1]?.name).toBe(fromOrderShard[2]?.name);

    // Reverse jump from binding table ds_2.t_order_item_7 deterministically resolves back to ds_2.t_order_7
    const fromItemShard = virtualForeignKeysForTable(rules, {
      connectionId: "mysql-sharding",
      database: "ds_2",
      schema: "",
      tableName: "t_order_item_7",
      databaseTreeHierarchy: true,
      databaseType: "mysql",
    });
    expect(fromItemShard.map((fk) => `${fk.column}->${fk.ref_schema}.${fk.ref_table}.${fk.ref_column}`)).toEqual(["tenant_id->ds_2.t_order_7.tenant_id", "order_id->ds_2.t_order_7.order_id"]);

    // Out-of-range shard does not match
    expect(
      virtualForeignKeysForTable(rules, {
        connectionId: "mysql-sharding",
        database: "ds_9",
        schema: "",
        tableName: "t_order_7",
        databaseTreeHierarchy: true,
        databaseType: "mysql",
      }),
    ).toEqual([]);

    // Reverse from broadcast t_user to 4*16=64 shards exceeds unbound expansion cap and never leaks raw patterns
    const fromUser = virtualForeignKeysForTable(rules, {
      connectionId: "mysql-sharding",
      database: "ds_common",
      schema: "",
      tableName: "t_user",
      databaseTreeHierarchy: true,
      databaseType: "mysql",
    });
    expect(fromUser).toEqual([]);
  });

  it("expands small finite single-db sharded reverse targets with distinct FK names per shard", () => {
    const rules = normalizeVirtualForeignKeyRules([
      {
        id: "vfk_small_shards",
        connectionId: "pg-1",
        source: { database: "app", schema: "public", table: "t_order_${0..2}", columns: ["tenant_id", "customer_id"] },
        target: { database: "app", schema: "public", table: "customers", columns: ["tenant_id", "id"] },
        bidirectional: true,
      },
    ]);

    const reverse = virtualForeignKeysForTable(rules, {
      connectionId: "pg-1",
      database: "app",
      schema: "public",
      tableName: "customers",
      databaseTreeHierarchy: false,
      databaseType: "postgres",
    });
    expect(reverse).toHaveLength(6);
    expect([...new Set(reverse.map((fk) => fk.ref_table))]).toEqual(["t_order_0", "t_order_1", "t_order_2"]);
    // Each expanded shard has its own composite FK name while still mapping back to the rule id
    const uniqueNames = [...new Set(reverse.map((fk) => fk.name))];
    expect(uniqueNames).toHaveLength(3);
    for (const name of uniqueNames) {
      expect(virtualForeignKeyRuleIdFromName(name)).toBe("vfk_small_shards");
    }
  });

  it("rejects malformed shard patterns in normalization and portable JSON import", () => {
    expect(
      normalizeVirtualForeignKeyRules([
        {
          connectionId: "mysql-1",
          source: { database: "ds_${0..3", table: "t_order_${0..15}", columns: ["user_id"] },
          target: { database: "ds_common", table: "t_user", columns: ["id"] },
          bidirectional: true,
        },
        {
          connectionId: "mysql-1",
          source: { table: "*", columns: ["user_id"] },
          target: { table: "t_user", columns: ["id"] },
          bidirectional: true,
        },
      ]),
    ).toEqual([]);

    expect(parsePortableVirtualForeignKeyBundle(JSON.stringify([{ source: { table: "t_order_${0..15", columns: ["user_id"] }, target: { table: "t_user", columns: ["id"] } }])).error).toContain("invalid shard pattern");
  });
});
