import { describe, expect, it } from "vitest";
import { normalizeRocketmqNamesrvAddr } from "@/lib/connection/rocketmqNamesrv";

describe("normalizeRocketmqNamesrvAddr", () => {
  it("normalizes a single host:port address", () => {
    expect(normalizeRocketmqNamesrvAddr("127.0.0.1:9876")).toBe("127.0.0.1:9876");
  });

  it("joins multiple addresses separated by commas", () => {
    expect(normalizeRocketmqNamesrvAddr("127.0.0.1:9876, 192.168.1.2:9876")).toBe("127.0.0.1:9876;192.168.1.2:9876");
  });

  it("rejects empty input", () => {
    expect(() => normalizeRocketmqNamesrvAddr("   ")).toThrow(/required/i);
  });

  it("rejects URL schemes", () => {
    expect(() => normalizeRocketmqNamesrvAddr("http://127.0.0.1:9876")).toThrow(/without a URL scheme/i);
  });

  it.each(["ns.example", "ns.example:", "ns.example:0", "ns.example:9876/", "ns.example:9876?", "ns.example:9876#", "@ns.example:9876", "ns.example:65536", "[::1]"])("rejects an invalid entry after a valid NameServer: %s", (entry) => {
    expect(() => normalizeRocketmqNamesrvAddr(`ns1.example:9876;${entry}`)).toThrow(/invalid/i);
  });

  it("preserves explicit endpoint ports and the order of mixed IPv4, IPv6 and DNS entries", () => {
    expect(normalizeRocketmqNamesrvAddr(" [::1]:1； ns1.example:9876，127.0.0.1:65535 ")).toBe("[::1]:1;ns1.example:9876;127.0.0.1:65535");
  });

  it("does not repeat pasted credentials in errors", () => {
    expect(() => normalizeRocketmqNamesrvAddr("sample:private@ns.example:9876")).toThrow("RocketMQ NameServer addresses are invalid");
  });
});
