import { describe, expect, it } from "vitest";

import { nacosInstanceMatchesPatch, nacosInstanceRefIdentity, nacosIpAddressIsValid, nacosJsonObjectMatches, nacosServiceDetailMatches, nacosServiceInstanceHealthSummary, visibleNacosInstances } from "../nacosServiceManagement";

describe("visible Nacos instances", () => {
  it("keeps numeric address and port order after an online toggle returns a shuffled list", () => {
    const offline = { ip: "10.0.0.2", port: 8080, enabled: false };
    const online = { ...offline, enabled: true };
    const otherPort = { ...online, port: 900 };
    const otherHost = { ...online, ip: "10.0.0.10" };
    expect(visibleNacosInstances([offline, otherPort, otherHost], "")).toEqual([otherPort, offline, otherHost]);

    const refreshed = [otherHost, online, otherPort];
    expect(visibleNacosInstances(refreshed, "")).toEqual([otherPort, online, otherHost]);
    expect(refreshed).toEqual([otherHost, online, otherPort]);
  });

  it("keeps cluster filtering and orders matching instances including the default cluster", () => {
    const first = { ip: "node2", port: 8080 };
    const last = { ip: "node10", port: 8080, clusterName: "blue" };
    const excluded = { ...first, clusterName: "red" };
    expect(visibleNacosInstances([last, excluded, first], " blue, DEFAULT, ")).toEqual([first, last]);
  });

  it("breaks ties at the same endpoint by cluster and registration type", () => {
    const base = { ip: "2001:db8::1", port: 8080, clusterName: "blue" };
    const persistent = { ...base, ephemeral: false };
    const ephemeral = { ...base, ephemeral: true };
    const red = { ...base, clusterName: "red" };
    expect(visibleNacosInstances([red, base, ephemeral, persistent], "")).toEqual([persistent, ephemeral, base, red]);
  });

  it("keeps distinct host names with numerically equal suffixes in a consistent order", () => {
    const padded = { ip: "node02", port: 8080 };
    const plain = { ip: "node2", port: 8080 };
    expect(visibleNacosInstances([plain, padded], "")).toEqual([padded, plain]);
  });
});

describe("Nacos service management state reconciliation", () => {
  it.each([
    [{ ipCount: 3, healthyInstanceCount: 3 }, "allHealthy"],
    [{ ipCount: 3, healthyInstanceCount: 2 }, "partiallyHealthy"],
    [{ ipCount: 3, healthyInstanceCount: 0 }, "noHealthyInstances"],
    [{ ipCount: 0, healthyInstanceCount: 0 }, "noInstances"],
  ] as const)("classifies the service instance health matrix for %o", (service, status) => {
    expect(nacosServiceInstanceHealthSummary(service)).toEqual({ status, healthy: service.healthyInstanceCount, total: service.ipCount });
  });

  it.each([{ ipCount: 2 }, { healthyInstanceCount: 1 }, { ipCount: 1, healthyInstanceCount: 2 }, { ipCount: -1, healthyInstanceCount: 0 }])("does not infer health from incomplete or inconsistent counts for %o", (service) => {
    expect(nacosServiceInstanceHealthSummary(service)).toBeNull();
  });

  it("keeps unknown, persistent and ephemeral instances as separate identities", () => {
    const base = { serviceName: "api", ip: "127.0.0.1", port: 8080, clusterName: "blue" };
    expect(new Set([nacosInstanceRefIdentity(base), nacosInstanceRefIdentity({ ...base, ephemeral: false }), nacosInstanceRefIdentity({ ...base, ephemeral: true })]).size).toBe(3);
  });

  it("validates IPv4 and IPv6 instance addresses without accepting host names", () => {
    expect(nacosIpAddressIsValid("127.0.0.1")).toBe(true);
    expect(nacosIpAddressIsValid("2001:db8::1")).toBe(true);
    expect(nacosIpAddressIsValid("999.0.0.1")).toBe(false);
    expect(nacosIpAddressIsValid("localhost")).toBe(false);
  });

  it("compares metadata independently of object key order", () => {
    expect(nacosJsonObjectMatches({ owner: "dbx", nested: { b: 2, a: 1 } }, { nested: { a: 1, b: 2 }, owner: "dbx" })).toBe(true);
  });

  it("verifies only fields present in an instance patch", () => {
    const instance = { ip: "127.0.0.1", port: 8080, weight: 0.3, enabled: false, healthy: true, metadata: { role: "api" } };
    expect(nacosInstanceMatchesPatch(instance, { weight: 0.3000000001, metadata: { role: "api" } })).toBe(true);
    expect(nacosInstanceMatchesPatch(instance, { metadata: { role: "worker" } })).toBe(false);
    expect(nacosInstanceMatchesPatch({ ip: "127.0.0.1", port: 8080 }, { weight: 1 })).toBe(false);
  });

  it("treats Nacos none selectors as the UI's unconfigured selector", () => {
    const expected = { serviceName: "api", metadata: { owner: "dbx" }, protectThreshold: 0.5 };
    expect(nacosServiceDetailMatches({ serviceName: "api", metadata: { owner: "dbx" }, protectThreshold: 0.5, selector: { type: "NoneSelector", contextType: "NONE" } }, expected)).toBe(true);
    expect(nacosServiceDetailMatches({ serviceName: "api", metadata: { owner: "dbx" } }, expected)).toBe(false);
  });
});
