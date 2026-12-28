import { describe, expect, it } from "vitest";
import { connectionTransportRouteHint, transportRouteSegments } from "@/lib/connection/transportRoute";
import type { ConnectionConfig, TransportLayerConfig } from "@/types/database";

function t(key: string, named?: Record<string, unknown>): string {
  if (!named) return key;
  const args = Object.entries(named)
    .map(([name, value]) => `${name}=${value}`)
    .join(",");
  return `${key}(${args})`;
}

function ssh(overrides: Partial<Extract<TransportLayerConfig, { type: "ssh" }>> = {}): TransportLayerConfig {
  return { type: "ssh", id: "ssh-1", host: "jump.example.com", port: 22, user: "ops", ...overrides };
}

function proxy(overrides: Partial<Extract<TransportLayerConfig, { type: "proxy" }>> = {}): TransportLayerConfig {
  return { type: "proxy", id: "proxy-1", host: "proxy.example.com", port: 1080, ...overrides };
}

function config(layers?: TransportLayerConfig[]): Pick<ConnectionConfig, "transport_layers" | "host"> {
  return { host: "10.0.0.5", transport_layers: layers };
}

describe("connectionTransportRouteHint", () => {
  it("stays silent when the connection declares no transport layers", () => {
    expect(connectionTransportRouteHint(config(), t)).toBeNull();
    expect(connectionTransportRouteHint(config([]), t)).toBeNull();
  });

  it("reports a direct connection when every declared layer is disabled", () => {
    const hint = connectionTransportRouteHint(config([ssh({ enabled: false }), proxy({ enabled: false })]), t);
    expect(hint).toBe("connection.transportRouteDirect(count=2)");
  });

  it("lists the route when every layer is enabled", () => {
    const hint = connectionTransportRouteHint(config([ssh({ name: "bastion" })]), t);
    expect(hint).toBe("connection.transportRoutePath(path=DBX › bastion › 10.0.0.5)");
  });

  it("says how many layers are disabled when only some of them are", () => {
    const hint = connectionTransportRouteHint(config([ssh({ name: "bastion" }), proxy({ enabled: false })]), t);
    expect(hint).toBe("connection.transportRoutePathPartial(path=DBX › bastion › 10.0.0.5,disabled=1)");
  });

  it("treats a layer without an explicit flag as enabled, matching the backend", () => {
    expect(connectionTransportRouteHint(config([ssh({ name: "bastion" })]), t)).toContain("bastion");
  });
});

describe("transportRouteSegments", () => {
  it("leaves disabled layers out of the path", () => {
    const segments = transportRouteSegments(config([ssh({ name: "bastion" }), proxy({ name: "socks", enabled: false })]), t);
    expect(segments).toEqual(["DBX", "bastion", "10.0.0.5"]);
  });

  it("falls back to the layer host, then to a default name", () => {
    expect(transportRouteSegments(config([ssh({ name: "   " })]), t)).toEqual(["DBX", "jump.example.com", "10.0.0.5"]);
    expect(transportRouteSegments(config([proxy({ name: "", host: "" })]), t)).toEqual(["DBX", "Proxy 1", "10.0.0.5"]);
  });

  it("uses the caller's label resolver when one is given", () => {
    const segments = transportRouteSegments(config([ssh({ name: "bastion" })]), t, (layer, index) => `${index}:${layer.type}`);
    expect(segments).toEqual(["DBX", "0:ssh", "10.0.0.5"]);
  });

  it("labels the destination when the connection has no host yet", () => {
    expect(transportRouteSegments({ host: "", transport_layers: [] }, t)).toEqual(["DBX", "Database"]);
  });
});
