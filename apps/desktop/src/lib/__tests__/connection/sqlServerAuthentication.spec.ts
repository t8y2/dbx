import { describe, expect, it } from "vitest";
import {
  isValidSqlServerCertificateHostName,
  setSqlServerAuthentication,
  setSqlServerCaCertPath,
  setSqlServerCertificateHostName,
  setSqlServerTrustServerCertificate,
  sqlServerAuthentication,
  sqlServerCaCertPath,
  sqlServerCertificateHostName,
  sqlServerTrustServerCertificate,
  sqlServerUsesWindowsAuthentication,
  sqlServerWindowsTlsEncryptionDisabled,
} from "@/lib/connection/sqlServerAuthentication";

describe("SQL Server authentication parameters", () => {
  it.each([undefined, "", "applicationName=DBX", "integratedSecurity=true", "sqlserverAuth=sql"])("keeps existing SQL authentication for %s", (params) => {
    expect(sqlServerAuthentication(params)).toBe("sql");
  });

  it.each(["sqlserverAuth=windows", "?applicationName=DBX&SQLSERVERAUTH= Windows ", "applicationName={DBX; Client};sqlserverAuth={windows}", "sqlserverAuth=windows&sqlserverAuth=WINDOWS"])("reads Windows authentication from %s", (params) => {
    expect(sqlServerAuthentication(params)).toBe("windows");
  });

  it.each(["sqlserverAuth=", "sqlserverAuth", "sqlserverAuth=other", "sqlserverAuth=sql;sqlserverAuth=windows", "applicationName={DBX;sqlserverAuth=windows"])("rejects invalid or conflicting settings: %s", (params) => {
    expect(sqlServerAuthentication(params)).toBe("invalid");
  });

  it("does not mistake text inside braced values for authentication settings", () => {
    expect(sqlServerAuthentication("applicationName={DBX}};sqlserverAuth=windows}")).toBe("sql");
  });

  it.each(["?applicationName=DBX%20Client&encrypt=true", "applicationName={DBX; Client};password=50%;encrypt=false", "applicationName={DBX}}; Client};custom={a&b};encrypt=false", "integratedSecurity=true;authenticationScheme=JavaKerberos"])(
    "preserves unrelated parameters when changing authentication and back: %s",
    (params) => {
      const windows = setSqlServerAuthentication(params, "windows");
      expect(sqlServerAuthentication(windows)).toBe("windows");
      expect(setSqlServerAuthentication(windows, "sql")).toBe(params);
    },
  );

  it("replaces duplicate or invalid values with one unambiguous mode", () => {
    expect(setSqlServerAuthentication("sqlserverAuth=sql;applicationName=DBX;SQLSERVERAUTH=unknown", "windows")).toBe("applicationName=DBX;sqlserverAuth=windows");
    expect(setSqlServerAuthentication("sqlserverAuth=windows", "sql")).toBe("");
  });

  it("limits Windows authentication to SQL Server connections", () => {
    expect(sqlServerUsesWindowsAuthentication({ db_type: "sqlserver", url_params: "sqlserverAuth=windows" })).toBe(true);
    expect(sqlServerUsesWindowsAuthentication({ db_type: "mysql", url_params: "sqlserverAuth=windows" })).toBe(false);
  });

  it("detects disabled TLS encryption outside braced values", () => {
    expect(sqlServerWindowsTlsEncryptionDisabled("sqlserverAuth=windows")).toBe(false);
    expect(sqlServerWindowsTlsEncryptionDisabled("sqlserverAuth=windows;encrypt=true")).toBe(false);
    expect(sqlServerWindowsTlsEncryptionDisabled("applicationName={encrypt=false};sqlserverAuth=windows")).toBe(false);
    expect(sqlServerWindowsTlsEncryptionDisabled("sqlserverAuth=windows;encrypt=false")).toBe(true);
    expect(sqlServerWindowsTlsEncryptionDisabled("sqlserverAuth=windows&sqlserverEncryption=disabled")).toBe(true);
  });

  it("shows and clears imported certificate options with percent-encoded keys", () => {
    const params = "?sqlserverAuth=windows&trustServerCertificate=false&TRUST%53erverCertificate=%74rue&sslroot%63ert=C%3A%5Ccerts%5Cca.pem&hostNameIn%43ertificate=db.internal.local";
    expect(sqlServerTrustServerCertificate(params)).toBe("trust");
    expect(sqlServerCaCertPath(params)).toBe("C:\\certs\\ca.pem");
    expect(sqlServerCertificateHostName(params)).toBe("db.internal.local");

    const verified = setSqlServerTrustServerCertificate(params, false);
    expect(verified).toBe("?sqlserverAuth=windows&sslroot%63ert=C%3A%5Ccerts%5Cca.pem&hostNameIn%43ertificate=db.internal.local");
    expect(sqlServerTrustServerCertificate(verified)).toBe("verify");
    const clearedCa = setSqlServerCaCertPath(verified, "");
    expect(setSqlServerCertificateHostName(clearedCa, "")).toBe("?sqlserverAuth=windows");
  });

  it("writes a CA path with a closing brace in the form the native driver percent-decodes", () => {
    const path = "C:\\certs\\ca}1.pem";
    const params = setSqlServerCaCertPath("sqlserverAuth=windows", path);
    expect(params).toBe("sqlserverAuth=windows&sslrootcert=C%3A%5Ccerts%5Cca%7D1.pem");
    expect(sqlServerCaCertPath(params)).toBe(path);
  });

  it("manages Windows TLS certificate verification options without corrupting other parameters", () => {
    expect(sqlServerTrustServerCertificate("sqlserverAuth=windows")).toBe("verify");
    expect(sqlServerTrustServerCertificate("sqlserverAuth=windows;trustServerCertificate=false")).toBe("verify");
    expect(sqlServerTrustServerCertificate("sqlserverAuth=windows;trustServerCertificate=true")).toBe("trust");
    expect(sqlServerTrustServerCertificate("sqlserverAuth=windows;trustServerCertificate=maybe")).toBe("invalid");

    const trusted = setSqlServerTrustServerCertificate("applicationName={DBX; Client};sqlserverAuth=windows", true);
    expect(trusted).toBe("applicationName={DBX; Client};sqlserverAuth=windows;trustServerCertificate=true");
    expect(setSqlServerTrustServerCertificate(trusted, false)).toBe("applicationName={DBX; Client};sqlserverAuth=windows");

    const withCa = setSqlServerCaCertPath("sqlserverAuth=windows", "C:\\certs\\ca;1.pem");
    expect(withCa).toBe("sqlserverAuth=windows&sslrootcert={C:\\certs\\ca;1.pem}");
    expect(sqlServerCaCertPath(withCa)).toBe("C:\\certs\\ca;1.pem");
    expect(setSqlServerCaCertPath(withCa, "")).toBe("sqlserverAuth=windows");

    const withHost = setSqlServerCertificateHostName(withCa, "db.internal.local");
    expect(sqlServerCertificateHostName(withHost)).toBe("db.internal.local");
    expect(isValidSqlServerCertificateHostName("db.internal.local")).toBe(true);
    expect(isValidSqlServerCertificateHostName("bad/host")).toBe(false);
  });
});
