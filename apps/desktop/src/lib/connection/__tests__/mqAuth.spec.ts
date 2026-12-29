import { describe, expect, it } from "vitest";
import { buildRabbitMqManagementAuth, detectMqUiAuthKind, isMqAuthKindAllowedForSystem, rabbitMqTestResults } from "@/lib/connection/mqAuth";

describe("RabbitMQ management account", () => {
  const managementAuth = { username: "reader", password: " secret " };
  const config = { systemKind: "rabbitmq" as const, managementAuth };

  it("omits disabled credentials and preserves password whitespace when enabled", () => {
    expect(buildRabbitMqManagementAuth(false, "reader", "secret", "required")).toBeUndefined();
    expect(buildRabbitMqManagementAuth(true, " reader ", " secret ", "required")).toEqual(managementAuth);
    expect(() => buildRabbitMqManagementAuth(true, "  ", "secret", "required")).toThrow("required");
    expect(() => buildRabbitMqManagementAuth(true, "reader", "", "required")).toThrow("required");
  });

  it("shows two successful probes only for a separate management account", () => {
    expect(rabbitMqTestResults({ systemKind: "rabbitmq" })).toBeUndefined();
    expect(rabbitMqTestResults(config, "Update the RabbitMQ agent driver")).toBeUndefined();
    expect(rabbitMqTestResults(config)).toEqual([
      { name: "AMQP", ok: true },
      { name: "Management API", ok: true },
    ]);
  });

  it.each([
    ["Agent RPC error (-1): AMQP: OK\nManagement API: HTTP 403", true, false],
    ["AMQP: authentication failed\nManagement API: OK", false, true],
    ["AMQP: timed out\nManagement API: HTTP 401", false, false],
  ] as const)("distinguishes partial failure for %s", (message, amqp, management) => {
    expect(rabbitMqTestResults(config, message)).toEqual([
      { name: "AMQP", ok: amqp },
      { name: "Management API", ok: management },
    ]);
  });
});

describe("mqAuth", () => {
  it("allows basic auth for RocketMQ", () => {
    expect(isMqAuthKindAllowedForSystem("rocketmq", "basic")).toBe(true);
    expect(isMqAuthKindAllowedForSystem("rocketmq", "kerberos")).toBe(false);
  });

  it("detects RocketMQ basic auth from config", () => {
    expect(
      detectMqUiAuthKind({
        systemKind: "rocketmq",
        authKind: "basic",
        saslMechanism: "",
        jaasConfig: "",
      }),
    ).toBe("basic");
  });

  it("allows basic auth for RabbitMQ", () => {
    expect(isMqAuthKindAllowedForSystem("rabbitmq", "basic")).toBe(true);
    expect(isMqAuthKindAllowedForSystem("rabbitmq", "kerberos")).toBe(false);
    expect(isMqAuthKindAllowedForSystem("rabbitmq", "token")).toBe(false);
  });

  it("detects RabbitMQ basic auth from config", () => {
    expect(
      detectMqUiAuthKind({
        systemKind: "rabbitmq",
        authKind: "basic",
        saslMechanism: "",
        jaasConfig: "",
      }),
    ).toBe("basic");
  });
});
