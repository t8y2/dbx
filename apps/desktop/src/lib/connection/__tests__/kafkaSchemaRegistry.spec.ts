import { describe, expect, it } from "vitest";
import { normalizeKafkaSchemaRegistryUrl } from "@/lib/connection/kafkaSchemaRegistry";

describe("normalizeKafkaSchemaRegistryUrl", () => {
  it.each([
    ["", ""],
    ["   ", ""],
    [" http://registry:8080/apis/registry/v3/ ", "http://registry:8080/apis/registry/v3"],
    ["https://registry.example.com/apis/ccompat/v7", "https://registry.example.com/apis/ccompat/v7"],
    ["http://registry:8081/", "http://registry:8081"],
  ])("accepts %j", (input, expected) => {
    expect(normalizeKafkaSchemaRegistryUrl(input)).toBe(expected);
  });

  it.each(["registry:8080", "ftp://registry", "http://", "http://user:secret@registry:8081", "http://registry:8081?token=secret", "http://registry:8081#x"])("rejects %j", (input) => {
    expect(normalizeKafkaSchemaRegistryUrl(input)).toBeUndefined();
  });
});
