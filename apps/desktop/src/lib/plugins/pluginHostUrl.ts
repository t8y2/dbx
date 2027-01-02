import type { PluginFormField, PluginFormFieldBinding, PluginFormFieldValue } from "@/types/database";
import { pluginConnectionPortValue } from "./frontendPlugin";
import { pluginFieldIsVisible } from "./pluginFieldConditions";

function parseHostUrl(input: string) {
  const text = input.trim();
  const authority = /^https?:\/\/([^/?#]+)/i.exec(text)?.[1];
  // URL accepts empty ports, extra slashes and backslashes, and silently
  // normalizes some malformed input. Leave those edits to the provider.
  if (!authority || /[@%,;]|:$/.test(authority) || /[\s\\?#]|\p{Cc}|%(?![\da-f]{2})/iu.test(text)) return;
  try {
    const url = new URL(text);
    if (!url.hostname || url.port === "0") return;
    return {
      host: url.hostname,
      port: Number(url.port || (url.protocol === "https:" ? 443 : 80)),
      // URL.port omits explicit default ports. Inspect only the authority,
      // so colons inside an IPv6 address or path never count as a port.
      explicitPort: /:\d+$/.test(authority),
      protocol: url.protocol.slice(0, -1),
      path: url.pathname.replace(/\/+$/, ""),
    };
  } catch {
    return;
  }
}

const protocolKeys = ["scheme", "endpoint_protocol", "endpointProtocol"];
const pathKeys = ["context_path", "contextPath", "base_path", "basePath"];

/** Produce one form update, using the provider's keys and option values. */
export function pluginHostUrlUpdate(input: string, host: PluginFormField, fields: PluginFormField[], values: Record<string, PluginFormFieldValue>, hiddenBindings?: PluginFormFieldBinding[]) {
  if (host.binding !== "host" || host.options_action || host.picker) return;
  const url = parseHostUrl(input);
  if (!url) return;

  const next = { ...values, [host.key]: url.host };
  const resolve = (key: string) => fields.find((field) => field.key === key);
  const read = (key: string) => next[key] ?? resolve(key)?.default ?? undefined;
  const visible = (field: PluginFormField) => !(field.binding && hiddenBindings?.includes(field.binding)) && pluginFieldIsVisible(field, read, resolve);
  const configField = (keys: string[]) =>
    fields.find((field) => {
      if (!keys.includes(field.key) || (field.binding && field.binding !== "config") || field.options_action || field.picker) return false;
      return ["text", "textarea", "select", "radio"].includes(field.type) && visible(field);
    });

  const protocol = configField(protocolKeys);
  if (protocol) {
    const option = protocol.options?.find(({ value }) => value.toLowerCase() === url.protocol);
    if (option) next[protocol.key] = option.value;
    else if (protocol.type === "text" || protocol.type === "textarea") next[protocol.key] = /^HTTPS?$/.test(String(read(protocol.key))) ? url.protocol.toUpperCase() : url.protocol;
  }

  // A change of protocol can reveal a different port or path field.
  // The last visible binding is the one saved by buildPluginConnectionConfig.
  const reversed = fields.slice().reverse();
  const endpoint = (binding: "host" | "port") => reversed.find((field) => field.binding === binding && visible(field));
  const port = endpoint("port");
  if (port && port.type !== "number") return;
  if (port) next[port.key] = url.port;
  const path = configField(pathKeys);
  if (path && (path.type === "text" || path.type === "textarea" || path.options?.some(({ value }) => value === url.path))) next[path.key] = url.path;

  // A provider with just a host field may parse the URL itself.
  if (!port && !protocol && !path) return;
  // A path or port can change field visibility again. Leave ambiguous URLs intact.
  if (endpoint("host")?.key !== host.key || endpoint("port") !== port) return;
  if (configField(protocolKeys) !== protocol || configField(pathKeys) !== path) return;

  // When every port is hidden, submission retains the last binding. A stale
  // nonzero port overrides even an implicit HTTP(S) default in the tunnel.
  const hiddenPort = !port && reversed.find((field) => field.binding === "port");
  const retainedPort = hiddenPort ? pluginConnectionPortValue(hiddenPort, next[hiddenPort.key]) : 0;
  const missingPort = !port && (url.explicitPort || (retainedPort > 0 && retainedPort !== url.port));
  const missingProtocol = !!protocol && String(next[protocol.key]).toLowerCase() !== url.protocol;
  const missingPath = path ? next[path.key] !== url.path : !!url.path;
  return { values: next, incomplete: missingPort || missingProtocol || missingPath };
}
