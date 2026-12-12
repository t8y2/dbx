import { describe, expect, it } from "vitest";
import type { ConnectionConfig, SidebarLayout, TunnelProfile } from "@/types/database";
import { buildConnectionConfigBundle, parseConnectionConfigObject, prepareConnectionConfigImport, scrubConnectionForPlaintextExport, scrubTunnelProfileForPlaintextExport, selectConnectionConfigBundle, snapshotConnectionsForExport } from "./connectionConfigTransfer";
import { sqlServerAuthentication } from "./sqlServerAuthentication";

function conn(id: string, name: string, extras: Partial<ConnectionConfig> = {}): ConnectionConfig {
  return {
    id,
    name,
    db_type: "mysql",
    host: "127.0.0.1",
    port: 3306,
    username: "root",
    password: "secret",
    ...extras,
  };
}

const layout: SidebarLayout = {
  groups: [
    { id: "prod", name: "Prod", collapsed: false },
    { id: "dev", name: "Dev", collapsed: false },
  ],
  order: [
    {
      type: "group",
      id: "prod",
      children: [
        { type: "connection", id: "a" },
        { type: "connection", id: "b" },
      ],
    },
    {
      type: "group",
      id: "dev",
      children: [{ type: "connection", id: "c" }],
    },
    { type: "connection", id: "d" },
  ],
};

const tunnel1 = { type: "ssh", id: "tunnel-1", host: "bastion-1", port: 22, user: "root" } as TunnelProfile;
const tunnel2 = { type: "ssh", id: "tunnel-2", host: "bastion-2", port: 22, user: "root" } as TunnelProfile;

describe("connectionConfigTransfer", () => {
  it("filters connections, empty groups, and unused tunnel profiles", () => {
    const connections = [
      conn("a", "A", { transport_layers: [{ type: "ssh", id: "layer-a", host: "", port: 22, user: "", profile_id: "tunnel-1" }] }),
      conn("b", "B", { transport_layers: [{ type: "ssh", id: "layer-b", host: "", port: 22, user: "", profile_id: "tunnel-2" }] }),
      conn("c", "C", { transport_layers: [{ type: "ssh", id: "layer-c", host: "", port: 22, user: "", profile_id: "tunnel-1" }] }),
      conn("d", "D"),
    ];

    const bundle = buildConnectionConfigBundle(connections, layout, [tunnel1, tunnel2], ["a", "c"]);
    expect(bundle.connections.map((connection) => connection.id)).toEqual(["a", "c"]);
    expect(bundle.layout?.groups.map((group) => group.name)).toEqual(["Prod", "Dev"]);
    expect(bundle.tunnelProfiles?.map((profile) => profile.id)).toEqual(["tunnel-1"]);
    expect(bundle.connections.some((connection) => connection.id === "b")).toBe(false);
  });

  it("keeps a shared tunnel profile only once", () => {
    const connections = [conn("a", "A", { transport_layers: [{ type: "ssh", id: "layer-a", host: "", port: 22, user: "", profile_id: "tunnel-1" }] }), conn("c", "C", { transport_layers: [{ type: "ssh", id: "layer-c", host: "", port: 22, user: "", profile_id: "tunnel-1" }] })];
    const bundle = buildConnectionConfigBundle(connections, null, [tunnel1, tunnel1, tunnel2], ["a", "c"]);
    expect(bundle.tunnelProfiles).toEqual([tunnel1]);
  });

  it("exports the full set when no selection is provided", () => {
    const connections = [conn("a", "A"), conn("b", "B"), conn("c", "C"), conn("d", "D")];
    const bundle = buildConnectionConfigBundle(connections, layout, [tunnel1], undefined);
    expect(bundle.connections.map((connection) => connection.id)).toEqual(["a", "b", "c", "d"]);
    expect(bundle.layout?.order.some((entry) => entry.type === "connection" && entry.id === "d")).toBe(true);
  });

  it("snapshots inherited timeouts before filtering", () => {
    const exported = snapshotConnectionsForExport(
      [
        conn("a", "A", {
          connect_timeout_inherit: true,
          connect_timeout_secs: 99,
          query_timeout_inherit: true,
          query_timeout_secs: 99,
          write_timeout_inherit: true,
          write_timeout_secs: 99,
          idle_disconnect_inherit: true,
          idle_disconnect_secs: 99,
          keepalive_interval_inherit: true,
          keepalive_interval_secs: 99,
        }),
      ],
      {
        connectTimeoutSecs: () => 7,
        queryTimeoutSecs: () => 12,
        writeTimeoutSecs: () => 15,
        idleDisconnectSecs: () => 120,
        keepaliveIntervalSecs: () => 45,
      },
    );
    expect(exported[0]).toMatchObject({
      connect_timeout_secs: 7,
      connect_timeout_inherit: true,
      query_timeout_secs: 12,
      query_timeout_inherit: true,
      write_timeout_secs: 15,
      write_timeout_inherit: true,
      idle_disconnect_secs: 120,
      idle_disconnect_inherit: true,
      keepalive_interval_secs: 45,
      keepalive_interval_inherit: true,
    });
  });

  it("preserves the per-connection automatic table loading opt-in", () => {
    const source = conn("large-schema", "Large schema", { sidebar_auto_load_all_tables: true });
    const serialized = JSON.parse(JSON.stringify(buildConnectionConfigBundle([source], null, [])));
    const parsed = parseConnectionConfigObject(serialized);
    const imported = prepareConnectionConfigImport(parsed, [], [], () => "imported-id");

    expect(parsed.connections[0].sidebar_auto_load_all_tables).toBe(true);
    expect(imported.connections[0]).toMatchObject({ id: "imported-id", sidebar_auto_load_all_tables: true });
  });

  it("keeps the fixed SSH local port through snapshot, plaintext scrub, and import", () => {
    const source = conn("tunnelled", "Tunnelled", { transport_layers: [{ type: "ssh", id: "layer", host: "bastion", port: 22, user: "root", password: "ssh-password", local_port: 4059 }] });
    const snapshot = snapshotConnectionsForExport([source], { connectTimeoutSecs: () => 7, queryTimeoutSecs: () => 12 });
    const scrubbed = scrubConnectionForPlaintextExport(snapshot[0]);
    const serialized = JSON.parse(JSON.stringify(buildConnectionConfigBundle([scrubbed], null, [])));
    const imported = prepareConnectionConfigImport(parseConnectionConfigObject(serialized), [], [], () => "imported-id");

    expect(snapshot[0].transport_layers?.[0]).toMatchObject({ local_port: 4059 });
    expect(scrubbed.transport_layers?.[0]).toMatchObject({ local_port: 4059, password: "" });
    expect(imported.connections[0].transport_layers?.[0]).toMatchObject({ local_port: 4059, host: "bastion" });
  });

  it("keeps stable ids and removes secrets from plaintext exports", () => {
    const exported = scrubConnectionForPlaintextExport(
      conn("stable", "A", {
        password: "db-password",
        init_script: "CREATE USER secret",
        connection_string: "postgres://user:password@host/db",
        url_params: "applicationName=dbx&PASSWORD=url-password&sslmode=require",
        connection_secrets: { api_token: "plugin-token" },
        transport_layers: [{ type: "ssh", id: "layer", host: "bastion", port: 22, user: "root", password: "ssh-password", key_passphrase: "key-password" }],
        external_config: { auth: { password: "nested-password" }, safe: "value" },
      }),
    );
    expect(exported.id).toBe("stable");
    expect(exported.password).toBe("");
    expect(exported.connection_secrets).toEqual({});
    expect(JSON.stringify(exported)).not.toContain("db-password");
    expect(JSON.stringify(exported)).not.toContain("nested-password");
    expect(JSON.stringify(exported)).not.toContain("plugin-token");
    expect(exported.url_params).toBe("applicationName=dbx&PASSWORD=&sslmode=require");
    expect(JSON.stringify(exported)).not.toContain("url-password");
    expect(scrubTunnelProfileForPlaintextExport({ type: "http_tunnel", id: "t", url: "https://example", token: "token" })).toMatchObject({ id: "t", token: "" });
  });

  it.each([
    ["?proxy=http://proxy-user:p%40ss@Proxy.test:8080/route@keep;HTTPS_PROXY=only-user@[::1]:8181&no_proxy=localhost", "?proxy=http://Proxy.test:8080/route@keep;HTTPS_PROXY=[::1]:8181&no_proxy=localhost"],
    ["http_proxy=http://first-user@proxy.test&http_proxy=http://second-user@proxy.test?route=user@keep#frag@keep", "http_proxy=http://proxy.test&http_proxy=http://proxy.test?route=user@keep#frag@keep"],
    ["proxy=http%3A%2F%2Fproxy-user%3Asecret%40example.test%3A8080&no_proxy=localhost", "proxy=&no_proxy=localhost"],
    ["proxy=direct;https_proxy=env;no_proxy=@localhost&applicationName=DBX; Client&other_proxy=ops@example.test", "proxy=direct;https_proxy=env;no_proxy=@localhost&applicationName=DBX; Client&other_proxy=ops@example.test"],
    ["proxy=http://proxy.test?route=user@keep&http_proxy=http://proxy.test/#frag%40keep;https_proxy=http%3A%2F%2Fproxy.test%2Froute%40keep", "proxy=http://proxy.test?route=user@keep&http_proxy=http://proxy.test/#frag%40keep;https_proxy=http%3A%2F%2Fproxy.test%2Froute%40keep"],
    ["proxy=https%3A%2F%2Fproxy.test%3Froute%3Downer@keep&https_proxy=http://fixture-user:fixture-secret%40proxy.test", "proxy=&https_proxy="],
    [String.raw`proxy=/fixture-user:fixture-secret@proxy.test;http_proxy=\fixture-user:fixture-secret@proxy.test&https_proxy=/proxy.test/path@keep?via=user@keep&no_proxy=localhost`, "proxy=;http_proxy=&https_proxy=/proxy.test/path@keep?via=user@keep&no_proxy=localhost"],
  ])("cleans proxy authority userinfo in plaintext exports while preserving public parameters", (params, expected) => {
    const source = conn("d1", "Cloudflare D1", { db_type: "cloudflare-d1", url_params: params });
    expect(scrubConnectionForPlaintextExport(source).url_params).toBe(expected);
    expect(source.url_params).toBe(params);
  });

  it("redacts a regular query secret containing semicolons as a whole value", () => {
    const url_params = "password=fixture-part;fixture-secret&applicationName=DBX; Client;http_proxy=http://fixture-user@proxy.test";
    const source = conn("pg", "Postgres", { db_type: "postgres", url_params });
    expect(scrubConnectionForPlaintextExport(source).url_params).toBe("password=&applicationName=DBX; Client;http_proxy=http://proxy.test");
  });

  it("redacts structured API key auth without removing unrelated values or mutating the source", () => {
    const source = conn("mq", "MQ", {
      external_config: {
        auth: { kind: "apiKey", header: "X-Api-Key", value: "api-key-secret" },
        value: "public-root",
        nested: [{ auth: { kind: "apiKey", header: "Authorization", value: "nested-api-key" } }, { auth: { kind: "basic", username: "user", password: "basic-password", value: "public-auth" } }, { kind: "apiKey", value: "public-non-auth" }],
      },
    });

    const exported = scrubConnectionForPlaintextExport(source);

    expect(exported.external_config).toEqual({
      auth: { kind: "apiKey", header: "X-Api-Key", value: "" },
      value: "public-root",
      nested: [{ auth: { kind: "apiKey", header: "Authorization", value: "" } }, { auth: { kind: "basic", username: "user", password: "", value: "public-auth" } }, { kind: "apiKey", value: "public-non-auth" }],
    });
    expect(source.external_config).toMatchObject({ auth: { value: "api-key-secret" } });
    expect(JSON.stringify(exported)).not.toContain("api-key-secret");
    expect(JSON.stringify(exported)).not.toContain("nested-api-key");
    expect(JSON.stringify(exported)).not.toContain("basic-password");
  });

  it.each([
    ["password=old-password;encrypt=false;sqlserverAuth=windows", "password=;encrypt=false;sqlserverAuth=windows"],
    ["PWD={old-password;secret&value};encrypt=false;sqlserverAuth=windows", "PWD=;encrypt=false;sqlserverAuth=windows"],
    ["?PASSWORD={old-password;secret&sqlserverAuth=sql}}tail};applicationName={DBX; Client}&sqlserverAuth=windows", "?PASSWORD=;applicationName={DBX; Client}&sqlserverAuth=windows"],
    ["applicationName={DBX}}; Client};sqlserverAuth=windows;accessToken=old-token", "applicationName={DBX}}; Client};sqlserverAuth=windows;accessToken="],
    ["?%50WD={old-password;secret}}tail};applicationName={DBX; Client}&sqlserverAuth=windows;proxy={https://old-user:old-token@proxy.test?path=literal@keep}", "?%50WD=;applicationName={DBX; Client}&sqlserverAuth=windows;proxy={https://proxy.test?path=literal@keep}"],
  ])("preserves Windows authentication through plaintext export and import while redacting JDBC credentials: %s", (params, expected) => {
    const source = conn("windows", "Windows SQL Server", { db_type: "sqlserver", driver_profile: "sqlserver", password: "old-sql-password", save_password: false, url_params: params });
    const exported = scrubConnectionForPlaintextExport(source);
    const serialized = JSON.stringify(buildConnectionConfigBundle([exported], null, []));
    const parsed = parseConnectionConfigObject(JSON.parse(serialized));
    const imported = prepareConnectionConfigImport(parsed, [], [], () => "imported-windows");

    expect(exported.url_params).toBe(expected);
    expect(imported.connections[0]).toMatchObject({ id: "imported-windows", driver_profile: "sqlserver", password: "", save_password: false, url_params: expected });
    expect(sqlServerAuthentication(imported.connections[0].url_params)).toBe("windows");
    expect(serialized).not.toMatch(/old-password|old-sql-password|old-token|secret&/);
    expect(source.url_params).toBe(params);
    expect(source.password).toBe("old-sql-password");
  });

  it.each(["applicationName={reports&password=export-secret", "?applicationName={reports;PWD=export-secret", "sqlserverAuth=windows;applicationName={reports}};accessToken=export-secret"])("omits malformed SQL Server parameters from plaintext exports: %s", (params) => {
    const parsed = parseConnectionConfigObject([conn("malformed", "SQL Server", { db_type: "sqlserver", url_params: params })]);
    const source = prepareConnectionConfigImport(parsed, [], [], () => "imported-malformed").connections[0];
    const exported = scrubConnectionForPlaintextExport(source);
    const serialized = JSON.stringify(buildConnectionConfigBundle([exported], null, []));

    expect(exported.url_params).toBeUndefined();
    expect(serialized).not.toContain("export-secret");
    expect(JSON.parse(serialized).connections[0]).not.toHaveProperty("url_params");
    expect(source.url_params).toBe(params);
    expect(source.password).toBe("secret");
  });

  it("parses legacy arrays and dbx-config payloads without inventing a layout", () => {
    expect(parseConnectionConfigObject([conn("a", "A")])).toEqual({ connections: [conn("a", "A")] });
    expect(parseConnectionConfigObject({ format: "dbx-config", connections: [conn("a", "A")] })).toEqual({ connections: [conn("a", "A")] });
  });

  it("remaps ordinary import IDs on collision and updates tunnel/layout references", () => {
    const imported = prepareConnectionConfigImport(
      {
        connections: [conn("same", "Imported", { transport_layers: [{ type: "ssh", id: "layer", host: "", port: 22, user: "", profile_id: "tp" }] })],
        tunnelProfiles: [{ ...tunnel1, id: "tp" }],
        layout: { groups: [], order: [{ type: "connection", id: "same" }] },
      },
      ["same"],
      ["tp"],
      (() => {
        let n = 0;
        return () => `new-${++n}`;
      })(),
    );
    expect(imported.connections[0].id).toBe("new-1");
    expect(imported.connections[0].transport_layers?.[0].profile_id).toBe("new-2");
    expect(imported.tunnelProfiles?.[0].id).toBe("new-2");
    expect(imported.layout?.order[0]).toEqual({ type: "connection", id: "new-1" });
  });

  it("selects a preview subset without mutating the original preview", () => {
    const preview = {
      connections: [conn("a", "A"), conn("b", "B"), conn("c", "C")],
      layout,
      tunnelProfiles: [tunnel1, tunnel2],
    };
    const selected = selectConnectionConfigBundle(preview, ["a", "c"]);
    expect(selected.connections.map((connection) => connection.id)).toEqual(["a", "c"]);
    expect(preview.connections).toHaveLength(3);
    expect(selected.layout?.order.some((entry) => entry.type === "connection" && entry.id === "d")).toBe(false);
  });
});
