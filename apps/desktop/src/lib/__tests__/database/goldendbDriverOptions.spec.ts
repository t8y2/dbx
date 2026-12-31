import { describe, expect, it } from "vitest";
import { GOLDENDB_CUSTOM_DRIVER_PROFILE, GOLDENDB_DEFAULT_JDBC_DRIVER_CLASS, defaultGoldendbJdbcUrl, goldendbCustomJdbcUrl, goldendbDriverModeForConfig } from "@/lib/database/goldendbDriverOptions";

describe("goldendbDriverOptions", () => {
  it("defaults to bundled MySQL driver unless custom profile or JAR paths are configured", () => {
    expect(goldendbDriverModeForConfig({ driver_profile: "goldendb", jdbc_driver_paths: [] })).toBe("builtin");
  });

  it("detects custom GoldenDB driver mode from profile or JAR paths", () => {
    expect(goldendbDriverModeForConfig({ driver_profile: GOLDENDB_CUSTOM_DRIVER_PROFILE })).toBe("custom");
    expect(goldendbDriverModeForConfig({ driver_profile: "goldendb", jdbc_driver_paths: [" /drivers/goldendb-jdbc.jar "] })).toBe("custom");
  });

  it("builds default GoldenDB JDBC URLs for single and cluster hosts", () => {
    expect(defaultGoldendbJdbcUrl({ host: "10.0.0.1", port: 5519, database: "spn_db" })).toBe("jdbc:goldendb://10.0.0.1:5519/spn_db");
    expect(defaultGoldendbJdbcUrl({ host: "", port: 0, database: "" })).toBe("jdbc:goldendb://127.0.0.1:3306");
    expect(defaultGoldendbJdbcUrl({ host: "10.0.0.1:5519,10.0.0.2:5519,10.0.0.3:5519", port: 5519, database: "spn_db" })).toBe("jdbc:goldendb:masterslave://10.0.0.1:5519,10.0.0.2:5519,10.0.0.3:5519/spn_db");
  });

  it("preserves explicit custom cluster JDBC URL verbatim and exposes default driver class", () => {
    const clusterUrl = "jdbc:goldendb:masterslave://10.0.0.1:5519, 10.0.0.2:5519,10.0.0.3:5519/spn_db?characterEncoding=utf8&useBlackList=true";
    expect(
      goldendbCustomJdbcUrl({
        host: "10.0.0.1",
        port: 5519,
        database: "spn_db",
        connection_string: `  ${clusterUrl}  `,
      }),
    ).toBe(clusterUrl);
    expect(GOLDENDB_DEFAULT_JDBC_DRIVER_CLASS).toBe("com.goldendb.jdbc.Driver");
  });

  it("merges url_params into generated and explicit custom JDBC URLs without overwriting existing keys", () => {
    expect(
      goldendbCustomJdbcUrl({
        host: "10.0.0.1",
        port: 5519,
        database: "spn_db",
        url_params: "?characterEncoding=utf8&useBlackList=true",
      }),
    ).toBe("jdbc:goldendb://10.0.0.1:5519/spn_db?characterEncoding=utf8&useBlackList=true");

    expect(
      goldendbCustomJdbcUrl({
        host: "10.0.0.1",
        port: 5519,
        database: "spn_db",
        connection_string: "jdbc:goldendb:masterslave://10.0.0.1:5519,10.0.0.2:5519/spn_db?characterEncoding=utf8",
        url_params: "characterEncoding=gbk&socketTimeout=60000",
      }),
    ).toBe("jdbc:goldendb:masterslave://10.0.0.1:5519,10.0.0.2:5519/spn_db?characterEncoding=utf8&socketTimeout=60000");
  });
});
