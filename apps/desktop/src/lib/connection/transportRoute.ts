import type { ConnectionConfig, TransportLayerConfig } from "@/types/database";

/**
 * Minimal shape of a translate function, satisfied by both `useI18n().t` inside
 * components and `i18n.global.t` in stores and composables. Mirrors
 * `BackendErrorTranslate` in `@/i18n/backend-errors` for the same reason: the
 * concrete `ComposerTranslation` type rejects the global composer.
 */
export type TransportRouteTranslate = {
  (key: string): string;
  (key: string, named: Record<string, unknown>): string;
};

/**
 * Resolves the label a single layer contributes to the route. The connection
 * dialog passes its own resolver so a layer that references a shared tunnel
 * profile is named after that profile; callers without access to the profile
 * store fall back to {@link transportLayerDefaultName}.
 */
export type TransportLayerLabelResolver = (layer: TransportLayerConfig, index: number) => string;

/** Separator between route segments, matching the dialog's breadcrumb. */
export const TRANSPORT_ROUTE_SEPARATOR = " › ";

export function transportLayerDefaultName(layer: TransportLayerConfig, index: number, t: TransportRouteTranslate): string {
  if (layer.type === "proxy") return `Proxy ${index + 1}`;
  if (layer.type === "http_tunnel") return t("connection.httpTunnelDefaultName", { index: index + 1 });
  return t("connection.sshHopDefaultName", { index: index + 1 });
}

function fallbackLayerLabel(layer: TransportLayerConfig, index: number, t: TransportRouteTranslate): string {
  const name = layer.name?.trim();
  if (name) return name;
  const target = layer.type === "http_tunnel" ? layer.url?.trim() : layer.host?.trim();
  return target || transportLayerDefaultName(layer, index, t);
}

function enabledLayers(config: Pick<ConnectionConfig, "transport_layers">): TransportLayerConfig[] {
  // Mirrors `ConnectionConfig::effective_transport_layers` on the Rust side:
  // a layer counts only while it is enabled, and `enabled` defaults to true.
  return (config.transport_layers ?? []).filter((layer) => layer.enabled !== false);
}

/**
 * Route segments from DBX to the database, one per enabled transport layer.
 * Disabled layers are left out because they carry no traffic.
 */
export function transportRouteSegments(config: Pick<ConnectionConfig, "transport_layers" | "host">, t: TransportRouteTranslate, resolveLabel?: TransportLayerLabelResolver): string[] {
  const layers = enabledLayers(config);
  const label = resolveLabel ?? ((layer: TransportLayerConfig, index: number) => fallbackLayerLabel(layer, index, t));
  return ["DBX", ...layers.map(label), config.host || "Database"];
}

/**
 * One line describing how this connection is actually routed, for display
 * alongside a connection failure.
 *
 * A failing driver reports the address it dialled and nothing else, so a
 * connection whose transport layers are all disabled fails exactly like one
 * that never had any — the user cannot tell a dead tunnel from a tunnel that
 * was never used. Returns `null` when the connection declares no transport
 * layers at all, where a direct connection is the only thing it could be and
 * the extra line would be noise.
 */
export function connectionTransportRouteHint(config: Pick<ConnectionConfig, "transport_layers" | "host">, t: TransportRouteTranslate, resolveLabel?: TransportLayerLabelResolver): string | null {
  const layers = config.transport_layers ?? [];
  if (layers.length === 0) return null;
  const disabled = layers.length - enabledLayers(config).length;
  if (disabled === layers.length) return t("connection.transportRouteDirect", { count: layers.length });
  const path = transportRouteSegments(config, t, resolveLabel).join(TRANSPORT_ROUTE_SEPARATOR);
  return disabled > 0 ? t("connection.transportRoutePathPartial", { path, disabled }) : t("connection.transportRoutePath", { path });
}
