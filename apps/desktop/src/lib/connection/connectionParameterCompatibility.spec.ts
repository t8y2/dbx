import { describe, expect, it } from "vitest";
import { connectionParameterSyntax, hasHiveJdbcParameterSemicolon } from "./connectionParameterCatalog";
import { parseConnectionParameters, patchConnectionParameter, writeConnectionParameters } from "./connectionParameterDocument";
import { setMysqlDataCharset } from "./mysqlDataCharset";
import { withOracleLegacyCharset } from "./oracleLegacyCharset";
import { applyHiveKerberosSubmitConfig, applyHiveKerberosUrlParams, hiveKerberosFormConfig, hiveParameterAuthChange, hiveParameterEditorValue, impalaSessionAuth, setImpalaLdap } from "../database/hiveKerberosOptions";
import { setMysqlCleartextPasswordAuthEnabled } from "../database/mysqlConnectionOptions";

describe("existing connection controls preserve parameter-editor documents", () => {
  const source = "?localInfilePath=%2ftmp%2fa.csv&localInfilePath=/tmp/b.csv&unknown=%FF&flag&empty=&plus=a+b";
  it.each(["hive", "argo", "transwarp", "kyuubi", "impala"])("shows each saved Kerberos parameter in its own row for %s", (db_type) => {
    const saved = applyHiveKerberosUrlParams("keytab=%2ftmp%2fa.keytab&krb5Conf=%2Fetc%2Fkrb5.conf", true, "hive/_HOST@EXAMPLE.COM");
    const document = parseConnectionParameters(saved, connectionParameterSyntax({ db_type }));
    expect(document.entries.map(({ key, value }) => [key, value])).toEqual([
      ["keytab", "/tmp/a.keytab"],
      ["krb5Conf", "/etc/krb5.conf"],
      ["principal", "hive/_HOST@EXAMPLE.COM"],
    ]);
    expect(writeConnectionParameters(document, document.entries)).toEqual({ value: saved, errors: [] });
  });
  it.each(["hive2", "inceptor2", "transwarp2", "kyuubi", "impala"])("recognizes Hive-style parameters for a generic JDBC %s URL", (protocol) => {
    const syntax = connectionParameterSyntax({ db_type: "jdbc", connection_string: ` JDBC:${protocol.toUpperCase()}://localhost/default ` });
    const document = parseConnectionParameters("a=1;b=x%26y&c=3", syntax);
    expect(document.entries.map((entry) => entry.value)).toEqual(["1", "x&y", "3"]);
    const added = { id: "new", key: "ssl", value: "true", hasEquals: true, editable: true };
    expect(writeConnectionParameters(document, [...document.entries, added]).value).toBe("a=1;b=x%26y&c=3;ssl=true");
  });
  it("keeps semicolons inside ordinary JDBC query values", () => {
    const syntax = connectionParameterSyntax({ db_type: "jdbc", connection_string: "jdbc:mysql://localhost/db" });
    expect(parseConnectionParameters("sessionVariables=a=1;b=2", syntax).entries[0].value).toBe("a=1;b=2");
  });
  it.each([
    { db_type: "transwarp" },
    { db_type: "jdbc", connection_string: " JDBC:Hive2://localhost/default " },
    { db_type: "jdbc", connection_string: "jdbc:kyuubi://localhost/default" },
    { db_type: "jdbc", connection_string: "jdbc:inceptor2://localhost/default" },
    { db_type: "jdbc", connection_string: "jdbc:transwarp2://localhost/default" },
  ])("detects JDBC values that would be silently truncated for %o", (context) => {
    const document = parseConnectionParameters("keytab=old;ssl=true", connectionParameterSyntax(context));
    document.entries[0].value = "/tmp/a;b.keytab";
    const edited = writeConnectionParameters(document, document.entries).value;
    expect(hasHiveJdbcParameterSemicolon(context, edited)).toBe(true);
    expect(hasHiveJdbcParameterSemicolon(context, "keytab=a%3bb;ssl=true")).toBe(true);
    expect(hasHiveJdbcParameterSemicolon(context, "keytab=ok;ssl=true")).toBe(false);
    expect(hasHiveJdbcParameterSemicolon(context, "keytab=a%253Bb;ssl=true")).toBe(false);
    expect(hasHiveJdbcParameterSemicolon(context, applyHiveKerberosUrlParams("", true, "hive/a;b@EXAMPLE.COM"))).toBe(true);
  });
  it.each(["hive", "kyuubi", "argo", "impala"])("keeps encoded semicolons in native %s values after JDBC import", (db_type) => {
    const context = { db_type, connection_string: "jdbc:hive2://localhost/default" };
    const raw = "keytab=%2Ftmp%2Fa%3Bb.keytab;ssl=true";
    expect(hasHiveJdbcParameterSemicolon(context, raw)).toBe(false);
    expect(parseConnectionParameters(raw, connectionParameterSyntax(context)).entries[0].value).toBe("/tmp/a;b.keytab");
  });
  it("edits and saves Hive session parameters before HiveConf and HiveVar", () => {
    const syntax = connectionParameterSyntax({ db_type: "hive" });
    const suffix = "?hive.exec.dynamic.partition=true#SourceTable=events";
    const document = parseConnectionParameters("transportMode=http;httpPath=gateway" + suffix, syntax);
    expect(document.entries.map((entry) => entry.value)).toEqual(["http", "gateway"]);
    document.entries[1].value = "new?#";
    const edited = writeConnectionParameters(document, document.entries);
    const session = "transportMode=http;httpPath=new%3F%23";
    expect(edited).toEqual({ value: session + suffix, errors: [] });
    const form = hiveKerberosFormConfig(edited.value);
    const saved = applyHiveKerberosSubmitConfig({ ...form, urlParams: edited.value, authMode: "kerberos", principal: "hive/_HOST@EXAMPLE.COM" });
    expect(saved.urlParams).toBe(session + ";principal=hive/_HOST@EXAMPLE.COM" + suffix);
    expect(applyHiveKerberosUrlParams(saved.urlParams, false, "")).toBe(edited.value);
  });
  it.each(["?x=1&principal=conf#y=2;principal=var", "#x=1;auth=kerberos", "?hive.exec.dynamic.partition=true"])("keeps an empty session distinct from %s", (suffix) => {
    const document = parseConnectionParameters(suffix, connectionParameterSyntax({ db_type: "hive" }));
    expect(document.entries).toEqual([]);
    expect(hiveKerberosFormConfig(suffix)).toMatchObject({ authMode: "none", principal: "" });
    const entry = { id: "new", key: "ssl", value: "true", hasEquals: true, editable: true };
    expect(writeConnectionParameters(document, [entry]).value).toBe("ssl=true" + suffix);
    expect(hiveParameterEditorValue(suffix, "kerberos", "hive/test")).toBe("principal=hive/test" + suffix);
    expect(applyHiveKerberosUrlParams("principal=hive/test" + suffix, false, "")).toBe(suffix);
  });
  it("keeps the last case-insensitive session principal effective after saving", () => {
    const urlParams = "principal=old&Principal=hive%2Flast%40EXAMPLE.COM?x=1;principal=conf#principal=var";
    const form = hiveKerberosFormConfig(urlParams);
    expect(form.principal).toBe("hive/last@EXAMPLE.COM");
    const saved = applyHiveKerberosSubmitConfig({ ...form, urlParams });
    expect(saved.urlParams).toBe("principal=hive%2Flast%40EXAMPLE.COM?x=1;principal=conf#principal=var");
    expect(hiveKerberosFormConfig(saved.urlParams).principal).toBe(form.principal);
    expect(hiveKerberosFormConfig("auth=kerberos;AUTH=noSasl;principal=old&principal=")).toMatchObject({ authMode: "none", principal: "" });
  });
  it("preserves mixed Hive separators when editing a row and uses a semicolon for new rows", () => {
    const syntax = connectionParameterSyntax({ db_type: "hive" });
    const document = parseConnectionParameters("transportMode=http&httpPath=old;principal=hive/_HOST@EXAMPLE.COM", syntax);
    document.entries[1].value = "a&b";
    const added = { id: "new", key: "ssl", value: "true", hasEquals: true, editable: true };
    const result = writeConnectionParameters(document, [...document.entries, added]);
    expect(result).toEqual({ value: "transportMode=http&httpPath=a%26b;principal=hive/_HOST@EXAMPLE.COM;ssl=true", errors: [] });
    expect(parseConnectionParameters(result.value, syntax).entries.map((entry) => entry.value)).toEqual(["http", "a&b", "hive/_HOST@EXAMPLE.COM", "true"]);
  });
  it("keeps the last principal edit across the authentication form, parameter table and save", () => {
    const saved = "keytab=%2ftmp%2fhive.keytab;principal=hive/old@EXAMPLE.COM";
    const form = hiveKerberosFormConfig(saved);
    form.principal = "hive/form@EXAMPLE.COM";
    form.krb5ConfPath = "/etc/pending.conf";
    const draft = hiveParameterEditorValue(saved, form.authMode, form.principal);
    const document = parseConnectionParameters(draft, connectionParameterSyntax({ db_type: "hive" }));
    expect(document.entries[1].value).toBe(form.principal);
    document.entries[1].value = "hive/table@EXAMPLE.COM";
    const edited = writeConnectionParameters(document, document.entries).value;
    const auth = hiveParameterAuthChange(draft, edited);
    expect(auth).toEqual({ authMode: "kerberos", principal: "hive/table@EXAMPLE.COM" });
    const submitted = applyHiveKerberosSubmitConfig({ ...form, ...auth, urlParams: edited });
    expect(submitted.urlParams).toBe(edited);
    expect(submitted.agentJavaOptions).toEqual(["-Djava.security.krb5.conf=/etc/pending.conf"]);
    expect(hiveKerberosFormConfig(submitted.urlParams).principal).toBe("hive/table@EXAMPLE.COM");
    expect(applyHiveKerberosUrlParams(edited, true, "hive/final@EXAMPLE.COM")).toBe("keytab=%2ftmp%2fhive.keytab;principal=hive/final@EXAMPLE.COM");
  });
  it("syncs adding and deleting a raw principal without resetting pending authentication on unrelated edits", () => {
    const source = "keytab=x&krb5Conf=y";
    const principal = "hive/_HOST@EXAMPLE.COM";
    const raw = source + ";principal=" + principal;
    expect(hiveParameterEditorValue(raw, "kerberos", principal)).toBe(raw);
    expect(hiveParameterAuthChange(source, raw)).toEqual({ authMode: "kerberos", principal });
    expect(hiveParameterAuthChange(raw, source)).toEqual({ authMode: "none", principal: "" });
    expect(hiveParameterAuthChange(raw, "auth=kerberos")).toEqual({ authMode: "kerberos", principal: "" });
    expect(hiveParameterEditorValue(raw, "none", principal)).toBe("keytab=x;krb5Conf=y");
    const pending = hiveParameterEditorValue(source, "kerberos", "");
    expect(hiveParameterAuthChange(pending, "keytab=changed;krb5Conf=y")).toBeUndefined();
  });
  it("patches only a selected key, retaining opaque and repeated parameters", () => {
    expect(patchConnectionParameter(source, "ssl-mode", "required")).toBe(source + "&ssl-mode=required");
    expect(patchConnectionParameter(source + "&ssl-mode=disabled", "ssl-mode", "required")).toBe(source + "&ssl-mode=required");
  });
  it("removes only an explicitly reset parameter", () => {
    expect(patchConnectionParameter(source + "&ssl-mode=required", "ssl-mode", null)).toBe(source);
  });
  it("replaces an explicitly edited opaque value without normalizing its neighbors", () => {
    expect(patchConnectionParameter("x=%2f&charset=%FF&y=a+b", "charset", "utf8mb4")).toBe("x=%2f&y=a+b&charset=utf8mb4");
  });
  it("keeps original bytes through MySQL charset controls", () => {
    const enabled = setMysqlDataCharset(source, "GBK");
    expect(enabled).toBe(source + "&dataCharset=GBK");
    expect(setMysqlDataCharset(enabled, "default")).toBe(source);
  });
  it("keeps original bytes through Oracle compatibility controls", () => {
    const enabled = withOracleLegacyCharset(source, "ZHS16GBK");
    expect(enabled).toBe(source + "&DBX_LEGACY_CHARSET=ZHS16GBK");
    expect(withOracleLegacyCharset(enabled, "")).toBe(source);
  });
  it("keeps original bytes through authentication controls and collapses only targeted aliases", () => {
    const enabled = setMysqlCleartextPasswordAuthEnabled(source + "&allowCleartextPasswords=false&enable_cleartext_plugin=false", true);
    expect(enabled).toBe(source + "&enable_cleartext_plugin=true");
    expect(setMysqlCleartextPasswordAuthEnabled(enabled, false)).toBe(source);
  });
  it("does not rewrite equivalent percent encodings for a no-op control update", () => {
    expect(patchConnectionParameter("charset=%75tf8mb4&unknown=%2f", "charset", "utf8mb4")).toBe("charset=%75tf8mb4&unknown=%2f");
  });

  it("replaces a Kerberos principal only in the Impala session and preserves other sections", () => {
    const suffix = "?auth=none#principal=source";
    const saved = "auth=NOSASL;AUTH=kerberos;%70rincipal=impala/test;httpPath=gate%3Bway" + suffix;
    const switched = setImpalaLdap(saved, true);
    expect(switched).toBe("httpPath=gate%3Bway;auth=LDAP" + suffix);
    expect(impalaSessionAuth(switched).ldap).toBe(true);
    const submit = applyHiveKerberosSubmitConfig({ ...hiveKerberosFormConfig(switched), urlParams: switched });
    expect(submit.urlParams).toBe(switched);
    expect(setImpalaLdap(switched, false)).toBe("httpPath=gate%3Bway" + suffix);
  });

  it("does not infer LDAP from JDBC options or from HiveConf and HiveVar", () => {
    expect(impalaSessionAuth("AuthMech=3")).toEqual({ ldap: false, jdbcAuthMechOnly: true });
    expect(impalaSessionAuth("AuthMech=3;auth=NOSASL?auth=LDAP")).toEqual({ ldap: false, jdbcAuthMechOnly: false });
    expect(impalaSessionAuth("transportMode=http?AuthMech=3#auth=LDAP")).toEqual({ ldap: false, jdbcAuthMechOnly: false });
    expect(impalaSessionAuth("auth=LDAP;AUTH=NOSASL")).toEqual({ ldap: false, jdbcAuthMechOnly: false });
  });
});
