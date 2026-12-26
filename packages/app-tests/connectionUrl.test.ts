import { strict as assert } from "node:assert";
import { test } from "vitest";
import { applyParsedConnectionUrl, externalBasePath, normalizeMongoConnectionString, parseConnectionUrl, resolveMilvusEndpoint } from "../../apps/desktop/src/lib/connection/connectionUrl.ts";
import { connectionUrlPlaceholder } from "../../apps/desktop/src/lib/connection/connectionPresentation.ts";
import { h2FileJdbcUrlWithPath } from "../../apps/desktop/src/lib/database/h2Connection.ts";

test("parses postgres connection URLs", () => {
  assert.deepEqual(parseConnectionUrl("postgresql://alice:secret@db.example.com:5433/app?sslmode=require"), {
    dbType: "postgres",
    driverProfile: "postgres",
    driverLabel: "PostgreSQL",
    host: "db.example.com",
    port: 5433,
    username: "alice",
    password: "secret",
    database: "app",
    urlParams: "sslmode=require",
    ssl: true,
  });
});

test("parses Databend Cloud DSNs and retains TLS and warehouse for the JDBC agent", () => {
  const parsed = parseConnectionUrl("databend://alice:p%40ss%3Aword@warehouse.example.com:443/default?warehouse=default");

  assert.deepEqual(parsed, {
    dbType: "databend",
    driverProfile: "databend",
    driverLabel: "Databend",
    host: "warehouse.example.com",
    port: 443,
    username: "alice",
    password: "p@ss:word",
    database: "default",
    urlParams: "warehouse=default&ssl=true",
    ssl: true,
  });
  const applied = applyParsedConnectionUrl({ name: "cloud", db_type: "databend" } as any, parsed);
  assert.equal(applied.url_params, "warehouse=default&ssl=true");
  assert.equal(applied.ssl, true);
  assert.equal(applied.username, "alice");
  assert.equal(applied.password, "p@ss:word");
  assert.equal(applied.connection_string, undefined);
  assert.ok(!applied.url_params?.includes("p%40ss"));
});

test("uses HTTPS and port 443 by default for native Databend DSNs", () => {
  const parsed = parseConnectionUrl("databend://alice:secret@warehouse.example.com/analytics?warehouse=etl");

  assert.equal(parsed.port, 443);
  assert.equal(parsed.database, "analytics");
  assert.equal(parsed.ssl, true);
  assert.equal(parsed.urlParams, "warehouse=etl&ssl=true");
});

test("keeps explicit TLS and warehouse in %s URLs", () => {
  for (const scheme of ["databend", "jdbc:databend"]) {
    const parsed = parseConnectionUrl(`${scheme}://alice:secret@warehouse.example.com:443/default?ssl=true&warehouse=default`);

    assert.equal(parsed.dbType, "databend");
    assert.equal(parsed.port, 443);
    assert.equal(parsed.ssl, true);
    assert.equal(parsed.urlParams, "ssl=true&warehouse=default");
  }
});

test("translates Databend sslmode=%s into the JDBC ssl flag", () => {
  for (const mode of ["enable", "require"]) {
    const parsed = parseConnectionUrl(`jdbc:databend://warehouse.example.com:443/default?sslmode=${mode}&warehouse=default`);

    assert.equal(parsed.ssl, true);
    assert.equal(new URLSearchParams(parsed.urlParams).get("ssl"), "true");
    assert.equal(new URLSearchParams(parsed.urlParams).get("warehouse"), "default");
  }
});

test("uses port 443 for secure Databend JDBC URLs without an explicit port", () => {
  const parsed = parseConnectionUrl("jdbc:databend://warehouse.example.com/default?ssl=true&warehouse=default");

  assert.equal(parsed.port, 443);
  assert.equal(parsed.ssl, true);
});

test("preserves the JDBC Databend plaintext default for local servers", () => {
  const parsed = parseConnectionUrl("jdbc:databend://root@localhost/default");

  assert.equal(parsed.port, 8000);
  assert.equal(parsed.ssl, false);
  assert.equal(parsed.urlParams, "");
});

test("respects disabled TLS in native Databend DSNs without losing explicit ports", () => {
  const parsed = parseConnectionUrl("databend://root:@localhost:8000/default?sslmode=disable");

  assert.equal(parsed.port, 8000);
  assert.equal(parsed.ssl, false);
  assert.equal(parsed.urlParams, "sslmode=disable&ssl=false");
  assert.equal(parseConnectionUrl("databend://root@localhost/default?sslmode=disable").port, 80);
});

test("respects an explicit Databend ssl=false flag", () => {
  const parsed = parseConnectionUrl("databend://root@localhost:8000/default?ssl=false");

  assert.equal(parsed.port, 8000);
  assert.equal(parsed.ssl, false);
  assert.equal(parsed.urlParams, "ssl=false");
});

test("does not treat port 443 alone as TLS for a Databend JDBC URL", () => {
  const parsed = parseConnectionUrl("jdbc:databend://localhost:443/default");

  assert.equal(parsed.ssl, false);
  assert.equal(parsed.urlParams, "");
});

test("preserves typed credentials when importing a credential-free Databend URL", () => {
  const parsed = parseConnectionUrl("databend://warehouse.example.com:443/default?warehouse=default");
  const applied = applyParsedConnectionUrl({ name: "cloud", db_type: "databend", username: "typed-user", password: "typed-secret" } as any, parsed);

  assert.equal(applied.username, "typed-user");
  assert.equal(applied.password, "typed-secret");
  assert.equal(applied.url_params, "warehouse=default&ssl=true");
});

test("rejects invalid or conflicting Databend TLS options: %s", () => {
  for (const params of ["ssl=invalid", "sslmode=invalid", "ssl=false&sslmode=require", "ssl=true&sslmode=disable"]) {
    assert.throws(() => parseConnectionUrl(`databend://alice:secret@warehouse.example.com/default?${params}`), /Databend.*(?:ssl|sslmode)/);
  }
});

test("preserves encoded Databend warehouse parameters and decodes credentials and database", () => {
  const parsed = parseConnectionUrl("databend://alice%40example.com:p%2Bss%26word@warehouse.example.com/analytics%20db?warehouse=etl%2Dwh&role=reader");

  assert.equal(parsed.username, "alice@example.com");
  assert.equal(parsed.password, "p+ss&word");
  assert.equal(parsed.database, "analytics db");
  assert.equal(parsed.urlParams, "warehouse=etl%2Dwh&role=reader&ssl=true");
});

test("normalizes Databend TLS options for the JDBC driver: %s", () => {
  for (const params of ["SSL=TRUE", "%73sl=%74rue", "Ssl=%20true%20", "SSLMODE=REQUIRE", "sslmode=%20ENABLE%20"]) {
    const parsed = parseConnectionUrl(`databend://warehouse.example.com/default?${params}&warehouse=default`);
    const options = new URLSearchParams(parsed.urlParams);

    assert.equal(parsed.ssl, true);
    assert.equal(parsed.port, 443);
    assert.equal(options.get("ssl"), "true");
    assert.equal(options.get("warehouse"), "default");
    assert.ok(!parsed.urlParams.includes("%20"));
    assert.ok(!parsed.urlParams.includes("SSL"));
  }
});

test("rejects duplicate Databend TLS parameters: %s", () => {
  for (const params of ["ssl=false&ssl=true", "SSL=true&ssl=true", "sslmode=disable&sslmode=require", "%73sl=true&ssl=false"]) {
    assert.throws(() => parseConnectionUrl(`databend://warehouse.example.com/default?${params}`), /Duplicate Databend/);
  }
});

test("does not interpret semicolons inside Databend parameter values as TLS options", () => {
  const parsed = parseConnectionUrl("databend://warehouse.example.com/default?warehouse=etl;ssl=false");

  assert.equal(parsed.ssl, true);
  assert.equal(parsed.port, 443);
  assert.equal(parsed.urlParams, "warehouse=etl;ssl=false&ssl=true");
});

test("rejects semicolon-delimited Databend TLS values that JDBC cannot consume", () => {
  assert.throws(() => parseConnectionUrl("databend://warehouse.example.com/default?ssl=true;warehouse=default"), /Invalid Databend ssl parameter/);
});

test("keeps the local JDBC port when Databend TLS is explicitly disabled", () => {
  const parsed = parseConnectionUrl("jdbc:databend://root@localhost/default?sslmode=disable");

  assert.equal(parsed.ssl, false);
  assert.equal(parsed.port, 8000);
  assert.equal(parsed.urlParams, "sslmode=disable");
});

test("shows a Databend DSN example in the connection form", () => {
  assert.equal(connectionUrlPlaceholder("databend"), "databend://user:password@host:443/default?warehouse=default");
});

test("parses KWDB connection URLs", () => {
  assert.deepEqual(parseConnectionUrl("kwdb://root:secret@kw.example.com/defaultdb?sslmode=require"), {
    dbType: "kwdb",
    driverProfile: "kwdb",
    driverLabel: "KWDB",
    host: "kw.example.com",
    port: 26257,
    username: "root",
    password: "secret",
    database: "defaultdb",
    urlParams: "sslmode=require",
    ssl: true,
  });
});

test("uses the Dameng display name without changing its connection profile", () => {
  const parsed = parseConnectionUrl("dm://SYSDBA:password@127.0.0.1:5236/DAMENG");

  assert.equal(parsed.dbType, "dameng");
  assert.equal(parsed.driverProfile, "dm");
  assert.equal(parsed.driverLabel, "达梦 Dameng");
});

test("parses %s connection URLs as native KingBase connections", () => {
  for (const scheme of ["kingbase", "kingbase8", "jdbc:kingbase8"]) {
    assert.deepEqual(parseConnectionUrl(`${scheme}://framework:secret@172.21.203.70:443/hq_official?sslmode=disable`), {
      dbType: "kingbase",
      driverProfile: "kingbase",
      driverLabel: "金仓KingbaseES",
      host: "172.21.203.70",
      port: 443,
      username: "framework",
      password: "secret",
      database: "hq_official",
      urlParams: "sslmode=disable",
      ssl: false,
    });
  }
});

test("shows the vendor KingBase URL scheme in the connection form", () => {
  assert.equal(connectionUrlPlaceholder("kingbase"), "kingbase8://user:password@host:54321/database");
});

test("shows the H2 URL scheme in the connection form for tcp and file modes", () => {
  assert.equal(connectionUrlPlaceholder("h2"), "jdbc:h2:tcp://host:9092/database");
  assert.equal(connectionUrlPlaceholder("h2", "file"), "jdbc:h2:file:/path/to/database");
  assert.equal(connectionUrlPlaceholder("h2", "h2"), "jdbc:h2:tcp://host:9092/database");
});

test("applies a credential-free KingBase URL without clearing typed credentials", () => {
  const parsed = parseConnectionUrl("kingbase8://172.21.203.70:443/hq_official");
  const applied = applyParsedConnectionUrl({ name: "hq", db_type: "kingbase", username: "framework", password: "typed-secret" } as any, parsed);

  assert.equal(applied.host, "172.21.203.70");
  assert.equal(applied.port, 443);
  assert.equal(applied.database, "hq_official");
  assert.equal(applied.username, "framework");
  assert.equal(applied.password, "typed-secret");
});

test("applies a credential-free URL without clearing same-profile typed credentials", () => {
  const parsed = parseConnectionUrl("postgresql://db.example.com:5433/app?sslmode=require");
  const applied = applyParsedConnectionUrl({ name: "app", db_type: "postgres", username: "typed-user", password: "typed-secret" } as any, parsed);

  assert.equal(applied.host, "db.example.com");
  assert.equal(applied.port, 5433);
  assert.equal(applied.database, "app");
  assert.equal(applied.url_params, "sslmode=require");
  assert.equal(applied.ssl, true);
  assert.equal(applied.username, "typed-user");
  assert.equal(applied.password, "typed-secret");
});

test("uses explicit URL credentials instead of same-profile typed credentials", () => {
  const parsed = parseConnectionUrl("postgresql://url%40user:url%40secret@db.example.com/app");
  const applied = applyParsedConnectionUrl({ name: "app", db_type: "postgres", username: "typed-user", password: "typed-secret" } as any, parsed);

  assert.equal(applied.username, "url@user");
  assert.equal(applied.password, "url@secret");
});

test("does not carry typed credentials to a different URL profile", () => {
  const parsed = parseConnectionUrl("postgresql://db.example.com/app");
  const applied = applyParsedConnectionUrl({ name: "app", db_type: "mysql", username: "mysql-user", password: "mysql-secret" } as any, parsed);

  assert.equal(applied.db_type, "postgres");
  assert.equal(applied.username, "");
  assert.equal(applied.password, "");
});

test("does not carry typed credentials between driver profiles of the same database type", () => {
  const parsed = parseConnectionUrl("mariadb://db.example.com/app");
  const applied = applyParsedConnectionUrl({ name: "app", db_type: "mysql", driver_profile: "mysql", username: "mysql-user", password: "mysql-secret" } as any, parsed);

  assert.equal(applied.db_type, "mysql");
  assert.equal(applied.driver_profile, "mariadb");
  assert.equal(applied.username, "");
  assert.equal(applied.password, "");
});

test("keeps empty same-profile form credentials empty for a credential-free URL", () => {
  const parsed = parseConnectionUrl("postgresql://db.example.com/app");
  const applied = applyParsedConnectionUrl({ name: "app", db_type: "postgres", username: "", password: "" } as any, parsed);

  assert.equal(applied.username, "");
  assert.equal(applied.password, "");
});

test("parses mysql URLs with encoded credentials", () => {
  const parsed = parseConnectionUrl("mysql://root:p%40ss@127.0.0.1/shop?charset=utf8mb4");

  assert.equal(parsed.dbType, "mysql");
  assert.equal(parsed.driverProfile, "mysql");
  assert.equal(parsed.host, "127.0.0.1");
  assert.equal(parsed.port, 3306);
  assert.equal(parsed.username, "root");
  assert.equal(parsed.password, "p@ss");
  assert.equal(parsed.database, "shop");
  assert.equal(parsed.urlParams, "charset=utf8mb4");
});

test("parses mysql URL name as decoded connection name", () => {
  const parsed = parseConnectionUrl("mysql://root:123456@localhost/?name=%E5%85%AC%E5%8F%B8+-+%E6%9C%AC%E5%9C%B0Docker&charset=utf8mb4");

  assert.equal(parsed.name, "公司 - 本地Docker");
  assert.equal(parsed.host, "localhost");
  assert.equal(parsed.username, "root");
  assert.equal(parsed.password, "123456");
  assert.equal(parsed.urlParams, "charset=utf8mb4");
});

test("consumes mysql URL name when it is the only URL param", () => {
  const parsed = parseConnectionUrl("mysql://root:123456@localhost/?name=%E5%85%AC%E5%8F%B8+-+%E6%9C%AC%E5%9C%B0Docker");

  assert.equal(parsed.name, "公司 - 本地Docker");
  assert.equal(parsed.urlParams, "");
});

test("removes only the connection name from URL params", () => {
  const parsed = parseConnectionUrl("mysql://root@localhost/app?Name=Analytics+Local&ssl-mode=required");

  assert.equal(parsed.name, "Analytics Local");
  assert.equal(parsed.database, "app");
  assert.equal(parsed.urlParams, "ssl-mode=required");
  assert.equal(parsed.ssl, true);
});

test("parses mysql TLS URL params into the SSL switch state", () => {
  assert.equal(parseConnectionUrl("mysql://root@tidb.example.com:4000/test?ssl-mode=required").ssl, true);
  assert.equal(parseConnectionUrl("mysql://root@tidb.example.com:4000/test?require_ssl=true").ssl, true);
  assert.equal(parseConnectionUrl("jdbc:mysql://db.example.com/test?useSSL=true&requireSSL=true&verifyServerCertificate=true").ssl, true);
  assert.equal(parseConnectionUrl("jdbc:mysql://db.example.com/test?verifyServerCertificate=true").ssl, true);
  assert.equal(parseConnectionUrl("jdbc:mysql://db.example.com/test?useSSL=false").ssl, false);
  assert.equal(parseConnectionUrl("jdbc:mysql://db.example.com/test?useSSL=false&requireSSL=true&verifyServerCertificate=true").ssl, false);
});

test("uses the last duplicate MySQL JDBC TLS parameter", () => {
  assert.equal(parseConnectionUrl("jdbc:mysql://db.example.com/test?useSSL=false&useSSL=true&requireSSL=true").ssl, true);
  assert.equal(parseConnectionUrl("jdbc:mysql://db.example.com/test?useSSL=true&useSSL=false&requireSSL=true").ssl, false);
});

test("keeps the MySQL forward address and enables TLS for a separate server name", () => {
  const parsed = parseConnectionUrl("mysql://root@127.0.0.1:13306/test?ssl-mode=preferred&tlsServerName=gateway.example.com");
  assert.equal(parsed.host, "127.0.0.1");
  assert.equal(parsed.port, 13306);
  assert.equal(parsed.ssl, true);
  assert.equal(parsed.urlParams, "ssl-mode=preferred&tlsServerName=gateway.example.com");
});

test("parses TiDB Cloud MySQL URLs as TLS connections", () => {
  const parsed = parseConnectionUrl("mysql://root:secret@gateway01.us-west-2.prod.aws.tidbcloud.com:4000/test");

  assert.equal(parsed.dbType, "mysql");
  assert.equal(parsed.ssl, true);
});

test("parses MySQL JDBC user and password URL params as credentials", () => {
  const parsed = parseConnectionUrl("jdbc:mysql://127.0.0.1:1234/example?user=admin&password=pwd&useUnicode=true&characterEncoding=UTF8&useSSL=false");

  assert.equal(parsed.dbType, "mysql");
  assert.equal(parsed.host, "127.0.0.1");
  assert.equal(parsed.port, 1234);
  assert.equal(parsed.username, "admin");
  assert.equal(parsed.password, "pwd");
  assert.equal(parsed.database, "example");
  assert.equal(parsed.urlParams, "useUnicode=true&characterEncoding=UTF8&useSSL=false");
});

test("parses OceanBase native JDBC URLs", () => {
  const parsed = parseConnectionUrl("jdbc:oceanbase://127.0.0.1:2881/test");

  assert.equal(parsed.dbType, "mysql");
  assert.equal(parsed.driverProfile, "oceanbase");
  assert.equal(parsed.driverLabel, "OceanBase");
  assert.equal(parsed.host, "127.0.0.1");
  assert.equal(parsed.port, 2881);
  assert.equal(parsed.database, "test");
  assert.equal(parsed.urlParams, "");
});

test("uses the OceanBase profile default port for non-JDBC URLs without an explicit port", () => {
  assert.equal(parseConnectionUrl("oceanbase://127.0.0.1/test").port, 2883);
});

test("uses the OceanBase JDBC driver default port when the URL omits it", () => {
  assert.equal(parseConnectionUrl("jdbc:oceanbase://127.0.0.1/test").port, 3306);
});

test("parses OceanBase JDBC user and password URL params as credentials", () => {
  const parsed = parseConnectionUrl("jdbc:oceanbase://127.0.0.1:2881/test?user=root%40tenant&password=p%40ss&useUnicode=true");

  assert.equal(parsed.username, "root@tenant");
  assert.equal(parsed.password, "p@ss");
  assert.equal(parsed.urlParams, "useUnicode=true");
});

test("preserves the selected OceanBase MySQL profile for native JDBC URLs", () => {
  const parsed = parseConnectionUrl("jdbc:oceanbase://127.0.0.1:2881/test", "oceanbase");

  assert.equal(parsed.dbType, "mysql");
  assert.equal(parsed.driverProfile, "oceanbase");
  assert.equal(parsed.driverLabel, "OceanBase");
});

test("preserves the selected OceanBase Oracle profile for native JDBC URLs", () => {
  const parsed = parseConnectionUrl("jdbc:oceanbase://127.0.0.1:2881/sys?user=SYS&password=secret&useSSL=false", "oceanbase-oracle");

  assert.equal(parsed.dbType, "oceanbase-oracle");
  assert.equal(parsed.driverProfile, "oceanbase-oracle");
  assert.equal(parsed.driverLabel, "OceanBase Oracle Mode");
  assert.equal(parsed.username, "SYS");
  assert.equal(parsed.password, "secret");
  assert.equal(parsed.urlParams, "useSSL=false");
});

test("parses explicit OceanBase Oracle-mode JDBC URLs", () => {
  const parsed = parseConnectionUrl("jdbc:oceanbase:oracle://ob.example.com/sys?user=SYS&password=secret&useSSL=false");

  assert.equal(parsed.dbType, "oceanbase-oracle");
  assert.equal(parsed.driverProfile, "oceanbase-oracle");
  assert.equal(parsed.host, "ob.example.com");
  assert.equal(parsed.port, 3306);
  assert.equal(parsed.database, "sys");
  assert.equal(parsed.username, "SYS");
  assert.equal(parsed.password, "secret");
  assert.equal(parsed.urlParams, "useSSL=false");
});

test("does not parse OceanBase load-balance JDBC URLs as single-host connections", () => {
  assert.throws(() => parseConnectionUrl("jdbc:oceanbase:loadbalance://host1:2881,host2:2881/test"), /loadbalance/);
  assert.throws(() => parseConnectionUrl("jdbc:oceanbase:oracle:loadbalance://host1:2881,host2:2881/sys"), /loadbalance/);
});

test("parses MySQL JDBC URL params with ProxySQL multi-at usernames", () => {
  const parsed = parseConnectionUrl("jdbc:mysql://127.0.0.1:6033/example?user=xxxxx%40db_readonly%40127.0.0.1&password=p%40wd&useSSL=false");

  assert.equal(parsed.dbType, "mysql");
  assert.equal(parsed.host, "127.0.0.1");
  assert.equal(parsed.port, 6033);
  assert.equal(parsed.username, "xxxxx@db_readonly@127.0.0.1");
  assert.equal(parsed.password, "p@wd");
  assert.equal(parsed.database, "example");
  assert.equal(parsed.urlParams, "useSSL=false");
});

test("leaves non-JDBC MySQL user and password URL params untouched", () => {
  const parsed = parseConnectionUrl("mysql://127.0.0.1:1234/example?user=admin&password=pwd&charset=utf8mb4");

  assert.equal(parsed.username, "");
  assert.equal(parsed.password, "");
  assert.equal(parsed.urlParams, "user=admin&password=pwd&charset=utf8mb4");
});

test("parses Redis insecure TLS URL fragments into URL params", () => {
  const parsed = parseConnectionUrl("rediss://default:secret@redis.example.com:6379/0#insecure");

  assert.equal(parsed.dbType, "redis");
  assert.equal(parsed.host, "redis.example.com");
  assert.equal(parsed.port, 6379);
  assert.equal(parsed.username, "default");
  assert.equal(parsed.password, "secret");
  assert.equal(parsed.database, "0");
  assert.equal(parsed.urlParams, "insecure=true");
  assert.equal(parsed.ssl, true);
});

test("parses JDBC URLs by using the inner database URL", () => {
  const postgres = parseConnectionUrl("jdbc:postgresql://alice:secret@db.example.com:5433/app?sslmode=require");
  assert.equal(postgres.dbType, "postgres");
  assert.equal(postgres.driverProfile, "postgres");
  assert.equal(postgres.host, "db.example.com");
  assert.equal(postgres.port, 5433);
  assert.equal(postgres.username, "alice");
  assert.equal(postgres.password, "secret");
  assert.equal(postgres.database, "app");
  assert.equal(postgres.urlParams, "sslmode=require");

  const mysql = parseConnectionUrl("jdbc:mysql://root:p%40ss@127.0.0.1:3307/shop?charset=utf8mb4");
  assert.equal(mysql.dbType, "mysql");
  assert.equal(mysql.driverProfile, "mysql");
  assert.equal(mysql.host, "127.0.0.1");
  assert.equal(mysql.port, 3307);
  assert.equal(mysql.username, "root");
  assert.equal(mysql.password, "p@ss");
  assert.equal(mysql.database, "shop");
  assert.equal(mysql.urlParams, "charset=utf8mb4");
});

test("parses Hive JDBC URLs using HTTP transport", () => {
  const source = "jdbc:hive2://hive.example.com:20001/;transportMode=http;httpPath=cliservice;auth=noSasl";
  const parsed = parseConnectionUrl(source);

  assert.equal(parsed.dbType, "hive");
  assert.equal(parsed.driverProfile, "hive");
  assert.equal(parsed.driverLabel, "Apache Hive");
  assert.equal(parsed.host, "hive.example.com");
  assert.equal(parsed.port, 20001);
  assert.equal(parsed.database, undefined);
  assert.equal(parsed.urlParams, "transportMode=http;httpPath=cliservice;auth=noSasl");
  assert.equal(parsed.connectionString, source);
});

test("preserves Hive HTTP URL parameters after the noSasl authentication setting", () => {
  const source = "jdbc:hive2://hive.example.com:20001/;transportMode=http;httpPath=cliservice;auth=noSasl?ds=2";
  const parsed = parseConnectionUrl(source);

  assert.equal(parsed.dbType, "hive");
  assert.equal(parsed.host, "hive.example.com");
  assert.equal(parsed.port, 20001);
  assert.equal(parsed.urlParams, "transportMode=http;httpPath=cliservice;auth=noSasl?ds=2");
  assert.equal(parsed.connectionString, source);
});

test("parses Hive JDBC URLs with a database and SSL parameter", () => {
  const source = "jdbc:hive2://hive.example.com/default;transportMode=http;httpPath=cliservice;ssl=true";
  const parsed = parseConnectionUrl(source);

  assert.equal(parsed.host, "hive.example.com");
  assert.equal(parsed.port, 10000);
  assert.equal(parsed.database, "default");
  assert.equal(parsed.urlParams, "transportMode=http;httpPath=cliservice");
  assert.equal(parsed.ssl, true);
  assert.equal(parsed.connectionString, source);
});

test("preserves multi-host Hive ZooKeeper JDBC URLs", () => {
  const source = "jdbc:hive2://zk1.example.com:2181,zk2.example.com:2181/default;serviceDiscoveryMode=zooKeeper;zooKeeperNamespace=hiveserver2";
  const parsed = parseConnectionUrl(source);

  assert.equal(parsed.host, "zk1.example.com");
  assert.equal(parsed.port, 2181);
  assert.equal(parsed.database, "default");
  assert.equal(parsed.urlParams, "serviceDiscoveryMode=zooKeeper;zooKeeperNamespace=hiveserver2");
  assert.equal(parsed.connectionString, source);
});

test("maps Hive JDBC credentials and SSL to structured fields while preserving parameter sections", () => {
  const source = "jdbc:hive2://hive.example.com:10000/analytics;user=alice;password=secret;ssl=true;transportMode=http?hive.exec.dynamic.partition=true#SourceTable=events";
  const parsed = parseConnectionUrl(source);

  assert.equal(parsed.username, "alice");
  assert.equal(parsed.password, "secret");
  assert.equal(parsed.ssl, true);
  assert.equal(parsed.urlParams, "transportMode=http?hive.exec.dynamic.partition=true#SourceTable=events");
  assert.equal(parsed.connectionString, source);
});

test("parses TDengine WebSocket JDBC URLs", () => {
  const parsed = parseConnectionUrl("jdbc:TAOS-WS://root:taosdata@td.example.com:6041/power?timezone=UTC");

  assert.equal(parsed.dbType, "tdengine");
  assert.equal(parsed.driverProfile, "tdengine");
  assert.equal(parsed.driverLabel, "TDengine");
  assert.equal(parsed.host, "td.example.com");
  assert.equal(parsed.port, 6041);
  assert.equal(parsed.username, "root");
  assert.equal(parsed.password, "taosdata");
  assert.equal(parsed.database, "power");
  assert.equal(parsed.urlParams, "timezone=UTC");
  assert.equal(parsed.ssl, false);
});

test("parses TDengine WebSocket JDBC URLs with useSSL=true", () => {
  const parsed = parseConnectionUrl("jdbc:TAOS-WS://root:taosdata@td.example.com:6041/power?useSSL=true&timezone=UTC");

  assert.equal(parsed.dbType, "tdengine");
  assert.equal(parsed.host, "td.example.com");
  assert.equal(parsed.port, 6041);
  assert.equal(parsed.database, "power");
  assert.equal(parsed.ssl, true);
});

test("parses TDengine native WebSocket URLs with taosws and taoswss schemes", () => {
  const ws = parseConnectionUrl("taosws://root:taosdata@td.example.com:6041/power");
  assert.equal(ws.dbType, "tdengine");
  assert.equal(ws.ssl, false);

  const wss = parseConnectionUrl("taoswss://root:taosdata@td.example.com:6041/power");
  assert.equal(wss.dbType, "tdengine");
  assert.equal(wss.ssl, true);
});

test("parses XuguDB JDBC URLs", () => {
  const parsed = parseConnectionUrl("jdbc:xugu://alice:secret@xugu.example.com:5138/demo?charset=utf8");

  assert.equal(parsed.dbType, "xugu");
  assert.equal(parsed.driverProfile, "xugu");
  assert.equal(parsed.driverLabel, "XuguDB");
  assert.equal(parsed.host, "xugu.example.com");
  assert.equal(parsed.port, 5138);
  assert.equal(parsed.username, "alice");
  assert.equal(parsed.password, "secret");
  assert.equal(parsed.database, "demo");
  assert.equal(parsed.urlParams, "charset=utf8");
});

test("parses Apache IoTDB JDBC URLs", () => {
  const parsed = parseConnectionUrl("jdbc:iotdb://root:secret@iotdb.example.com:6667?sql_dialect=table");

  assert.equal(parsed.dbType, "iotdb");
  assert.equal(parsed.driverProfile, "iotdb");
  assert.equal(parsed.driverLabel, "Apache IoTDB");
  assert.equal(parsed.host, "iotdb.example.com");
  assert.equal(parsed.port, 6667);
  assert.equal(parsed.username, "root");
  assert.equal(parsed.password, "secret");
  assert.equal(parsed.database, undefined);
  assert.equal(parsed.urlParams, "sql_dialect=table");
});

test("parses GBase 8s JDBC URLs", () => {
  const parsed = parseConnectionUrl("jdbc:gbasedbt-sqli://gbasedbt:secret@gbase.example.com:20013/testdb:GBASEDBTSERVER=gbase01;CLIENT_LOCALE=zh_cn.utf8");

  assert.equal(parsed.dbType, "gbase8s");
  assert.equal(parsed.driverProfile, "gbase8s");
  assert.equal(parsed.driverLabel, "南大通用 GBase 8s");
  assert.equal(parsed.host, "gbase.example.com");
  assert.equal(parsed.port, 20013);
  assert.equal(parsed.username, "gbasedbt");
  assert.equal(parsed.password, "secret");
  assert.equal(parsed.database, "testdb");
  assert.equal(parsed.urlParams, "GBASEDBTSERVER=gbase01;CLIENT_LOCALE=zh_cn.utf8");
});

test("parses Informix JDBC URLs with INFORMIXSERVER", () => {
  const parsed = parseConnectionUrl("jdbc:informix-sqli://192.168.1.1:9088/mydb:INFORMIXSERVER=ol_informix");

  assert.equal(parsed.dbType, "informix");
  assert.equal(parsed.driverProfile, "informix");
  assert.equal(parsed.driverLabel, "Informix");
  assert.equal(parsed.host, "192.168.1.1");
  assert.equal(parsed.port, 9088);
  assert.equal(parsed.database, "mydb");
  assert.equal(parsed.urlParams, "INFORMIXSERVER=ol_informix");
});

test("parses Informix JDBC URLs with multiple parameters", () => {
  const parsed = parseConnectionUrl("jdbc:informix-sqli://192.168.1.1:9088/mydb:INFORMIXSERVER=ol_informix;DB_LOCALE=en_US.UTF8");

  assert.equal(parsed.dbType, "informix");
  assert.equal(parsed.host, "192.168.1.1");
  assert.equal(parsed.port, 9088);
  assert.equal(parsed.database, "mydb");
  assert.equal(parsed.urlParams, "INFORMIXSERVER=ol_informix;DB_LOCALE=en_US.UTF8");
});

test("parses Informix JDBC URLs with credentials", () => {
  const parsed = parseConnectionUrl("jdbc:informix-sqli://user:p%40ss@db.example.com:1533/testdb:INFORMIXSERVER=myserver");

  assert.equal(parsed.dbType, "informix");
  assert.equal(parsed.host, "db.example.com");
  assert.equal(parsed.port, 1533);
  assert.equal(parsed.username, "user");
  assert.equal(parsed.password, "p@ss");
  assert.equal(parsed.database, "testdb");
  assert.equal(parsed.urlParams, "INFORMIXSERVER=myserver");
});

test("parses Informix JDBC URLs without extra parameters", () => {
  const parsed = parseConnectionUrl("jdbc:informix-sqli://192.168.1.1:9088/mydb");

  assert.equal(parsed.dbType, "informix");
  assert.equal(parsed.host, "192.168.1.1");
  assert.equal(parsed.port, 9088);
  assert.equal(parsed.database, "mydb");
  assert.equal(parsed.urlParams, "");
});

test("parses UCanAccess JDBC URLs as Access database files", () => {
  const parsed = parseConnectionUrl("jdbc:ucanaccess:///Users/me/data/Northwind.accdb;memory=false");

  assert.equal(parsed.dbType, "access");
  assert.equal(parsed.driverProfile, "access");
  assert.equal(parsed.driverLabel, "Microsoft Access");
  assert.equal(parsed.host, "/Users/me/data/Northwind.accdb");
  assert.equal(parsed.port, 0);
  assert.equal(parsed.database, "Northwind.accdb");
  assert.equal(parsed.connectionString, "jdbc:ucanaccess:///Users/me/data/Northwind.accdb;memory=false");
});

test("parses SQL Server JDBC URLs with semicolon properties", () => {
  const parsed = parseConnectionUrl("jdbc:sqlserver://sql.example.com:1434;databaseName=erp;user=sa;password=s%40cret;encrypt=true");

  assert.equal(parsed.dbType, "sqlserver");
  assert.equal(parsed.driverProfile, "sqlserver");
  assert.equal(parsed.host, "sql.example.com");
  assert.equal(parsed.port, 1434);
  assert.equal(parsed.username, "sa");
  assert.equal(parsed.password, "s@cret");
  assert.equal(parsed.database, "erp");
  assert.equal(parsed.urlParams, "encrypt=true");
  assert.equal(parsed.portExplicit, true);
});

test("marks explicit SQL Server default port when applying connection URLs", () => {
  const parsed = parseConnectionUrl("jdbc:sqlserver://sql.example.com\\SQLEXPRESS:1433;databaseName=erp;user=sa;password=secret");
  const applied = applyParsedConnectionUrl({ name: "", db_type: "sqlserver", username: "", password: "" } as any, parsed);

  assert.equal(parsed.port, 1433);
  assert.equal(parsed.portExplicit, true);
  assert.deepEqual(applied.external_config, { portExplicit: true });
});

test("does not mark SQL Server default port explicit when connection URL omits it", () => {
  const parsed = parseConnectionUrl("jdbc:sqlserver://sql.example.com\\SQLEXPRESS;databaseName=erp;user=sa;password=secret");
  const applied = applyParsedConnectionUrl({ name: "", db_type: "sqlserver", username: "", password: "" } as any, parsed);

  assert.equal(parsed.port, 1433);
  assert.equal(parsed.portExplicit, undefined);
  assert.equal(applied.external_config, undefined);
});

test("parses H2 split JDBC URLs as file connections", () => {
  const source = "jdbc:h2:split:28:C:/dbx-test/h2/sample-db;AUTO_SERVER=TRUE";
  const parsed = parseConnectionUrl(source);

  assert.equal(parsed.dbType, "h2");
  assert.equal(parsed.driverProfile, "h2");
  assert.equal(parsed.driverLabel, "H2");
  assert.equal(parsed.host, "C:/dbx-test/h2/sample-db");
  assert.equal(parsed.port, 0);
  assert.equal(parsed.username, "sa");
  assert.equal(parsed.password, "");
  assert.equal(parsed.database, "sample-db");
  assert.equal(parsed.urlParams, "AUTO_SERVER=TRUE");
  assert.equal(parsed.connectionString, source);
});

test("parses H2 TCP JDBC URLs as server connections", () => {
  const source = "jdbc:h2:tcp://localhost:9123/~/sample-db;USER=sa;PASSWORD=s%40cret;MODE=MySQL";
  const parsed = parseConnectionUrl(source);

  assert.equal(parsed.dbType, "h2");
  assert.equal(parsed.driverProfile, "h2");
  assert.equal(parsed.driverLabel, "H2");
  assert.equal(parsed.host, "localhost");
  assert.equal(parsed.port, 9123);
  assert.equal(parsed.username, "sa");
  assert.equal(parsed.password, "s@cret");
  assert.equal(parsed.database, "~/sample-db");
  assert.equal(parsed.urlParams, "MODE=MySQL");
  assert.equal(parsed.ssl, false);
  assert.equal(parsed.connectionString, source);
});

test("keeps typed H2 credentials when JDBC URL does not include them", () => {
  const parsed = parseConnectionUrl("jdbc:h2:split:28:C:/dbx-test/h2/sample-db;AUTO_SERVER=TRUE");
  const applied = applyParsedConnectionUrl({ name: "", db_type: "h2", username: "typed-user", password: "typed-secret" } as any, parsed);

  assert.equal(applied.username, "typed-user");
  assert.equal(applied.password, "typed-secret");
});

test("uses H2 JDBC URL credentials when they are included", () => {
  const parsed = parseConnectionUrl("jdbc:h2:split:28:C:/dbx-test/h2/sample-db;USER=url-user;PASSWORD=url-secret;AUTO_SERVER=TRUE");
  const applied = applyParsedConnectionUrl({ name: "", db_type: "h2", username: "typed-user", password: "typed-secret" } as any, parsed);

  assert.equal(applied.username, "url-user");
  assert.equal(applied.password, "url-secret");
});

test("rebuilds H2 split JDBC URLs with an edited file path", () => {
  assert.equal(h2FileJdbcUrlWithPath("jdbc:h2:split:28:C:/dbx-test/h2/sample-db;AUTO_SERVER=TRUE", "D:/dbx/new-sample.mv.db"), "jdbc:h2:split:28:D:/dbx/new-sample;AUTO_SERVER=TRUE");
});

test("parses Oracle JDBC service URLs", () => {
  const parsed = parseConnectionUrl("jdbc:oracle:thin:@//oracle.example.com:1522/ORCLPDB1");

  assert.equal(parsed.dbType, "oracle");
  assert.equal(parsed.driverProfile, "oracle");
  assert.equal(parsed.host, "oracle.example.com");
  assert.equal(parsed.port, 1522);
  assert.equal(parsed.database, "ORCLPDB1");
  assert.equal(parsed.oracleConnectionType, "service_name");
});

test("parses Oracle JDBC SID URLs", () => {
  const parsed = parseConnectionUrl("jdbc:oracle:thin:@oracle.example.com:1521:ORCL");

  assert.equal(parsed.dbType, "oracle");
  assert.equal(parsed.driverProfile, "oracle");
  assert.equal(parsed.host, "oracle.example.com");
  assert.equal(parsed.port, 1521);
  assert.equal(parsed.database, "ORCL");
  assert.equal(parsed.oracleConnectionType, "sid");
});

test("parses Oracle JDBC descriptors and keeps the original connection string", () => {
  const source = "jdbc:oracle:thin:@(DESCRIPTION=(ADDRESS=(PROTOCOL=TCP)(HOST=oracle.example.com)(PORT=1521))(CONNECT_DATA=(SERVICE_NAME=orcl)))";
  const parsed = parseConnectionUrl(source);

  assert.equal(parsed.dbType, "oracle");
  assert.equal(parsed.driverProfile, "oracle");
  assert.equal(parsed.host, "oracle.example.com");
  assert.equal(parsed.port, 1521);
  assert.equal(parsed.database, "orcl");
  assert.equal(parsed.oracleConnectionType, "service_name");
  assert.equal(parsed.connectionString, source);
});

test("keeps MongoDB URLs as connection strings", () => {
  const source = "mongodb+srv://reader:secret@cluster.example.com/app?retryWrites=true";
  const parsed = parseConnectionUrl(source);

  assert.equal(parsed.dbType, "mongodb");
  assert.equal(parsed.driverProfile, "mongodb");
  assert.equal(parsed.host, "cluster.example.com");
  assert.equal(parsed.port, 27017);
  assert.equal(parsed.database, "app");
  assert.equal(parsed.connectionString, source);
  assert.equal(parsed.useMongoUrl, true);
  assert.equal(parsed.ssl, true);
});

test("normalizes MongoDB URL credentials when reserved characters can be parsed safely", () => {
  const parsed = parseConnectionUrl("mongodb://reader:pa@ss:word@mongo.example.com/admin?authSource=admin");

  assert.equal(parsed.username, "reader");
  assert.equal(parsed.password, "pa@ss:word");
  assert.equal(parsed.connectionString, "mongodb://reader:pa%40ss%3Aword@mongo.example.com/admin?authSource=admin");
});

test("normalizes invalid percent escapes in MongoDB URL credentials", () => {
  assert.equal(normalizeMongoConnectionString("mongodb://reader:pa%ss@mongo.example.com/admin"), "mongodb://reader:pa%25ss@mongo.example.com/admin");
});

test("uses selected HTTP-compatible profile for HTTP URLs", () => {
  const parsed = parseConnectionUrl("https://search.example.com:9243", "elasticsearch");

  assert.equal(parsed.dbType, "elasticsearch");
  assert.equal(parsed.driverProfile, "elasticsearch");
  assert.equal(parsed.host, "search.example.com");
  assert.equal(parsed.port, 9243);
  assert.equal(parsed.ssl, true);
});

test("parses Easysearch URLs and keeps the selected HTTPS profile", () => {
  const dedicated = parseConnectionUrl("easysearch://dbx_test:secret@search.example.com:9200");
  const https = parseConnectionUrl("https://search.example.com:9243", "easysearch");

  assert.equal(dedicated.dbType, "easysearch");
  assert.equal(dedicated.driverProfile, "easysearch");
  assert.equal(dedicated.username, "dbx_test");
  assert.equal(https.dbType, "easysearch");
  assert.equal(https.port, 9243);
  assert.equal(https.ssl, true);
});

test("parses HTTPS ClickHouse URLs with selected profile", () => {
  const parsed = parseConnectionUrl("https://default:secret@clickhouse.example.com:8443/default?secure=true", "clickhouse");

  assert.equal(parsed.dbType, "clickhouse");
  assert.equal(parsed.driverProfile, "clickhouse");
  assert.equal(parsed.host, "clickhouse.example.com");
  assert.equal(parsed.port, 8443);
  assert.equal(parsed.username, "default");
  assert.equal(parsed.password, "secret");
  assert.equal(parsed.database, "default");
  assert.equal(parsed.urlParams, "secure=true");
  assert.equal(parsed.ssl, true);
});

test("uses the selected Rqlite profile for HTTP and HTTPS URLs", () => {
  const https = parseConnectionUrl("https://rqlite.example.com:4001", "rqlite");
  assert.equal(https.dbType, "rqlite");
  assert.equal(https.driverProfile, "rqlite");
  assert.equal(https.driverLabel, "RQLite");
  assert.equal(https.host, "rqlite.example.com");
  assert.equal(https.port, 4001);
  assert.equal(https.ssl, true);

  const http = parseConnectionUrl("http://rqlite.example.com:4001", "rqlite");
  assert.equal(http.dbType, "rqlite");
  assert.equal(http.ssl, false);

  const scheme = parseConnectionUrl("rqlite://rqlite.example.com:4001");
  assert.equal(scheme.dbType, "rqlite");
  assert.equal(scheme.ssl, false);
});

test("Milvus URLs use the HTTP protocol port unless the endpoint specifies another port", () => {
  for (const endpoint of ["https://demo.serverless.region.cloud.zilliz.com", "https://demo.serverless.region.cloud.zilliz.com:443/"]) {
    const parsed = parseConnectionUrl(endpoint, "milvus");
    assert.equal(parsed.port, 443);
    assert.equal(parsed.ssl, true);
    assert.deepEqual(resolveMilvusEndpoint(endpoint, 19530, false), { host: parsed.host, port: 443, ssl: true });
  }
  assert.equal(parseConnectionUrl("http://milvus.example.com", "milvus").port, 80);
  assert.equal(parseConnectionUrl("milvus://localhost").port, 19530);
  assert.deepEqual(resolveMilvusEndpoint("https://cluster.region.vectordb.zillizcloud.com:19530", "", false), { host: "cluster.region.vectordb.zillizcloud.com", port: 19530, ssl: true });
});

test("Milvus submits a numeric port when clearing the field and preserves explicit ports on reconnect", () => {
  const host = "demo.serverless.region.cloud.zilliz.com";
  assert.deepEqual(resolveMilvusEndpoint(host, "", false), { host, port: 443, ssl: true });
  assert.deepEqual(resolveMilvusEndpoint(host, 19530, false), { host, port: 443, ssl: true });
  assert.deepEqual(resolveMilvusEndpoint(host, 8443, true), { host, port: 8443, ssl: true });
  assert.deepEqual(resolveMilvusEndpoint("localhost", "", false), { host: "localhost", port: 19530, ssl: false });
  assert.deepEqual(resolveMilvusEndpoint("secure.example.com", "", true), { host: "secure.example.com", port: 443, ssl: true });
  assert.deepEqual(resolveMilvusEndpoint("localhost", 19530, true), { host: "localhost", port: 19530, ssl: true });
  assert.throws(() => resolveMilvusEndpoint("https://localhost:0", "", false), /Invalid Milvus port/);
  assert.throws(() => resolveMilvusEndpoint("localhost", 65536, false), /Invalid Milvus port/);
});

test("uses the URL protocol default port for public Rqlite endpoints", () => {
  assert.equal(parseConnectionUrl("https://rqlite.example.com", "rqlite").port, 443);
  assert.equal(parseConnectionUrl("https://rqlite.example.com:443", "rqlite").port, 443);
  assert.equal(parseConnectionUrl("http://rqlite.example.com", "rqlite").port, 80);
  assert.equal(parseConnectionUrl("rqlite://rqlite.example.com").port, 4001);
  assert.equal(parseConnectionUrl("https://rqlite.example.com?insecure=true", "rqlite").urlParams, "insecure=true");
});

test("parses MongoDB multi-host replica set URL", () => {
  const source = "mongodb://test:test@1.1.1.1:27017,1.1.1.2:27017,1.1.1.3:27017/admin?authMechanism=SCRAM-SHA-256&authSource=admin&replicaSet=testRS0";
  const parsed = parseConnectionUrl(source);

  assert.equal(parsed.dbType, "mongodb");
  assert.equal(parsed.driverProfile, "mongodb");
  assert.equal(parsed.host, "1.1.1.1");
  assert.equal(parsed.port, 27017);
  assert.equal(parsed.username, "test");
  assert.equal(parsed.password, "test");
  assert.equal(parsed.database, "admin");
  assert.equal(parsed.urlParams, "authMechanism=SCRAM-SHA-256&authSource=admin&replicaSet=testRS0");
  assert.equal(parsed.connectionString, source);
  assert.equal(parsed.useMongoUrl, true);
  assert.equal(parsed.ssl, false);
});

test("parses MongoDB single-host URL with replicaSet and auth params", () => {
  const source = "mongodb://test:test@1.1.1.1:27017/?authMechanism=SCRAM-SHA-256&authSource=admin&replicaSet=testRS0";
  const parsed = parseConnectionUrl(source);

  assert.equal(parsed.dbType, "mongodb");
  assert.equal(parsed.host, "1.1.1.1");
  assert.equal(parsed.port, 27017);
  assert.equal(parsed.username, "test");
  assert.equal(parsed.password, "test");
  assert.equal(parsed.urlParams, "authMechanism=SCRAM-SHA-256&authSource=admin&replicaSet=testRS0");
  assert.equal(parsed.connectionString, source);
  assert.equal(parsed.useMongoUrl, true);
});

test("parses MongoDB multi-host URL without credentials", () => {
  const source = "mongodb://host1:27017,host2:27017/?replicaSet=rs0";
  const parsed = parseConnectionUrl(source);

  assert.equal(parsed.dbType, "mongodb");
  assert.equal(parsed.host, "host1");
  assert.equal(parsed.port, 27017);
  assert.equal(parsed.username, "");
  assert.equal(parsed.password, "");
  assert.equal(parsed.urlParams, "replicaSet=rs0");
  assert.equal(parsed.connectionString, source);
  assert.equal(parsed.useMongoUrl, true);
});

test("parses MongoDB URL with simple authSource only", () => {
  const source = "mongodb://test:test@1.1.1.1:27017/?authSource=admin";
  const parsed = parseConnectionUrl(source);

  assert.equal(parsed.dbType, "mongodb");
  assert.equal(parsed.host, "1.1.1.1");
  assert.equal(parsed.port, 27017);
  assert.equal(parsed.username, "test");
  assert.equal(parsed.password, "test");
  assert.equal(parsed.urlParams, "authSource=admin");
  assert.equal(parsed.useMongoUrl, true);
});

test("rejects unsupported URL schemes", () => {
  assert.throws(() => parseConnectionUrl("ftp://example.com"), /Unsupported connection URL scheme/);
});

test("parses InfluxDB URLs and reads the path as the reverse proxy base path", () => {
  const parsed = parseConnectionUrl("influxdb://user:password@influx.example.com:8086/influxdb");

  assert.equal(parsed.dbType, "influxdb");
  assert.equal(parsed.driverProfile, "influxdb");
  assert.equal(parsed.host, "influx.example.com");
  assert.equal(parsed.port, 8086);
  assert.equal(parsed.username, "user");
  assert.equal(parsed.password, "password");
  assert.equal(parsed.database, undefined);
  assert.equal(parsed.basePath, "/influxdb");
});

test("defaults the InfluxDB port and keeps an empty base path at the server root", () => {
  const parsed = parseConnectionUrl("influxdb://user:password@influx.example.com");

  assert.equal(parsed.port, 8086);
  assert.equal(parsed.basePath, "");
});

test("parses InfluxDB 3 URLs with their own default port", () => {
  const parsed = parseConnectionUrl("influxdb3://token@influx.example.com:8181/influxdb");

  assert.equal(parsed.dbType, "influxdb3");
  // InfluxDB 3 is a version of the InfluxDB card, so it shares its profile.
  assert.equal(parsed.driverProfile, "influxdb");
  assert.equal(parsed.port, 8181);
  assert.equal(parsed.username, "");
  assert.equal(parsed.password, "token");
  assert.equal(parsed.basePath, "/influxdb");
});

test("parses HTTP URLs for the InfluxDB profile", () => {
  const parsed = parseConnectionUrl("http://influx.example.com:8086/influxdb", "influxdb");

  assert.equal(parsed.dbType, "influxdb");
  assert.equal(parsed.ssl, false);
  assert.equal(parsed.basePath, "/influxdb");
});

test("applies the InfluxDB base path to the external config and keeps the version", () => {
  const parsed = parseConnectionUrl("influxdb://user:password@influx.example.com:8086/influxdb");
  const applied = applyParsedConnectionUrl({ name: "influx", db_type: "influxdb", external_config: { version: "2", org: "dbx" } } as any, parsed);

  assert.deepEqual(applied.external_config, { version: "2", org: "dbx", basePath: "/influxdb" });
});

test("drops the InfluxDB base path when the pasted URL has no path", () => {
  const parsed = parseConnectionUrl("influxdb://user:password@influx.example.com:8086");
  const applied = applyParsedConnectionUrl({ name: "influx", db_type: "influxdb", external_config: { version: "1", basePath: "/stale" } } as any, parsed);

  assert.deepEqual(applied.external_config, { version: "1" });
});

test("shows InfluxDB connection URL placeholders without a database segment", () => {
  assert.equal(connectionUrlPlaceholder("influxdb"), "influxdb://user:password@host:port");
  assert.equal(connectionUrlPlaceholder("influxdb3"), "influxdb3://token@host:8181");
});

test("reads the InfluxDB base path from either external config spelling", () => {
  assert.equal(externalBasePath({ basePath: "/influxdb" }), "/influxdb");
  assert.equal(externalBasePath({ base_path: "/influxdb" }), "/influxdb");
  assert.equal(externalBasePath({ basePath: "influxdb/" }), "/influxdb");
  assert.equal(externalBasePath({ version: "2", org: "dbx" }), "");
});

test("treats a non-string InfluxDB base path as no prefix instead of throwing", () => {
  assert.equal(externalBasePath({ basePath: 123 }), "");
  assert.equal(externalBasePath({ basePath: { path: "/influxdb" } }), "");
  assert.equal(externalBasePath({ basePath: null }), "");
  assert.equal(externalBasePath(undefined), "");
  assert.equal(externalBasePath("not a config"), "");
});

test("does not fall back to the base path alias when the first key is empty", () => {
  // The Rust side reads the first present key and stops there, so the form
  // must not show a prefix the driver would ignore.
  assert.equal(externalBasePath({ basePath: "", base_path: "/influxdb" }), "");
  assert.equal(externalBasePath({ basePath: 123, base_path: "/influxdb" }), "");
});
