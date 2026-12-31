export type HiveKerberosAuthMode = "none" | "kerberos";

export interface HiveKerberosFormConfig {
  authMode: HiveKerberosAuthMode;
  principal: string;
  krb5ConfPath: string;
  jaasConfigPath: string;
  useSubjectCredsOnlyFalse: boolean;
  extraJavaOptions: string;
}

export interface HiveKerberosSubmitConfig extends HiveKerberosFormConfig {
  urlParams?: string;
}

const KRB5_CONF_PREFIX = "-Djava.security.krb5.conf=";
const JAAS_CONFIG_PREFIX = "-Djava.security.auth.login.config=";
const SUBJECT_CREDS_PREFIX = "-Djavax.security.auth.useSubjectCredsOnly=";

export function usesHiveKerberosParams(dbType: string): boolean {
  return ["hive", "argo", "transwarp", "kyuubi", "impala"].includes(dbType);
}

type HiveAuthFields = Pick<HiveKerberosFormConfig, "authMode" | "principal">;

// 与 Hive Go 驱动一致，先按未转义的分隔符划分 Session，保留原始 HiveConf 和 HiveVar
export function splitHiveParameterSections(source: string) {
  const end = source.search(/[?#]/);
  return end < 0 ? { session: source, suffix: "" } : { session: source.slice(0, end), suffix: source.slice(end) };
}

export function impalaSessionAuth(urlParams?: string) {
  const params = parseHiveSession(splitHiveParameterSections(urlParams ?? "").session);
  const auth = decodeHiveParam(getHiveUrlParam(params, "auth")).trim().toLowerCase();
  return { ldap: auth === "ldap", jdbcAuthMechOnly: !auth && decodeHiveParam(getHiveUrlParam(params, "authmech")).trim() === "3" };
}

export function setImpalaLdap(urlParams: string | undefined, enabled: boolean): string {
  const { session, suffix } = splitHiveParameterSections(urlParams ?? "");
  // 内置驱动读取会话中的 auth，不能依据 JDBC 的 AuthMech 自动启用密码认证。
  const params = parseHiveSession(session).filter((param) => !["auth", "principal"].includes(normalizeHiveParameterKey(param.key)));
  if (enabled) params.push({ key: "auth", value: "LDAP" });
  return serializeHiveUrlParams(params) + suffix;
}

function hiveAuthFields(urlParams?: string): HiveAuthFields {
  const params = parseHiveSession(splitHiveParameterSections(urlParams ?? "").session);
  const auth = decodeHiveParam(getHiveUrlParam(params, "auth")).toLowerCase();
  const principal = decodeHiveParam(getHiveUrlParam(params, "principal"));
  return { authMode: auth === "kerberos" || principal ? "kerberos" : "none", principal };
}

// The parameter table URL-encodes edited cells, while the authentication field shows the decoded principal.
function decodeHiveParam(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, " "));
  } catch {
    return value;
  }
}

export function hiveKerberosFormConfig(urlParams?: string, agentJavaOptions?: string[]): HiveKerberosFormConfig {
  return { ...hiveAuthFields(urlParams), ...parseHiveKerberosJavaOptions(agentJavaOptions || []) };
}

// Show pending authentication edits without normalizing an untouched parameter document.
export function hiveParameterEditorValue(urlParams: string | undefined, authMode: HiveKerberosAuthMode, principal: string): string {
  const current = hiveAuthFields(urlParams);
  if (current.authMode === authMode && (authMode === "none" || current.principal === principal.trim())) return urlParams ?? "";
  return applyHiveKerberosUrlParams(urlParams, authMode === "kerberos", principal);
}

// Unrelated edits must not reset a pending Kerberos selection or the JVM fields.
export function hiveParameterAuthChange(before: string | undefined, after: string): HiveAuthFields | undefined {
  const previous = hiveAuthFields(before);
  const next = hiveAuthFields(after);
  return previous.authMode === next.authMode && previous.principal === next.principal ? undefined : next;
}

export function applyHiveKerberosSubmitConfig(config: HiveKerberosSubmitConfig): {
  urlParams: string;
  agentJavaOptions: string[];
} {
  const enabled = config.authMode === "kerberos";
  return {
    urlParams: applyHiveKerberosUrlParams(config.urlParams, enabled, config.principal),
    agentJavaOptions: buildHiveKerberosJavaOptions(enabled, config),
  };
}

export function applyHiveKerberosUrlParams(urlParams: string | undefined, enabled: boolean, principal: string): string {
  const { session, suffix } = splitHiveParameterSections(urlParams ?? "");
  const original = parseHiveSession(session);
  const params = original.filter((param) => shouldKeepHiveUrlParam(param, enabled));
  if (enabled) {
    const normalizedPrincipal = principal.trim();
    if (normalizedPrincipal) {
      const saved = getHiveUrlParam(original, "principal");
      const value = decodeHiveParam(saved) === normalizedPrincipal ? saved : encodeURIComponent(normalizedPrincipal).replace(/%2F/g, "/").replace(/%40/g, "@");
      params.push({ key: "principal", value });
    }
  }
  return serializeHiveUrlParams(params) + suffix;
}

export function buildHiveKerberosJavaOptions(enabled: boolean, config: HiveKerberosFormConfig): string[] {
  const options: string[] = [];
  if (enabled) {
    const krb5ConfPath = config.krb5ConfPath.trim();
    const jaasConfigPath = config.jaasConfigPath.trim();
    if (krb5ConfPath) options.push(`${KRB5_CONF_PREFIX}${krb5ConfPath}`);
    if (jaasConfigPath) options.push(`${JAAS_CONFIG_PREFIX}${jaasConfigPath}`);
    if (config.useSubjectCredsOnlyFalse) options.push(`${SUBJECT_CREDS_PREFIX}false`);
  }
  options.push(...splitExtraJavaOptions(config.extraJavaOptions));
  return options;
}

interface HiveUrlParam {
  key: string;
  value: string;
}

function parseHiveSession(session: string): HiveUrlParam[] {
  return session
    .split(/[;&]/)
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const equals = part.indexOf("=");
      if (equals < 0) return { key: part, value: "" };
      return { key: part.slice(0, equals).trim(), value: part.slice(equals + 1).trim() };
    })
    .filter((param) => !!param.key);
}

function serializeHiveUrlParams(params: HiveUrlParam[]): string {
  return params.map((param) => (param.value ? `${param.key}=${param.value}` : param.key)).join(";");
}

export function normalizeHiveParameterKey(key: string): string {
  return decodeHiveParam(key)
    .trim()
    .replace(/^[?#]+/, "")
    .toLowerCase();
}

function getHiveUrlParam(params: HiveUrlParam[], key: string): string {
  // 驱动按键名忽略大小写，后出现的值覆盖前面的值，包括空值
  for (let i = params.length - 1; i >= 0; i--) {
    if (normalizeHiveParameterKey(params[i].key) === key) return params[i].value;
  }
  return "";
}

function shouldKeepHiveUrlParam(param: HiveUrlParam, kerberosEnabled: boolean): boolean {
  const key = normalizeHiveParameterKey(param.key);
  if (key === "principal") return false;
  if (key !== "auth") return true;

  const auth = decodeHiveParam(param.value).toLowerCase();
  if (kerberosEnabled) {
    // `auth=noSasl` and token auth conflict with Kerberos. Hive's JDBC driver selects
    // regular Kerberos from `principal`; `auth=kerberos` is only needed for explicit advanced cases.
    return auth === "kerberos";
  }
  return auth !== "kerberos";
}

function parseHiveKerberosJavaOptions(options: string[]): Omit<HiveKerberosFormConfig, "authMode" | "principal"> {
  let krb5ConfPath = "";
  let jaasConfigPath = "";
  let useSubjectCredsOnlyFalse = false;
  const extra: string[] = [];

  for (const option of options) {
    const trimmed = option.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith(KRB5_CONF_PREFIX)) {
      krb5ConfPath = trimmed.slice(KRB5_CONF_PREFIX.length);
    } else if (trimmed.startsWith(JAAS_CONFIG_PREFIX)) {
      jaasConfigPath = trimmed.slice(JAAS_CONFIG_PREFIX.length);
    } else if (trimmed.startsWith(SUBJECT_CREDS_PREFIX)) {
      useSubjectCredsOnlyFalse = trimmed.slice(SUBJECT_CREDS_PREFIX.length).toLowerCase() === "false";
    } else {
      extra.push(trimmed);
    }
  }

  return {
    krb5ConfPath,
    jaasConfigPath,
    useSubjectCredsOnlyFalse,
    extraJavaOptions: extra.join("\n"),
  };
}

function splitExtraJavaOptions(value: string): string[] {
  return value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}
