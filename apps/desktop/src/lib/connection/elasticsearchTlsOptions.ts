const FALSE_FLAGS = new Set(["false", "0", "no", "off"]);
const TRUE_FLAGS = new Set(["true", "1", "yes", "on"]);
const DISABLED_SSL_MODES = new Set(["disable", "allow"]);

function parseUrlParamEntries(raw: string | undefined): Array<[string, string]> {
  const trimmed = (raw ?? "").trim().replace(/^[?&]+/, "");
  if (!trimmed) return [];
  const entries: Array<[string, string]> = [];
  for (const part of trimmed.split("&")) {
    if (!part) continue;
    const eqIndex = part.indexOf("=");
    if (eqIndex < 0) {
      entries.push([part.trim(), ""]);
    } else {
      entries.push([part.slice(0, eqIndex).trim(), part.slice(eqIndex + 1).trim()]);
    }
  }
  return entries;
}

function getParamCaseInsensitive(entries: ReadonlyArray<[string, string]>, key: string): string {
  const lower = key.toLowerCase();
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (entries[i]![0].toLowerCase() === lower) {
      return entries[i]![1];
    }
  }
  return "";
}

function setParamCaseInsensitive(entries: Array<[string, string]>, key: string, value: string): Array<[string, string]> {
  const lower = key.toLowerCase();
  const filtered = entries.filter(([k]) => k.toLowerCase() !== lower);
  if (value !== "") {
    filtered.push([key, value]);
  }
  return filtered;
}

function serializeUrlParamEntries(entries: ReadonlyArray<[string, string]>): string {
  return entries.map(([k, v]) => (v === "" ? k : `${k}=${v}`)).join("&");
}

/**
 * Mirrors `crates/dbx-driver-elasticsearch/src/lib.rs` (`elasticsearch_accept_invalid_certs`)
 * for URL-parameter-driven TLS verification opt-outs.
 */
export function elasticsearchSkipTlsVerifyFromUrlParams(urlParams: string | undefined): boolean {
  const entries = parseUrlParamEntries(urlParams);
  const sslMode = getParamCaseInsensitive(entries, "sslmode").toLowerCase();
  if (DISABLED_SSL_MODES.has(sslMode)) return true;

  const tlsVerify = getParamCaseInsensitive(entries, "tlsverify").toLowerCase();
  if (FALSE_FLAGS.has(tlsVerify)) return true;

  const verify = getParamCaseInsensitive(entries, "verify").toLowerCase();
  if (FALSE_FLAGS.has(verify)) return true;

  const insecure = getParamCaseInsensitive(entries, "insecure").toLowerCase();
  if (TRUE_FLAGS.has(insecure)) return true;

  const acceptInvalid = getParamCaseInsensitive(entries, "accept_invalid_certs").toLowerCase();
  if (TRUE_FLAGS.has(acceptInvalid)) return true;

  return false;
}

/**
 * Updates `url_params` so Elasticsearch/EasySearch skips or enforces TLS
 * certificate verification even when the configured endpoint uses `http://`
 * and redirects (e.g. 308) to an `https://` endpoint with a self-signed cert.
 */
export function setElasticsearchSkipTlsVerifyInUrlParams(urlParams: string | undefined, skipVerify: boolean): string {
  let entries = parseUrlParamEntries(urlParams);
  if (skipVerify) {
    const sslMode = getParamCaseInsensitive(entries, "sslmode").toLowerCase();
    if (sslMode && !DISABLED_SSL_MODES.has(sslMode)) {
      entries = setParamCaseInsensitive(entries, "sslmode", "");
    }
    entries = setParamCaseInsensitive(entries, "tlsverify", "");
    entries = setParamCaseInsensitive(entries, "verify", "");
    entries = setParamCaseInsensitive(entries, "accept_invalid_certs", "");
    entries = setParamCaseInsensitive(entries, "insecure", "true");
    return serializeUrlParamEntries(entries);
  }

  if (DISABLED_SSL_MODES.has(getParamCaseInsensitive(entries, "sslmode").toLowerCase())) {
    entries = setParamCaseInsensitive(entries, "sslmode", "");
  }
  if (FALSE_FLAGS.has(getParamCaseInsensitive(entries, "tlsverify").toLowerCase())) {
    entries = setParamCaseInsensitive(entries, "tlsverify", "");
  }
  if (FALSE_FLAGS.has(getParamCaseInsensitive(entries, "verify").toLowerCase())) {
    entries = setParamCaseInsensitive(entries, "verify", "");
  }
  if (TRUE_FLAGS.has(getParamCaseInsensitive(entries, "insecure").toLowerCase())) {
    entries = setParamCaseInsensitive(entries, "insecure", "");
  }
  if (TRUE_FLAGS.has(getParamCaseInsensitive(entries, "accept_invalid_certs").toLowerCase())) {
    entries = setParamCaseInsensitive(entries, "accept_invalid_certs", "");
  }
  return serializeUrlParamEntries(entries);
}
