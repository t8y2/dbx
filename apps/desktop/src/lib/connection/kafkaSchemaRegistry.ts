/** Passed to the Kafka agent with the other connection properties. */
export const KAFKA_SCHEMA_REGISTRY_URL_PROPERTY = "schema.registry.url";

/**
 * Returns the URL without trailing slashes, "" when empty, or undefined when invalid.
 * Credentials are rejected because connection properties are not stored as secrets.
 */
export function normalizeKafkaSchemaRegistryUrl(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed) return "";
  if (!/^https?:\/\//i.test(trimmed)) return undefined;
  try {
    const url = new URL(trimmed);
    if (url.username || url.password || url.search || url.hash) return undefined;
    return url.href.replace(/\/+$/, "");
  } catch {
    return undefined;
  }
}
