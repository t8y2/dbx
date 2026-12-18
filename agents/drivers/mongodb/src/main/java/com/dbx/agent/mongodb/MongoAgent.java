package com.dbx.agent.mongodb;

import com.dbx.agent.AgentProtocol;
import com.dbx.agent.IndexInfo;
import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonNull;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.mongodb.ConnectionString;
import com.mongodb.MongoBulkWriteException;
import com.mongodb.MongoCommandException;
import com.mongodb.MongoNamespace;
import com.mongodb.MongoCredential;
import com.mongodb.MongoClientSettings;
import com.mongodb.ServerAddress;
import com.mongodb.connection.ClusterConnectionMode;
import com.mongodb.bulk.BulkWriteError;
import com.mongodb.bulk.WriteConcernError;
import com.mongodb.client.AggregateIterable;
import com.mongodb.client.FindIterable;
import com.mongodb.client.MongoClient;
import com.mongodb.client.MongoClients;
import com.mongodb.client.MongoCollection;
import com.mongodb.client.MongoCursor;
import com.mongodb.client.MongoDatabase;
import com.mongodb.client.model.Collation;
import com.mongodb.client.model.CollationAlternate;
import com.mongodb.client.model.CollationCaseFirst;
import com.mongodb.client.model.CollationMaxVariable;
import com.mongodb.client.model.CollationStrength;
import com.mongodb.MongoBulkWriteException;
import com.mongodb.bulk.BulkWriteError;
import com.mongodb.bulk.BulkWriteResult;
import com.mongodb.client.model.BulkWriteOptions;
import com.mongodb.client.model.CountOptions;
import com.mongodb.client.model.DeleteManyModel;
import com.mongodb.client.model.DeleteOneModel;
import com.mongodb.client.model.InsertOneModel;
import com.mongodb.client.model.InsertManyOptions;
import com.mongodb.client.model.ReplaceOneModel;
import com.mongodb.client.model.ReplaceOptions;
import com.mongodb.client.model.UpdateManyModel;
import com.mongodb.client.model.UpdateOneModel;
import com.mongodb.client.model.UpdateOptions;
import com.mongodb.client.model.WriteModel;
import com.mongodb.client.result.UpdateResult;
import java.io.BufferedReader;
import java.io.FileInputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.math.BigDecimal;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Paths;
import java.security.KeyFactory;
import java.security.KeyStore;
import java.security.PrivateKey;
import java.security.SecureRandom;
import java.security.Security;
import java.security.cert.Certificate;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.security.spec.PKCS8EncodedKeySpec;
import java.time.Instant;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Collection;
import java.util.Collections;
import java.util.Date;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.TreeSet;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.function.Consumer;
import javax.net.ssl.KeyManager;
import javax.net.ssl.KeyManagerFactory;
import javax.net.ssl.SSLContext;
import javax.net.ssl.TrustManager;
import javax.net.ssl.TrustManagerFactory;
import javax.net.ssl.X509TrustManager;
import org.bson.Document;
import org.bson.json.JsonMode;
import org.bson.json.JsonWriterSettings;
import org.bson.types.Decimal128;
import org.bson.types.ObjectId;

public final class MongoAgent {
    private static final Gson GSON = new GsonBuilder().serializeNulls().create();
    private static final DateTimeFormatter DATE_FORMAT = DateTimeFormatter.ISO_INSTANT.withZone(ZoneOffset.UTC);
    private static final long JS_MAX_SAFE_INTEGER = 9_007_199_254_740_991L;
    private static final JsonWriterSettings EXTENDED_JSON_SETTINGS = JsonWriterSettings.builder()
        .outputMode(JsonMode.RELAXED)
        .build();
    // Driver 3.x names the canonical Extended JSON v2 output "EXTENDED"; RELAXED is its lossy
    // sibling (plain numbers, ISO dates), so exports must use this one to keep BSON types.
    private static final JsonWriterSettings CANONICAL_JSON_SETTINGS = JsonWriterSettings.builder()
        .outputMode(JsonMode.EXTENDED)
        .build();
    private static final String LEGACY_SESSION_ID = "__legacy__";
    private static final String DEFAULT_ID_INDEX_NAME = "_id_";
    private static final int CLONE_INSERT_BATCH_SIZE = 1_000;
    private static final int DEFAULT_FIND_CURSOR_BATCH_SIZE = 1_000;
    private static final int MAX_FIND_CURSORS_PER_OWNER = 16;
    private static final int MAX_FIND_CURSORS_TOTAL = 64;
    private static final int MAX_SESSIONS = 256;
    /** MongoDB error code 13 (Unauthorized), returned when the account may not run listDatabases. */
    private static final int LIST_DATABASES_UNAUTHORIZED_CODE = 13;
    private static final int NAMESPACE_NOT_FOUND_CODE = 26;
    private static final int MAX_SERVER_SELECTION_TIMEOUT_SECS = 20;
    private static final String TLS_DISABLED_ALGORITHMS_KEY = "jdk.tls.disabledAlgorithms";
    private static final String TLS_LEGACY_ALGORITHMS_KEY = "jdk.tls.legacyAlgorithms";
    // MongoDB 3.x servers built against older OpenSSL only offer static RSA key exchange
    // (and the oldest only TLS 1.0), which current JREs disable by default.
    private static final Set<String> LEGACY_TLS_ALGORITHMS_TO_ALLOW = Set.of(
        "TLSV1",
        "TLSV1.1",
        "TLS_RSA_*",
        "RSA_PKCS1_SHA1 USAGE HANDSHAKESIGNATURE");
    // The static-RSA entries are demoted into jdk.tls.legacyAlgorithms instead of silently
    // vanishing. JSSE consults that property only when it picks cipher suites as a TLS
    // server (sun.security.ssl.ServerHello), never on the client side and never for
    // protocol versions, so TLSv1/TLSv1.1 can only leave the disabled list outright.
    private static final Set<String> LEGACY_TLS_ALGORITHMS_TO_DEMOTE = Set.of(
        "TLS_RSA_*",
        "RSA_PKCS1_SHA1 USAGE HANDSHAKESIGNATURE");
    private static final ThreadLocal<MongoClient> CURRENT_CLIENT = new ThreadLocal<>();
    private static final ThreadLocal<Set<String>> CURRENT_FIND_CURSOR_OWNER = new ThreadLocal<>();
    private static final ConcurrentHashMap<String, MongoCursor<Document>> FIND_CURSORS = new ConcurrentHashMap<>();
    private static final Set<String> LEGACY_FIND_CURSOR_IDS = ConcurrentHashMap.newKeySet();
    private static MongoClient legacyClient;

    private MongoAgent() {
    }

    private static String stringOrNull(JsonObject object, String key) {
        JsonElement element = object.get(key);
        return element == null || element instanceof JsonNull ? null : element.getAsString();
    }

    static Document documentOrNull(JsonObject object, String key) {
        String json = stringOrNull(object, key);
        return json == null || json.isBlank() ? null : Document.parse(json);
    }

    static MongoClientSettings.Builder configureBuilder(JsonObject connObj) {
        String host = connObj.has("host") ? connObj.get("host").getAsString() : "127.0.0.1";
        int port = connObj.has("port") ? connObj.get("port").getAsInt() : 27017;
        String username = coalesce(stringOrNull(connObj, "username"));
        String password = coalesce(stringOrNull(connObj, "password"));
        String authDatabase = authenticationDatabase(connObj);
        String connectionString = stringOrNull(connObj, "connection_string");
        boolean ssl = connObj.has("ssl") && !connObj.get("ssl").isJsonNull() && connObj.get("ssl").getAsBoolean();
        String caCertPath = stringOrNull(connObj, "ca_cert_path");
        String clientCertPath = firstNonBlank(
            stringOrNull(connObj, "client_cert_path"), stringOrNull(connObj, "cert_path"));
        String clientKeyPath = firstNonBlank(
            stringOrNull(connObj, "client_key_path"), stringOrNull(connObj, "key_path"));

        if ((clientCertPath == null) != (clientKeyPath == null)) {
            throw new IllegalArgumentException("Client certificate and key must be provided together");
        }

        Map<String, String> params = new LinkedHashMap<>();
        if (connectionString != null && !connectionString.isBlank()) {
            params.putAll(parseQueryParams(connectionString));
        }
        String urlParams = stringOrNull(connObj, "url_params");
        if (urlParams != null && !urlParams.isBlank()) {
            params.putAll(parseQueryParams(urlParams));
        }

        boolean allowInvalidCertificates = hasAllowInvalidCertificates(params);
        // Per the connection-string spec only tlsInsecure relaxes both checks;
        // tlsAllowInvalidCertificates on its own must keep hostname verification.
        boolean allowInvalidHostnames = isTruthy(params.get("tlsinsecure")) || hasAllowInvalidHostnames(params);

        MongoClientSettings.Builder builder = MongoClientSettings.builder();
        ConnectionString cs = null;
        if (connectionString != null && !connectionString.isBlank()) {
            cs = new ConnectionString(connectionString);
            builder.applyConnectionString(cs);
            // Driver 3.12 predates the directConnection URI option (introduced in driver 4.x)
            // and silently ignores it. When directConnection=true is present in the query of a
            // single-host URI, force ClusterConnectionMode.SINGLE so the driver connects directly
            // to that host instead of discovering replica-set members that may be unreachable
            // (e.g. through an SSH tunnel). We preserve requiredReplicaSetName as parsed because
            // ClusterSettings in 3.12 accepts it in SINGLE mode to validate the replica set name.
            if (!cs.isSrvProtocol() && cs.getHosts().size() == 1 && hasDirectConnectionTrue(connectionString)) {
                builder.applyToClusterSettings(settings -> settings.mode(ClusterConnectionMode.SINGLE));
            }
        } else {
            builder.applyToClusterSettings(
                settings -> settings.hosts(Collections.singletonList(new ServerAddress(host, port))));
            if (!username.isBlank()) {
                builder.credential(MongoCredential.createCredential(username, authDatabase, password.toCharArray()));
            }
        }

        // Driver 3.12 has no tlsAllowInvalidCertificates option and form mode never parsed the URL
        // params, so the "skip certificate verification" setting has to be applied here.
        boolean enableTls = ssl
            || (cs != null && Boolean.TRUE.equals(cs.getSslEnabled()))
            || isTruthy(params.get("ssl"))
            || isTruthy(params.get("tls"));
        if (enableTls) {
            // Old MongoDB TLS servers need policy entries that current JREs disable. The
            // relaxation cannot be scoped per connection (JSSE caches the policy once
            // initialized), so modern peers keep modern TLS unless this connection
            // explicitly opts in with tlsAllowLegacyProtocols=true.
            if (hasAllowLegacyProtocols(params)) {
                relaxLegacyTlsPolicy();
            }
            applyTlsSettings(builder, caCertPath, clientCertPath, clientKeyPath,
                allowInvalidCertificates, allowInvalidHostnames);
        }

        // The driver's default 30s server selection matches the agent's connect RPC timeout, which
        // replaced the real failure (e.g. a TLS handshake error) with "Agent RPC call timed out".
        int connectTimeoutSecs = connObj.has("connect_timeout_secs") && !connObj.get("connect_timeout_secs").isJsonNull()
            ? connObj.get("connect_timeout_secs").getAsInt()
            : 0;
        if (connectTimeoutSecs > 0) {
            if (cs == null || cs.getServerSelectionTimeout() == null) {
                long serverSelectionMs = Math.min(connectTimeoutSecs, MAX_SERVER_SELECTION_TIMEOUT_SECS) * 1000L;
                builder.applyToClusterSettings(
                    s -> s.serverSelectionTimeout(serverSelectionMs, TimeUnit.MILLISECONDS));
            }
            if (cs == null || cs.getConnectTimeout() == null) {
                int connectTimeoutMs = (int) Math.min(connectTimeoutSecs * 1000L, Integer.MAX_VALUE);
                builder.applyToSocketSettings(s -> s.connectTimeout(connectTimeoutMs, TimeUnit.MILLISECONDS));
            }
        }

        return builder;
    }

    static boolean hasDirectConnectionTrue(String connectionString) {
        if (connectionString == null) {
            return false;
        }
        int hashStart = connectionString.indexOf('#');
        int queryStart = connectionString.indexOf('?');
        if (queryStart < 0 || (hashStart >= 0 && queryStart > hashStart)) {
            return false;
        }
        int queryEnd = hashStart >= 0 ? hashStart : connectionString.length();
        String query = connectionString.substring(queryStart + 1, queryEnd);
        if (query.isEmpty()) {
            return false;
        }

        Boolean directConnection = null;
        for (String param : query.split("[&;]")) {
            if (param.isEmpty()) {
                continue;
            }
            int eq = param.indexOf('=');
            String key = eq >= 0 ? param.substring(0, eq) : param;
            String val = eq >= 0 ? param.substring(eq + 1) : "";
            String decodedKey = decodeUriComponent(key);
            String decodedVal = decodeUriComponent(val);
            if ("directConnection".equalsIgnoreCase(decodedKey)) {
                directConnection = "true".equalsIgnoreCase(decodedVal);
            }
        }
        return Boolean.TRUE.equals(directConnection);
    }

    private static String decodeUriComponent(String s) {
        try {
            return URLDecoder.decode(s, StandardCharsets.UTF_8);
        } catch (IllegalArgumentException e) {
            return s;
        }
    }

    static Map<String, String> parseQueryParams(String query) {
        Map<String, String> result = new LinkedHashMap<>();
        if (query == null || query.isBlank()) {
            return result;
        }
        int queryStart = query.indexOf('?');
        int hashStart = query.indexOf('#');
        int start = queryStart >= 0 ? queryStart + 1 : 0;
        int end = hashStart >= 0 && hashStart >= start ? hashStart : query.length();
        String cleanQuery = query.substring(start, end);
        if (cleanQuery.isEmpty()) {
            return result;
        }
        for (String param : cleanQuery.split("[&;]")) {
            if (param.isEmpty()) {
                continue;
            }
            int eq = param.indexOf('=');
            String key = eq >= 0 ? param.substring(0, eq) : param;
            String val = eq >= 0 ? param.substring(eq + 1) : "";
            result.put(decodeUriComponent(key).trim().toLowerCase(Locale.ROOT), decodeUriComponent(val));
        }
        return result;
    }

    static boolean isTruthy(String value) {
        if (value == null) {
            return false;
        }
        String trimmed = value.trim();
        return "true".equalsIgnoreCase(trimmed) || "1".equals(trimmed) || "yes".equalsIgnoreCase(trimmed);
    }

    static boolean hasAllowInvalidCertificates(Map<String, String> params) {
        return isTruthy(params.get("tlsallowinvalidcertificates"))
            || isTruthy(params.get("sslallowinvalidcertificates"))
            || isTruthy(params.get("tlsinsecure"));
    }

    static boolean hasAllowInvalidHostnames(Map<String, String> params) {
        return isTruthy(params.get("tlsallowinvalidhostnames"))
            || isTruthy(params.get("sslallowinvalidhostnames"));
    }

    static boolean hasAllowLegacyProtocols(Map<String, String> params) {
        return isTruthy(params.get("tlsallowlegacyprotocols"))
            || isTruthy(params.get("sslallowlegacyprotocols"));
    }

    static TrustManager[] createTrustAllTrustManagers() {
        return new TrustManager[] {
            new X509TrustManager() {
                @Override
                public void checkClientTrusted(X509Certificate[] chain, String authType) {
                }

                @Override
                public void checkServerTrusted(X509Certificate[] chain, String authType) {
                }

                @Override
                public X509Certificate[] getAcceptedIssuers() {
                    return new X509Certificate[0];
                }
            }
        };
    }

    private static MongoClient openClient(JsonObject params) {
        JsonObject connObj = params.has("connection") && params.get("connection").isJsonObject()
            ? params.getAsJsonObject("connection")
            : params;
        String database = defaultString(stringOrNull(connObj, "database"), "admin");

        MongoClientSettings.Builder builder = configureBuilder(connObj);

        MongoClient client = MongoClients.create(builder.build());
        try {
            client.getDatabase(database).runCommand(new Document("ping", 1));
        } catch (RuntimeException error) {
            client.close();
            throw error;
        }
        return client;
    }

    private static Object connect(JsonObject params) {
        closeLegacyClient();
        legacyClient = openClient(params);
        return Collections.singletonMap("ok", true);
    }

    private static void applyTlsSettings(MongoClientSettings.Builder builder,
        String caCertPath, String clientCertPath, String clientKeyPath,
        boolean allowInvalidCertificates, boolean allowInvalidHostnames) {
        builder.applyToSslSettings(sslBuilder -> {
            sslBuilder.enabled(true);
            if (allowInvalidHostnames) {
                sslBuilder.invalidHostNameAllowed(true);
            }
            if (allowInvalidCertificates
                || (caCertPath != null && !caCertPath.isBlank())
                || (clientCertPath != null && !clientCertPath.isBlank())) {
                try {
                    sslBuilder.context(createTlsSslContext(
                        caCertPath, clientCertPath, clientKeyPath, allowInvalidCertificates));
                } catch (Exception e) {
                    throw new RuntimeException("Failed to configure TLS: " + e.getMessage(), e);
                }
            }
        });
    }

    static SSLContext createTlsSslContext(String caCertPath, String clientCertPath, String clientKeyPath)
        throws Exception {
        return createTlsSslContext(caCertPath, clientCertPath, clientKeyPath, false);
    }

    static SSLContext createTlsSslContext(String caCertPath, String clientCertPath, String clientKeyPath,
        boolean allowInvalidCertificates) throws Exception {
        TrustManager[] trustManagers;
        if (allowInvalidCertificates) {
            trustManagers = createTrustAllTrustManagers();
        } else if (caCertPath != null && !caCertPath.isBlank()) {
            trustManagers = loadTrustManagersFromPem(caCertPath);
        } else {
            trustManagers = null;
        }

        KeyManager[] keyManagers = null;
        if (clientCertPath != null && !clientCertPath.isBlank()
            && clientKeyPath != null && !clientKeyPath.isBlank()) {
            keyManagers = loadKeyManagersFromPem(clientCertPath, clientKeyPath);
        }

        SSLContext ctx = SSLContext.getInstance("TLS");
        ctx.init(keyManagers, trustManagers, new SecureRandom());
        return ctx;
    }

    static TrustManager[] loadTrustManagersFromPem(String caCertPath) throws Exception {
        CertificateFactory cf = CertificateFactory.getInstance("X.509");
        KeyStore trustStore = KeyStore.getInstance(KeyStore.getDefaultType());
        trustStore.load(null, null);
        int i = 0;
        try (InputStream is = new FileInputStream(caCertPath)) {
            for (Certificate cert : (Collection<? extends Certificate>) cf.generateCertificates(is)) {
                trustStore.setCertificateEntry("ca-" + i, cert);
                i++;
            }
        }
        TrustManagerFactory tmf = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
        tmf.init(trustStore);
        return tmf.getTrustManagers();
    }

    static KeyManager[] loadKeyManagersFromPem(String certPath, String keyPath) throws Exception {
        CertificateFactory cf = CertificateFactory.getInstance("X.509");
        Certificate cert;
        try (InputStream is = new FileInputStream(certPath)) {
            cert = cf.generateCertificate(is);
        }

        PrivateKey key = loadPrivateKeyFromPem(keyPath);

        KeyStore keyStore = KeyStore.getInstance(KeyStore.getDefaultType());
        keyStore.load(null, null);
        keyStore.setCertificateEntry("client", cert);
        keyStore.setKeyEntry("client", key, new char[0], new Certificate[] {cert});

        KeyManagerFactory kmf = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm());
        kmf.init(keyStore, new char[0]);
        return kmf.getKeyManagers();
    }

    static PrivateKey loadPrivateKeyFromPem(String keyPath) throws Exception {
        String content = new String(Files.readAllBytes(Paths.get(keyPath)), StandardCharsets.UTF_8);
        content = content.replace("-----BEGIN PRIVATE KEY-----", "")
            .replace("-----END PRIVATE KEY-----", "")
            .replace("-----BEGIN RSA PRIVATE KEY-----", "")
            .replace("-----END RSA PRIVATE KEY-----", "")
            .replace("-----BEGIN EC PRIVATE KEY-----", "")
            .replace("-----END EC PRIVATE KEY-----", "");
        byte[] keyBytes = Base64.getDecoder().decode(content.replaceAll("\\s", ""));

        // PKCS#8 (standard format, "-----BEGIN PRIVATE KEY-----")
        try {
            return KeyFactory.getInstance("RSA").generatePrivate(new PKCS8EncodedKeySpec(keyBytes));
        } catch (Exception e) {
            // ignore — try next format
        }
        try {
            return KeyFactory.getInstance("EC").generatePrivate(new PKCS8EncodedKeySpec(keyBytes));
        } catch (Exception e) {
            // ignore — try next format
        }

        // PKCS#1 RSA — add PKCS#8 AlgorithmIdentifier prefix
        // The prefix is: SEQUENCE { INTEGER 0, SEQUENCE { OID 1.2.840.113549.1.1.1, NULL }, OCTET STRING }
        try {
            byte[] pkcs8Header = {
                0x30, (byte) 0x82, 0, 0,  // SEQUENCE (length filled in below)
                0x02, 0x01, 0x00,          // INTEGER 0
                0x30, 0x0d,                // SEQUENCE (AlgorithmIdentifier)
                0x06, 0x09, 0x2a, (byte) 0x86, 0x48, (byte) 0x86, (byte) 0xf7, 0x0d, 0x01, 0x01, 0x01,  // OID 1.2.840.113549.1.1.1
                0x05, 0x00,                // NULL
                0x04                       // OCTET STRING (length filled in below)
            };
            int totalLen = pkcs8Header.length + keyBytes.length - 4;  // subtract placeholder SEQUENCE length
            pkcs8Header[2] = (byte) ((totalLen >> 8) & 0xff);
            pkcs8Header[3] = (byte) (totalLen & 0xff);
            // OCTET STRING length
            int octetLen = keyBytes.length;
            byte[] octetLenBytes;
            if (octetLen < 128) {
                octetLenBytes = new byte[] {(byte) octetLen};
            } else if (octetLen < 256) {
                octetLenBytes = new byte[] {(byte) 0x81, (byte) octetLen};
            } else {
                octetLenBytes = new byte[] {(byte) 0x82, (byte) (octetLen >> 8), (byte) (octetLen & 0xff)};
            }
            byte[] pkcs8Key = new byte[pkcs8Header.length + octetLenBytes.length - 1 + keyBytes.length];
            int pos = 0;
            System.arraycopy(pkcs8Header, 0, pkcs8Key, pos, pkcs8Header.length - 1);  // exclude placeholder OCTET STRING length
            pos += pkcs8Header.length - 1;
            System.arraycopy(octetLenBytes, 0, pkcs8Key, pos, octetLenBytes.length);
            pos += octetLenBytes.length;
            System.arraycopy(keyBytes, 0, pkcs8Key, pos, keyBytes.length);
            return KeyFactory.getInstance("RSA").generatePrivate(new PKCS8EncodedKeySpec(pkcs8Key));
        } catch (Exception e) {
            throw new IllegalArgumentException(
                "Unsupported private key format in " + keyPath
                    + ". Use PKCS#8 (-----BEGIN PRIVATE KEY-----) or PKCS#1 RSA (-----BEGIN RSA PRIVATE KEY-----).",
                e);
        }
    }

    static String firstNonBlank(String... values) {
        for (String value : values) {
            if (value != null && !value.isBlank()) {
                return value;
            }
        }
        return null;
    }

    static String authenticationDatabase(JsonObject connObj) {
        String authSource = urlParam(stringOrNull(connObj, "url_params"), "authSource");
        if (authSource != null && !authSource.isBlank()) {
            return authSource;
        }
        return "admin";
    }

    private static String urlParam(String urlParams, String key) {
        if (urlParams == null || urlParams.isBlank()) {
            return null;
        }
        String normalized = urlParams.startsWith("?") ? urlParams.substring(1) : urlParams;
        for (String pair : normalized.split("&")) {
            if (pair.isBlank()) continue;
            String[] parts = pair.split("=", 2);
            // Connection-string option keys are case-insensitive, so an
            // `authsource` written by hand must still select the auth database.
            if (decode(parts[0]).trim().equalsIgnoreCase(key)) {
                return parts.length > 1 ? decode(parts[1]) : "";
            }
        }
        return null;
    }

    private static String decode(String value) {
        return URLDecoder.decode(value, StandardCharsets.UTF_8);
    }

    private static Object listDatabases() {
        MongoClient c = requireClient();
        try {
            return databaseNameEntries(c.listDatabaseNames());
        } catch (RuntimeException error) {
            if (!isListDatabasesAuthorizationFailure(error)) {
                throw error;
            }
            // MongoDB servers older than 4.0.4 have no "authorizedDatabases" option, so
            // listDatabases always requires the cluster-wide listDatabases privilege there.
            // Accounts limited to database-scoped roles are readable but still get an
            // Unauthorized error, which used to break the whole database list. Fall back to the
            // databases those accounts are actually authorized for.
            List<Map<String, String>> authorized = authorizedDatabaseNames(c);
            if (authorized.isEmpty()) {
                throw error;
            }
            return authorized;
        }
    }

    private static List<Map<String, String>> databaseNameEntries(Iterable<String> names) {
        List<Map<String, String>> result = new ArrayList<>();
        for (String name : names) {
            result.add(Collections.singletonMap("name", name));
        }
        return result;
    }

    static boolean isListDatabasesAuthorizationFailure(Throwable error) {
        for (Throwable current = error; current != null; current = current.getCause()) {
            if (!(current instanceof MongoCommandException command)) {
                continue;
            }
            if (command.getErrorCode() == LIST_DATABASES_UNAUTHORIZED_CODE) {
                return true;
            }
            String codeName = command.getErrorCodeName();
            if (codeName != null && "unauthorized".equalsIgnoreCase(codeName)) {
                return true;
            }
        }
        return false;
    }

    private static List<Map<String, String>> authorizedDatabaseNames(MongoClient client) {
        Document status;
        try {
            status = client.getDatabase("admin")
                .runCommand(new Document("connectionStatus", 1).append("showPrivileges", true));
        } catch (RuntimeException error) {
            return Collections.emptyList();
        }
        return databaseNameEntries(databaseNamesFromConnectionStatus(status));
    }

    /**
     * Reads the databases an authenticated account is authorized for from a {@code connectionStatus}
     * response. Only the account's own resolved privileges are used, so a database is reported when
     * the account really holds an action on it, regardless of where the granting role is defined.
     */
    static List<String> databaseNamesFromConnectionStatus(Document status) {
        Object authInfo = status == null ? null : status.get("authInfo");
        if (!(authInfo instanceof Document authInfoDocument)) {
            return Collections.emptyList();
        }
        Object privileges = authInfoDocument.get("authenticatedUserPrivileges");
        if (!(privileges instanceof List<?> privilegeList)) {
            return Collections.emptyList();
        }
        Set<String> names = new TreeSet<>();
        for (Object item : privilegeList) {
            if (!(item instanceof Document privilege)) {
                continue;
            }
            Object resource = privilege.get("resource");
            if (!(resource instanceof Document resourceDocument)) {
                continue;
            }
            Object database = resourceDocument.get("db");
            if (database instanceof String name && !name.isEmpty()) {
                names.add(name);
            }
        }
        return new ArrayList<>(names);
    }

    private static Object listCollections(JsonObject params) {
        MongoClient c = requireClient();
        String database = params.get("database").getAsString();
        List<Document> specifications = collectionSpecifications(c.getDatabase(database));
        boolean includeTypes = params.has("include_types")
            && !params.get("include_types").isJsonNull()
            && params.get("include_types").getAsBoolean();
        // Older DBX clients expect a simple string array. Opt into collection
        // metadata so this RPC remains compatible with already-installed agents.
        if (includeTypes) {
            List<Map<String, String>> result = new ArrayList<>();
            for (Document spec : specifications) {
                String name = spec.getString("name");
                // Collection identifiers are passed through verbatim elsewhere;
                // only an impossible empty listCollections name is discarded.
                if (name == null || name.isEmpty()) {
                    continue;
                }
                result.add(collectionSpec(name, spec.getString("type")));
            }
            return result;
        }

        List<String> result = new ArrayList<>();
        for (Document specification : specifications) {
            String name = specification.getString("name");
            if (name != null && !name.isEmpty()) {
                result.add(name);
            }
        }
        return result;
    }

    static Map<String, String> collectionSpec(String name, String type) {
        Map<String, String> result = new LinkedHashMap<>();
        result.put("name", name);
        result.put("kind", collectionKind(type));
        return result;
    }

    static String collectionKind(String type) {
        if ("view".equalsIgnoreCase(type)) {
            return "view";
        }
        if ("timeseries".equalsIgnoreCase(type)) {
            return "timeseries";
        }
        return "collection";
    }

    private static Object listIndexes(JsonObject params) {
        MongoClient c = requireClient();
        String database = params.get("database").getAsString();
        String collection = params.get("table").getAsString();
        List<IndexInfo> result = new ArrayList<>();
        MongoDatabase mongoDatabase = c.getDatabase(database);
        for (Document index : collectionIndexDefinitions(
            mongoDatabase,
            mongoDatabase.getCollection(collection),
            collection
        )) {
            result.add(indexInfoFromDocument(index));
        }
        return result;
    }

    static IndexInfo indexInfoFromDocument(Document index) {
        Document keys = index.get("key") instanceof Document document ? document : new Document();
        String name = index.getString("name");
        if (name == null || name.isBlank()) {
            List<String> parts = new ArrayList<>();
            for (Map.Entry<String, Object> entry : keys.entrySet()) {
                parts.add(entry.getKey() + "_" + String.valueOf(entry.getValue()));
            }
            name = String.join("_", parts);
        }

        List<String> columns = new ArrayList<>(keys.keySet());
        String indexType = null;
        if (!keys.isEmpty()) {
            List<String> parts = new ArrayList<>();
            for (Map.Entry<String, Object> entry : keys.entrySet()) {
                parts.add(entry.getKey() + ": " + String.valueOf(entry.getValue()));
            }
            indexType = String.join(", ", parts);
        }

        Object unique = index.get("unique");
        Document filter = index.get("partialFilterExpression") instanceof Document document ? document : null;
        return new IndexInfo(
            name,
            columns,
            unique instanceof Boolean && (Boolean) unique,
            "_id_".equals(name),
            filter == null ? null : filter.toJson(),
            indexType,
            null,
            null
        );
    }

    private static Object findDocuments(JsonObject params) {
        MongoClient c = requireClient();
        String database = params.get("database").getAsString();
        String collection = params.get("collection").getAsString();
        long skip = params.has("skip") ? params.get("skip").getAsLong() : 0;
        int limit = params.has("limit") ? params.get("limit").getAsInt() : 50;
        Document filterDoc = documentOrNull(params, "filter");
        Document projectionDoc = documentOrNull(params, "projection");
        Document sortDoc = documentOrNull(params, "sort");
        Collation collation = collationOrNull(documentOrNull(params, "collation"));

        var col = c.getDatabase(database).getCollection(collection);
        if (filterDoc == null) {
            filterDoc = new Document();
        }
        CollectionTotal total = collectionTotal(col, filterDoc, collation);

        var iterable = col.find(filterDoc).skip((int) skip).limit(limit);
        if (projectionDoc != null) {
            iterable = iterable.projection(projectionDoc);
        }
        if (sortDoc != null) {
            iterable = iterable.sort(sortDoc);
        }
        if (collation != null) {
            iterable = iterable.collation(collation);
        }

        List<Map<String, Object>> documents = new ArrayList<>();
        for (Document document : iterable) {
            documents.add(bsonToJson(document));
        }
        return documentQueryResult(documents, total);
    }

    private static Object explainFind(JsonObject params) {
        MongoClient c = requireClient();
        String database = params.get("database").getAsString();
        Document result = c.getDatabase(database).runCommand(buildFindExplainCommand(params));
        return bsonToExtendedJson(result);
    }

    private static Object aggregateDocuments(JsonObject params) {
        MongoClient c = requireClient();
        String database = params.get("database").getAsString();
        String collection = params.get("collection").getAsString();
        List<Document> pipeline = aggregatePipeline(params);
        Document options = aggregateOptions(params);

        if (aggregateExplain(options)) {
            Document plan = c.getDatabase(database).runCommand(buildAggregateCommand(collection, pipeline, options));
            List<Map<String, Object>> documents = new ArrayList<>();
            List<JsonObject> extendedDocuments = new ArrayList<>();
            documents.add(bsonToJson(plan));
            extendedDocuments.add(bsonToExtendedJson(plan));
            return documentQueryResultWithExtended(documents, extendedDocuments, 1);
        }

        int maxRows = aggregateMaxRows(params);
        AggregateIterable<Document> iterable = c.getDatabase(database).getCollection(collection).aggregate(pipeline);
        iterable = applyAggregateOptions(iterable, options);
        int fetchLimit = maxRows == Integer.MAX_VALUE ? Integer.MAX_VALUE : maxRows + 1;
        List<Map<String, Object>> documents = new ArrayList<>();
        List<JsonObject> extendedDocuments = new ArrayList<>();
        try (MongoCursor<Document> cursor = iterable.iterator()) {
            while (documents.size() < fetchLimit && cursor.hasNext()) {
                Document document = cursor.next();
                documents.add(bsonToJson(document));
                extendedDocuments.add(bsonToExtendedJson(document));
            }
        }
        long total = documents.size();
        if (documents.size() > maxRows) {
            documents.subList(maxRows, documents.size()).clear();
            extendedDocuments.subList(maxRows, extendedDocuments.size()).clear();
        }
        return documentQueryResultWithExtended(documents, extendedDocuments, total);
    }

    static List<Document> aggregatePipeline(JsonObject params) {
        String source = stringOrNull(params, "pipeline");
        if (source == null || source.isBlank()) {
            throw new IllegalArgumentException("MongoDB aggregate pipeline is required");
        }
        JsonElement parsed = JsonParser.parseString(source);
        if (!parsed.isJsonArray()) {
            throw new IllegalArgumentException("MongoDB aggregate pipeline must be a JSON array");
        }
        List<Document> pipeline = new ArrayList<>();
        for (JsonElement stage : parsed.getAsJsonArray()) {
            if (!stage.isJsonObject()) {
                throw new IllegalArgumentException("Each MongoDB aggregate pipeline stage must be an object");
            }
            pipeline.add(Document.parse(stage.toString()));
        }
        return pipeline;
    }

    static Document aggregateOptions(JsonObject params) {
        Document options = documentOrNull(params, "options");
        return options == null ? new Document() : options;
    }

    static boolean aggregateExplain(Document options) {
        Object explain = options.get("explain");
        if (explain == null) {
            return false;
        }
        if (!(explain instanceof Boolean)) {
            throw new IllegalArgumentException("MongoDB aggregate option explain must be a boolean");
        }
        return (Boolean) explain;
    }

    static Document buildAggregateCommand(String collection, List<Document> pipeline, Document options) {
        validateAggregateOptions(options);
        Document command = new Document("aggregate", collection).append("pipeline", pipeline);
        for (Map.Entry<String, Object> entry : options.entrySet()) {
            command.append(entry.getKey(), entry.getValue());
        }
        if (!aggregateExplain(options) && !command.containsKey("cursor")) {
            command.append("cursor", new Document());
        }
        return command;
    }

    private static AggregateIterable<Document> applyAggregateOptions(
        AggregateIterable<Document> iterable,
        Document options
    ) {
        validateAggregateOptions(options);
        if (options.containsKey("allowDiskUse")) {
            iterable = iterable.allowDiskUse(aggregateBoolean(options, "allowDiskUse"));
        }
        if (options.containsKey("cursor")) {
            Object rawCursor = options.get("cursor");
            if (!(rawCursor instanceof Document cursor)) {
                throw new IllegalArgumentException("MongoDB aggregate option cursor must be an object");
            }
            for (String key : cursor.keySet()) {
                if (!"batchSize".equals(key)) {
                    throw new IllegalArgumentException("Unsupported MongoDB aggregate cursor option: " + key);
                }
            }
            if (cursor.containsKey("batchSize")) {
                iterable = iterable.batchSize(aggregateNonNegativeInt(cursor, "batchSize"));
            }
        }
        if (options.containsKey("maxTimeMS")) {
            iterable = iterable.maxTime(aggregateNonNegativeLong(options, "maxTimeMS"), TimeUnit.MILLISECONDS);
        }
        if (options.containsKey("maxAwaitTimeMS")) {
            iterable = iterable.maxAwaitTime(
                aggregateNonNegativeLong(options, "maxAwaitTimeMS"),
                TimeUnit.MILLISECONDS
            );
        }
        if (options.containsKey("bypassDocumentValidation")) {
            iterable = iterable.bypassDocumentValidation(aggregateBoolean(options, "bypassDocumentValidation"));
        }
        if (options.containsKey("collation")) {
            Object rawCollation = options.get("collation");
            if (!(rawCollation instanceof Document collation)) {
                throw new IllegalArgumentException("MongoDB aggregate option collation must be an object");
            }
            iterable = iterable.collation(collationOrNull(collation));
        }
        if (options.containsKey("comment")) {
            Object comment = options.get("comment");
            if (!(comment instanceof String)) {
                throw new IllegalArgumentException("MongoDB aggregate option comment must be a string");
            }
            iterable = iterable.comment((String) comment);
        }
        if (options.containsKey("hint")) {
            Object hint = options.get("hint");
            if (!(hint instanceof Document)) {
                throw new IllegalArgumentException("MongoDB Legacy aggregate option hint must be an object");
            }
            iterable = iterable.hint((Document) hint);
        }
        if (options.containsKey("useCursor")) {
            iterable = iterable.useCursor(aggregateBoolean(options, "useCursor"));
        }
        return iterable;
    }

    private static void validateAggregateOptions(Document options) {
        Set<String> supported = Set.of(
            "explain",
            "allowDiskUse",
            "cursor",
            "maxTimeMS",
            "maxAwaitTimeMS",
            "bypassDocumentValidation",
            "collation",
            "comment",
            "hint",
            "useCursor"
        );
        for (String key : options.keySet()) {
            if (!supported.contains(key)) {
                throw new IllegalArgumentException("Unsupported MongoDB Legacy aggregate option: " + key);
            }
        }
    }

    private static int aggregateMaxRows(JsonObject params) {
        long value = params.has("limit") ? params.get("limit").getAsLong() : 100;
        if (value < 0 || value > Integer.MAX_VALUE) {
            throw new IllegalArgumentException("MongoDB aggregate limit must be between 0 and " + Integer.MAX_VALUE);
        }
        return (int) value;
    }

    private static boolean aggregateBoolean(Document options, String key) {
        Object value = options.get(key);
        if (!(value instanceof Boolean)) {
            throw new IllegalArgumentException("MongoDB aggregate option " + key + " must be a boolean");
        }
        return (Boolean) value;
    }

    private static int aggregateNonNegativeInt(Document options, String key) {
        long value = aggregateNonNegativeLong(options, key);
        if (value > Integer.MAX_VALUE) {
            throw new IllegalArgumentException("MongoDB aggregate option " + key + " is too large");
        }
        return (int) value;
    }

    private static long aggregateNonNegativeLong(Document options, String key) {
        Object value = options.get(key);
        if (!(value instanceof Number number) || number.doubleValue() != Math.rint(number.doubleValue())) {
            throw new IllegalArgumentException("MongoDB aggregate option " + key + " must be a non-negative integer");
        }
        long result = number.longValue();
        if (result < 0) {
            throw new IllegalArgumentException("MongoDB aggregate option " + key + " must be a non-negative integer");
        }
        return result;
    }

    static Document buildFindExplainCommand(JsonObject params) {
        String collection = params.get("collection").getAsString();
        Document find = new Document("find", collection);
        Document filter = documentOrNull(params, "filter");
        find.append("filter", filter == null ? new Document() : filter);

        Document projection = documentOrNull(params, "projection");
        if (projection != null) {
            find.append("projection", projection);
        }
        Document sort = documentOrNull(params, "sort");
        if (sort != null) {
            find.append("sort", sort);
        }
        Document collation = documentOrNull(params, "collation");
        if (collation != null) {
            collationOrNull(collation);
            find.append("collation", collation);
        }

        long skip = params.has("skip") ? params.get("skip").getAsLong() : 0;
        if (skip > 0) {
            find.append("skip", skip);
        }
        long limit = params.has("limit") ? params.get("limit").getAsLong() : 0;
        if (limit > 0) {
            find.append("limit", limit);
        }
        return new Document("explain", find)
            .append("verbosity", findExplainVerbosity(params));
    }

    private static String findExplainVerbosity(JsonObject params) {
        String verbosity = defaultString(stringOrNull(params, "verbosity"), "queryPlanner");
        if (!Set.of("queryPlanner", "executionStats", "allPlansExecution").contains(verbosity)) {
            throw new IllegalArgumentException(
                "MongoDB explain verbosity must be queryPlanner, executionStats, or allPlansExecution");
        }
        return verbosity;
    }

    private static Object findOne(JsonObject params) {
        MongoClient c = requireClient();
        String database = params.get("database").getAsString();
        String collection = params.get("collection").getAsString();
        Document filter = documentOrNull(params, "filter");
        Document projection = documentOrNull(params, "projection");
        Document options = documentOrNull(params, "options");
        Document sort = null;

        if (options != null) {
            for (String key : options.keySet()) {
                if (!"sort".equals(key)) {
                    throw new IllegalArgumentException("Unsupported findOne option: " + key);
                }
            }
            Object rawSort = options.get("sort");
            if (rawSort != null) {
                if (!(rawSort instanceof Document sortDocument)) {
                    throw new IllegalArgumentException("Invalid findOne option sort: expected an object");
                }
                sort = sortDocument;
            }
        }

        var iterable = c.getDatabase(database).getCollection(collection).find(filter == null ? new Document() : filter);
        if (projection != null) {
            iterable = iterable.projection(projection);
        }
        if (sort != null) {
            iterable = iterable.sort(sort);
        }
        Document document = iterable.limit(1).first();

        List<Map<String, Object>> documents = new ArrayList<>();
        List<JsonObject> extendedDocuments = new ArrayList<>();
        if (document != null) {
            documents.add(bsonToJson(document));
            extendedDocuments.add(bsonToCanonicalExtendedJson(document));
        }
        Map<String, Object> result = documentQueryResult(documents, new CollectionTotal(documents.size(), true));
        result.put("extended_documents", extendedDocuments);
        return result;
    }

    /** The read path keeps relaxed documents for transfer and canonical BSON values for editing. */
    private static Object findDocumentsExtendedJson(JsonObject params) {
        MongoClient c = requireClient();
        String database = params.get("database").getAsString();
        String collection = params.get("collection").getAsString();
        long skip = params.has("skip") ? params.get("skip").getAsLong() : 0;
        int limit = params.has("limit") ? params.get("limit").getAsInt() : 50;
        Document filterDoc = documentOrNull(params, "filter");
        Document projectionDoc = documentOrNull(params, "projection");
        Document sortDoc = documentOrNull(params, "sort");
        Collation collation = collationOrNull(documentOrNull(params, "collation"));

        var col = c.getDatabase(database).getCollection(collection);
        if (filterDoc == null) {
            filterDoc = new Document();
        }
        CollectionTotal total = collectionTotal(col, filterDoc, collation);

        var iterable = col.find(filterDoc).skip((int) skip).limit(limit);
        if (projectionDoc != null) {
            iterable = iterable.projection(projectionDoc);
        }
        if (sortDoc != null) {
            iterable = iterable.sort(sortDoc);
        }
        if (collation != null) {
            iterable = iterable.collation(collation);
        }

        List<JsonObject> documents = new ArrayList<>();
        List<JsonObject> canonicalDocuments = new ArrayList<>();
        for (Document document : iterable) {
            documents.add(bsonToExtendedJson(document));
            canonicalDocuments.add(bsonToCanonicalExtendedJson(document));
        }
        Map<String, Object> result = documentQueryResult(documents, total);
        result.put("extended_documents", canonicalDocuments);
        return result;
    }

    static Collation collationOrNull(Document document) {
        if (document == null) {
            return null;
        }
        Set<String> supported = Set.of(
            "locale", "strength", "caseLevel", "caseFirst", "numericOrdering",
            "alternate", "maxVariable", "normalization", "backwards"
        );
        for (String key : document.keySet()) {
            if (!supported.contains(key)) {
                throw new IllegalArgumentException("Unsupported collation option: " + key);
            }
        }
        String locale = document.getString("locale");
        if (locale == null || locale.isBlank()) {
            throw new IllegalArgumentException("Invalid collation: locale must not be empty");
        }

        Collation.Builder builder = Collation.builder().locale(locale);
        if (document.containsKey("strength")) {
            Object strength = document.get("strength");
            if (!(strength instanceof Number number) || number.doubleValue() != Math.rint(number.doubleValue())) {
                throw new IllegalArgumentException("Invalid collation option strength: expected an integer from 1 to 5");
            }
            int strengthValue = number.intValue();
            if (strengthValue < 1 || strengthValue > 5) {
                throw new IllegalArgumentException("Invalid collation option strength: expected an integer from 1 to 5");
            }
            builder.collationStrength(CollationStrength.fromInt(strengthValue));
        }
        if (document.containsKey("caseLevel")) {
            builder.caseLevel(collationBoolean(document, "caseLevel"));
        }
        if (document.containsKey("caseFirst")) {
            builder.collationCaseFirst(CollationCaseFirst.fromString(collationString(document, "caseFirst")));
        }
        if (document.containsKey("numericOrdering")) {
            builder.numericOrdering(collationBoolean(document, "numericOrdering"));
        }
        if (document.containsKey("alternate")) {
            builder.collationAlternate(CollationAlternate.fromString(collationString(document, "alternate")));
        }
        if (document.containsKey("maxVariable")) {
            builder.collationMaxVariable(CollationMaxVariable.fromString(collationString(document, "maxVariable")));
        }
        if (document.containsKey("normalization")) {
            builder.normalization(collationBoolean(document, "normalization"));
        }
        if (document.containsKey("backwards")) {
            builder.backwards(collationBoolean(document, "backwards"));
        }
        return builder.build();
    }

    private static boolean collationBoolean(Document document, String key) {
        Object value = document.get(key);
        if (value instanceof Boolean booleanValue) {
            return booleanValue;
        }
        throw new IllegalArgumentException("Invalid collation option " + key + ": expected a boolean");
    }

    private static String collationString(Document document, String key) {
        Object value = document.get(key);
        if (value instanceof String stringValue) {
            return stringValue;
        }
        throw new IllegalArgumentException("Invalid collation option " + key + ": expected a string");
    }

    static CollectionTotal collectionTotal(MongoCollection<Document> collection, Document filter) {
        return collectionTotal(collection, filter, null);
    }

    static CollectionTotal collectionTotal(MongoCollection<Document> collection, Document filter, Collation collation) {
        if (filter.isEmpty()) {
            return new CollectionTotal(collection.estimatedDocumentCount(), false);
        }
        CountOptions options = new CountOptions();
        if (collation != null) {
            options.collation(collation);
        }
        return new CollectionTotal(collection.countDocuments(filter, options), true);
    }

    static Map<String, Object> documentQueryResult(List<?> documents, CollectionTotal total) {
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("documents", documents);
        result.put("total", total.value());
        if (!total.exact()) {
            result.put("total_is_exact", false);
        }
        return result;
    }

    private static Map<String, Object> documentQueryResultWithExtended(
        List<Map<String, Object>> documents,
        List<JsonObject> extendedDocuments,
        long total
    ) {
        Map<String, Object> result = documentQueryResult(documents, new CollectionTotal(total, true));
        result.put("extended_documents", extendedDocuments);
        return result;
    }

    record CollectionTotal(long value, boolean exact) {}

    private static Object countDocuments(JsonObject params) {
        MongoClient c = requireClient();
        String database = params.get("database").getAsString();
        String collection = params.get("collection").getAsString();
        Document filterDoc = documentOrNull(params, "filter");
        if (filterDoc == null) {
            filterDoc = new Document();
        }

        boolean accurate = !params.has("accurate") || params.get("accurate").getAsBoolean();
        if (accurate) {
            return c.getDatabase(database).getCollection(collection).countDocuments(filterDoc);
        }

        // MongoDB 3.4 count() needs the legacy command to avoid the slow countDocuments path.
        Document result = c.getDatabase(database).runCommand(new Document("count", collection).append("query", filterDoc));
        Object n = result.get("n");
        if (n instanceof Number number) {
            return number.longValue();
        }
        return 0L;
    }

    private static Object serverVersion(JsonObject params) {
        MongoClient c = requireClient();
        String database = defaultString(stringOrNull(params, "database"), "admin");
        Document buildInfo = c.getDatabase(database).runCommand(new Document("buildInfo", 1));
        return serverVersionFromBuildInfo(buildInfo);
    }

    private static Object runCommand(JsonObject params) {
        MongoClient c = requireClient();
        String database = params.get("database").getAsString();
        Document command = documentOrNull(params, "command_json");
        if (command == null || command.isEmpty()) {
            throw new IllegalArgumentException("runCommand requires a non-empty command document");
        }
        Document response = c.getDatabase(database).runCommand(command);
        List<Map<String, Object>> documents = new ArrayList<>();
        documents.add(bsonToJson(response));
        List<JsonObject> extendedDocuments = new ArrayList<>();
        extendedDocuments.add(bsonToExtendedJson(response));
        return documentQueryResultWithExtended(documents, extendedDocuments, 1);
    }

    static String serverVersionFromBuildInfo(Document buildInfo) {
        String version = buildInfo.getString("version");
        if (version == null || version.isBlank()) {
            throw new IllegalStateException("MongoDB server version not found");
        }
        return version;
    }

    static boolean serverVersionRequiresSerialDropIndexes(String version) {
        if (version == null) {
            return false;
        }
        int start = 0;
        while (start < version.length() && !Character.isDigit(version.charAt(start))) {
            start++;
        }
        String[] components = version.substring(start).split("\\.", 3);
        if (components.length < 2) {
            return false;
        }
        try {
            int major = Integer.parseInt(components[0]);
            int minor = Integer.parseInt(components[1]);
            return major < 4 || (major == 4 && minor < 2);
        } catch (NumberFormatException error) {
            return false;
        }
    }

    private static boolean serverRequiresSerialDropIndexes(MongoClient client, String database) {
        try {
            Document buildInfo = client.getDatabase(database).runCommand(new Document("buildInfo", 1));
            return serverVersionRequiresSerialDropIndexes(serverVersionFromBuildInfo(buildInfo));
        } catch (RuntimeException error) {
            // Without an explicit old version, preserve MongoDB's single-command array semantics.
            return false;
        }
    }

    private static Object createIndex(JsonObject params) {
        MongoClient c = requireClient();
        String database = params.get("database").getAsString();
        String collection = params.get("collection").getAsString();
        Document keys = requiredDocument(params, "keys_json", "Index keys");
        if (keys.isEmpty()) {
            throw new IllegalArgumentException("Index keys are required");
        }

        Document index = new Document("key", keys);
        Document options = documentOrNull(params, "options_json");
        if (options != null) {
            if (options.containsKey("key")) {
                throw new IllegalArgumentException("Index options cannot contain \"key\"; specify index fields in keys JSON");
            }
            index.putAll(options);
        }
        String name;
        if (!index.containsKey("name")) {
            name = defaultIndexName(keys);
            index.put("name", name);
        } else if (!(index.get("name") instanceof String)) {
            throw new IllegalArgumentException("Index option \"name\" must be a non-empty string");
        } else {
            name = (String) index.get("name");
            if (name.isBlank()) {
                throw new IllegalArgumentException("Index option \"name\" must be a non-empty string");
            }
        }

        c.getDatabase(database).runCommand(
            new Document("createIndexes", collection)
                .append("indexes", Collections.singletonList(index))
        );
        return Collections.singletonMap("name", name);
    }

    private static Object createUser(JsonObject params) {
        MongoClient client = requireClient();
        String database = params.get("database").getAsString();
        client.getDatabase(database).runCommand(buildCreateUserCommand(params));
        return Collections.singletonMap("affected_rows", 1);
    }

    static Document buildCreateUserCommand(JsonObject params) {
        Document user = requiredDocument(params, "user_json", "User document");
        Object username = user.remove("user");
        if (!(username instanceof String) || ((String) username).isBlank()) {
            throw new IllegalArgumentException("MongoDB createUser requires a non-empty user name");
        }
        if (user.containsKey("createUser") || user.containsKey("writeConcern")) {
            throw new IllegalArgumentException("MongoDB createUser user document contains reserved command fields");
        }

        Document command = new Document("createUser", username);
        command.putAll(user);
        Document writeConcern = documentOrNull(params, "write_concern_json");
        if (writeConcern != null) {
            command.put("writeConcern", writeConcern);
        }
        return command;
    }

    private static Document requiredDocument(JsonObject params, String key, String label) {
        Document document = documentOrNull(params, key);
        if (document == null) {
            throw new IllegalArgumentException(label + " are required");
        }
        return document;
    }

    static String defaultIndexName(Document keys) {
        List<String> parts = new ArrayList<>();
        for (Map.Entry<String, Object> entry : keys.entrySet()) {
            parts.add(entry.getKey() + "_" + defaultIndexNameValue(entry.getValue()));
        }
        return String.join("_", parts);
    }

    private static String defaultIndexNameValue(Object value) {
        if (value instanceof Double number && Double.isFinite(number)) {
            // The Rust driver's BSON formatter omits a fractional suffix for
            // whole doubles (for example, 1.0 becomes 1). Keep unnamed index
            // names identical on Native and Legacy connections.
            return BigDecimal.valueOf(number).stripTrailingZeros().toPlainString();
        }
        return String.valueOf(value);
    }

    private static Object dropIndexes(JsonObject params) {
        MongoClient c = requireClient();
        String database = params.get("database").getAsString();
        String collection = params.get("collection").getAsString();
        String indexesJson = stringOrNull(params, "indexes_json");
        boolean single = params.has("single") && !params.get("single").isJsonNull() && params.get("single").getAsBoolean();
        Object index = parseDropIndexesValue(indexesJson, single);

        if (index instanceof List<?> indexes && serverRequiresSerialDropIndexes(c, database)) {
            // Array-form dropIndexes was added in MongoDB 4.2. Older servers
            // require individual commands and therefore return partial results.
            return dropNamedIndexes(
                indexes,
                indexName -> c.getDatabase(database).runCommand(
                    new Document("dropIndexes", collection).append("index", indexName)
                )
            );
        }

        List<IndexInfo> before = listIndexInfos(c, database, collection);
        c.getDatabase(database).runCommand(new Document("dropIndexes", collection).append("index", index));
        List<IndexInfo> after = listIndexInfos(c, database, collection);
        List<String> droppedNames = diffDroppedIndexNames(before, after);
        return dropIndexesResult(droppedNames, Collections.emptyList());
    }

    static Map<String, Object> dropNamedIndexes(List<?> indexes, Consumer<Object> dropCommand) {
        List<String> droppedNames = new ArrayList<>();
        List<Map<String, String>> failures = new ArrayList<>();
        for (Object indexName : indexes) {
            String name = String.valueOf(indexName);
            try {
                dropCommand.accept(indexName);
                droppedNames.add(name);
            } catch (RuntimeException error) {
                String message = error.getMessage() == null ? error.toString() : error.getMessage();
                failures.add(Map.of("name", name, "message", message));
            }
        }
        return dropIndexesResult(droppedNames, failures);
    }

    private static Map<String, Object> dropIndexesResult(
        List<String> droppedNames,
        List<Map<String, String>> failures
    ) {
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("dropped_names", droppedNames);
        result.put("affected_rows", droppedNames.size());
        if (!failures.isEmpty()) {
            result.put("failures", failures);
        }
        return result;
    }

    private static Object renameCollection(JsonObject params) {
        MongoClient c = requireClient();
        String database = params.get("database").getAsString();
        String collection = params.get("collection").getAsString();
        String newName = params.get("new_name").getAsString();
        requireRenameableCollectionNames(collection, newName);
        c.getDatabase(database).getCollection(collection).renameCollection(new MongoNamespace(database, newName));
        return Collections.singletonMap("ok", true);
    }

    /** Mirrors the native driver's checks so both paths reject the same names before asking the server. */
    static void requireRenameableCollectionNames(String collection, String newName) {
        if (collection == null || collection.isBlank()) {
            throw new IllegalArgumentException("Collection name is required");
        }
        if (newName == null || newName.isBlank()) {
            throw new IllegalArgumentException("New collection name is required");
        }
        if (collection.equals(newName)) {
            throw new IllegalArgumentException("New collection name must differ from the current name");
        }
        if (collection.startsWith("system.") || newName.startsWith("system.")) {
            throw new IllegalArgumentException("System collections cannot be renamed");
        }
    }

    private static Object dropCollection(JsonObject params) {
        MongoClient client = requireClient();
        MongoDatabase database = client.getDatabase(params.get("database").getAsString());
        String collection = params.get("collection").getAsString();
        // Driver 3.12's collection.drop() also swallows permission errors when the
        // collection name quoted in the error contains "ns not found".
        Document command = new Document("drop", collection);
        // Match the driver's write concern handling for pre-3.4 servers.
        if (!database.getWriteConcern().isServerDefault()
                && client.getClusterDescription().getPrimaries().stream().noneMatch(s -> s.getMaxWireVersion() < 5)) {
            command.append("writeConcern", database.getWriteConcern().asDocument());
        }
        try {
            Document result = database.runCommand(command);
            if (result.containsKey("writeConcernError")) {
                throw new IllegalStateException("Drop write concern failed: " + result.get("writeConcernError"));
            }
        } catch (MongoCommandException error) {
            if (!isNamespaceNotFound(error)) {
                throw error;
            }
        }
        return Collections.singletonMap("ok", true);
    }

    static boolean isNamespaceNotFound(MongoCommandException error) {
        if (error.getResponse().containsKey("writeConcernError")) {
            return false;
        }
        if (error.getErrorCode() == NAMESPACE_NOT_FOUND_CODE) {
            return true;
        }
        // Older servers may omit the numeric code. Match only the complete server message.
        if (error.getErrorCode() > 0 || !error.getErrorCodeName().isEmpty()) {
            return false;
        }
        String message = error.getErrorMessage().trim();
        return "ns not found".equalsIgnoreCase(message) || "namespace not found".equalsIgnoreCase(message);
    }

    /**
     * Clone a regular collection with the commands available to the legacy
     * driver. This keeps older MongoDB servers on the same full-clone path as
     * the native driver instead of silently copying documents only.
     */
    private static Object cloneCollection(JsonObject params) {
        MongoClient client = requireClient();
        String databaseName = params.get("database").getAsString();
        String sourceName = params.get("source_collection").getAsString();
        String targetName = params.get("target_collection").getAsString();
        if (sourceName.equals(targetName)) {
            throw new IllegalArgumentException("Target collection name must differ from the source collection name");
        }
        if (sourceName.startsWith("system.") || targetName.startsWith("system.")) {
            throw new IllegalArgumentException("System collections cannot be cloned");
        }

        MongoDatabase database = client.getDatabase(databaseName);
        Document sourceSpecification = requireCollectionSpecification(database, sourceName);
        if (!isRegularCollectionSpecification(sourceSpecification)) {
            throw new IllegalArgumentException(
                "Only regular MongoDB collections can be cloned; views and time-series collections are not supported"
            );
        }

        Document collectionOptions = collectionOptions(sourceSpecification);
        // Explicit creation ensures the source is never merged into an
        // existing target collection.
        database.runCommand(cloneCreateCollectionCommand(targetName, sourceSpecification));

        MongoCollection<Document> source = database.getCollection(sourceName);
        MongoCollection<Document> target = database.getCollection(targetName);
        long documentsCopied = cloneCollectionDocuments(source, target, needsValidationBypass(collectionOptions));
        long indexesCopied = cloneCollectionIndexes(database, source, sourceName, targetName);

        Map<String, Object> result = new LinkedHashMap<>();
        result.put("documents_copied", documentsCopied);
        result.put("indexes_copied", indexesCopied);
        return result;
    }

    private static Document requireCollectionSpecification(MongoDatabase database, String sourceName) {
        for (Document specification : collectionSpecifications(database)) {
            if (sourceName.equals(specification.getString("name"))) {
                return specification;
            }
        }
        throw new IllegalArgumentException("MongoDB collection '" + sourceName + "' was not found");
    }

    private static List<Document> collectionSpecifications(MongoDatabase database) {
        try {
            List<Document> specifications = new ArrayList<>();
            for (Document specification : database.listCollections()) {
                specifications.add(specification);
            }
            return specifications;
        } catch (RuntimeException error) {
            if (isUnsupportedCatalogCommand(error, "listcollections")) {
                return legacyCollectionSpecifications(database);
            }
            throw error;
        }
    }

    private static List<Document> legacyCollectionSpecifications(MongoDatabase database) {
        String prefix = database.getName() + ".";
        List<Document> specifications = new ArrayList<>();
        for (Document namespaceDocument : database.getCollection("system.namespaces").find()) {
            String namespace = namespaceDocument.getString("name");
            if (namespace == null || !namespace.startsWith(prefix) || namespace.length() == prefix.length()) {
                continue;
            }
            Document specification = new Document("name", namespace.substring(prefix.length()));
            Object options = namespaceDocument.get("options");
            if (options instanceof Document document) {
                specification.append("options", document);
            }
            specifications.add(specification);
        }
        return specifications;
    }

    static boolean isUnsupportedCatalogCommand(RuntimeException error, String command) {
        String message = error.getMessage() == null ? "" : error.getMessage().toLowerCase();
        return message.contains("commandnotfound")
            || ((message.contains("no such command") || message.contains("no such cmd")) && message.contains(command));
    }

    static boolean isRegularCollectionSpecification(Document specification) {
        String type = specification.getString("type");
        return type == null || type.isBlank() || "collection".equalsIgnoreCase(type);
    }

    static Document collectionOptions(Document specification) {
        Object options = specification.get("options");
        return options instanceof Document document ? new Document(document) : new Document();
    }

    static Document cloneCreateCollectionCommand(String targetName, Document sourceSpecification) {
        Document command = new Document("create", targetName);
        command.putAll(collectionOptions(sourceSpecification));
        return command;
    }

    private static boolean needsValidationBypass(Document options) {
        return options.containsKey("validator")
            || options.containsKey("validationLevel")
            || options.containsKey("validationAction");
    }

    private static long cloneCollectionDocuments(
        MongoCollection<Document> source,
        MongoCollection<Document> target,
        boolean bypassDocumentValidation
    ) {
        List<Document> batch = new ArrayList<>(CLONE_INSERT_BATCH_SIZE);
        long copied = 0;
        try (MongoCursor<Document> cursor = source.find().iterator()) {
            while (cursor.hasNext()) {
                batch.add(cursor.next());
                if (batch.size() == CLONE_INSERT_BATCH_SIZE) {
                    copied += insertCloneBatch(target, batch, bypassDocumentValidation);
                }
            }
        }
        if (!batch.isEmpty()) {
            copied += insertCloneBatch(target, batch, bypassDocumentValidation);
        }
        return copied;
    }

    private static long insertCloneBatch(
        MongoCollection<Document> target,
        List<Document> batch,
        boolean bypassDocumentValidation
    ) {
        InsertManyOptions options = new InsertManyOptions();
        if (bypassDocumentValidation) {
            options.bypassDocumentValidation(true);
        }
        target.insertMany(batch, options);
        long copied = batch.size();
        batch.clear();
        return copied;
    }

    private static long cloneCollectionIndexes(
        MongoDatabase database,
        MongoCollection<Document> source,
        String sourceName,
        String targetName
    ) {
        long copied = 0;
        for (Document index : collectionIndexDefinitions(database, source, sourceName)) {
            if (isAutomaticIdIndex(index)) {
                continue;
            }
            database.runCommand(
                new Document("createIndexes", targetName)
                    .append("indexes", Collections.singletonList(cloneIndexDefinition(index)))
            );
            copied++;
        }
        return copied;
    }

    private static List<Document> collectionIndexDefinitions(
        MongoDatabase database,
        MongoCollection<Document> source,
        String sourceName
    ) {
        try {
            List<Document> indexes = new ArrayList<>();
            for (Document index : source.listIndexes()) {
                indexes.add(index);
            }
            return indexes;
        } catch (RuntimeException error) {
            if (!isUnsupportedCatalogCommand(error, "listindexes")) {
                throw error;
            }
        }

        String namespace = database.getName() + "." + sourceName;
        List<Document> indexes = new ArrayList<>();
        for (Document index : database.getCollection("system.indexes").find(new Document("ns", namespace))) {
            indexes.add(index);
        }
        return indexes;
    }

    static boolean isAutomaticIdIndex(Document index) {
        Object keys = index.get("key");
        return keys instanceof Document document && isDefaultIdIndexSpecification(document);
    }

    static Document cloneIndexDefinition(Document sourceIndex) {
        Document definition = new Document(sourceIndex);
        // These fields describe the source catalog entry rather than index
        // options accepted by createIndexes on every supported server.
        definition.remove("v");
        definition.remove("ns");
        definition.remove("buildUUID");
        definition.remove("ready");
        return definition;
    }

    private static Object dropDatabase(JsonObject params) {
        MongoClient c = requireClient();
        String database = params.get("database").getAsString();
        c.getDatabase(database).drop();
        return Collections.singletonMap("ok", true);
    }

    static Object parseDropIndexesValue(String indexesJson, boolean single) {
        if (indexesJson == null || indexesJson.isBlank()) {
            if (single) {
                throw new IllegalArgumentException("dropIndex requires a string index name or JSON document");
            }
            return "*";
        }

        JsonElement value = JsonParser.parseString(indexesJson);
        if (value.isJsonPrimitive() && value.getAsJsonPrimitive().isString()) {
            String name = value.getAsString();
            if (name.isBlank()) {
                throw new IllegalArgumentException("Index name is required");
            }
            if (single && "*".equals(name)) {
                throw new IllegalArgumentException("dropIndex does not accept \"*\"; use dropIndexes() or dropIndexes(\"*\") instead");
            }
            if (DEFAULT_ID_INDEX_NAME.equals(name)) {
                throw new IllegalArgumentException("The default MongoDB _id_ index cannot be dropped");
            }
            return name;
        }
        if (value.isJsonObject()) {
            JsonObject object = value.getAsJsonObject();
            if (object.size() == 0) {
                throw new IllegalArgumentException("Index specification is required");
            }
            Document specification = Document.parse(indexesJson);
            if (isDefaultIdIndexSpecification(specification)) {
                throw new IllegalArgumentException("The default MongoDB _id_ index cannot be dropped");
            }
            return specification;
        }
        if (value.isJsonArray()) {
            if (single) {
                throw new IllegalArgumentException("dropIndex only accepts a string index name or JSON document; arrays are not supported");
            }
            List<String> names = new ArrayList<>();
            value.getAsJsonArray().forEach(item -> {
                if (!item.isJsonPrimitive() || !item.getAsJsonPrimitive().isString() || item.getAsString().isBlank()) {
                    throw new IllegalArgumentException("dropIndexes only accepts arrays of string index names");
                }
                names.add(item.getAsString());
            });
            if (names.isEmpty()) {
                throw new IllegalArgumentException("dropIndexes only accepts non-empty string arrays");
            }
            if (names.contains(DEFAULT_ID_INDEX_NAME)) {
                throw new IllegalArgumentException("The default MongoDB _id_ index cannot be dropped");
            }
            return names;
        }
        if (single) {
            throw new IllegalArgumentException("dropIndex only accepts a string index name or JSON document");
        }
        throw new IllegalArgumentException("dropIndexes only accepts a string index name, JSON document, or string array");
    }

    private static boolean isDefaultIdIndexSpecification(Document specification) {
        if (specification.size() != 1 || !specification.containsKey("_id")) {
            return false;
        }
        Object direction = specification.get("_id");
        if (direction instanceof Number number) {
            return number.doubleValue() == 1.0;
        }
        // Document.parse turns Extended JSON $numberDecimal values into
        // Decimal128, which does not implement Number in the legacy driver.
        return direction instanceof Decimal128 decimal
            && decimal.bigDecimalValue().compareTo(BigDecimal.ONE) == 0;
    }

    private static List<IndexInfo> listIndexInfos(MongoClient c, String database, String collection) {
        List<IndexInfo> result = new ArrayList<>();
        for (Document index : c.getDatabase(database).getCollection(collection).listIndexes()) {
            result.add(indexInfoFromDocument(index));
        }
        return result;
    }

    private static List<String> diffDroppedIndexNames(List<IndexInfo> before, List<IndexInfo> after) {
        Set<String> remaining = new HashSet<>();
        for (IndexInfo index : after) {
            remaining.add(index.getName());
        }
        List<String> droppedNames = new ArrayList<>();
        for (IndexInfo index : before) {
            if (!remaining.contains(index.getName())) {
                droppedNames.add(index.getName());
            }
        }
        return droppedNames;
    }

    private static Object insertDocument(JsonObject params) {
        MongoClient c = requireClient();
        String database = params.get("database").getAsString();
        String collection = params.get("collection").getAsString();
        String docJson = params.get("doc_json").getAsString();

        Document doc = Document.parse(docJson);
        c.getDatabase(database).getCollection(collection).insertOne(doc);
        Object insertedId = convertValue(doc.get("_id"));
        return Collections.singletonMap("inserted_id", insertedId);
    }

    private static Object insertDocuments(JsonObject params) {
        String docsJson = params.get("docs_json").getAsString();
        JsonElement parsed = JsonParser.parseString(docsJson);
        if (!parsed.isJsonArray()) {
            throw new IllegalArgumentException("MongoDB insertMany documents must be a JSON array");
        }

        List<Document> documents = new ArrayList<>();
        for (JsonElement item : parsed.getAsJsonArray()) {
            if (!item.isJsonObject()) {
                throw new IllegalArgumentException("Each MongoDB insertMany document must be an object");
            }
            documents.add(documentForWrite(item.toString()));
        }
        if (documents.isEmpty()) {
            return Collections.singletonMap("affected_rows", 0);
        }

        MongoClient client = requireClient();
        String database = params.get("database").getAsString();
        String collection = params.get("collection").getAsString();
        InsertManyOptions options = new InsertManyOptions();
        if (params.has("ordered") && !params.get("ordered").isJsonNull()) {
            JsonElement ordered = params.get("ordered");
            if (!ordered.isJsonPrimitive() || !ordered.getAsJsonPrimitive().isBoolean()) {
                throw new IllegalArgumentException("ordered must be a boolean");
            }
            options.ordered(ordered.getAsBoolean());
        }
        try {
            client.getDatabase(database).getCollection(collection).insertMany(documents, options);
            return Collections.singletonMap("affected_rows", documents.size());
        } catch (MongoBulkWriteException error) {
            return bulkInsertResult(error);
        }
    }

    static Map<String, Object> bulkInsertResult(MongoBulkWriteException error) {
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("affected_rows", error.getWriteResult().getInsertedCount());
        List<Map<String, Object>> errors = new ArrayList<>();
        for (BulkWriteError writeError : error.getWriteErrors()) {
            Map<String, Object> item = new LinkedHashMap<>();
            item.put("index", writeError.getIndex());
            item.put("code", writeError.getCode());
            item.put("message", writeError.getMessage());
            errors.add(item);
        }
        // The driver raises the same exception for write concern failures only (for example a
        // wtimeout): there are no per-document errors then, but the batch must not look
        // successful, so report the write concern error as a batch-wide rejection without index.
        WriteConcernError writeConcernError = error.getWriteConcernError();
        if (errors.isEmpty() && writeConcernError != null) {
            Map<String, Object> item = new LinkedHashMap<>();
            item.put("code", writeConcernError.getCode());
            item.put("message", writeConcernError.getMessage());
            errors.add(item);
        }
        result.put("errors", errors);
        return result;
    }

    private static Object startFindCursor(JsonObject params) {
        Set<String> owner = CURRENT_FIND_CURSOR_OWNER.get();
        if (owner != null && owner.size() >= MAX_FIND_CURSORS_PER_OWNER) {
            throw new IllegalStateException("MongoDB find cursor limit reached: " + MAX_FIND_CURSORS_PER_OWNER);
        }
        // The per-owner budget keeps one session from starving the others; the process-wide cap
        // only bounds how many server cursors this agent can hold in total.
        if (FIND_CURSORS.size() >= MAX_FIND_CURSORS_TOTAL) {
            throw new IllegalStateException("MongoDB find cursor limit reached: " + MAX_FIND_CURSORS_TOTAL);
        }
        MongoClient client = requireClient();
        String database = params.get("database").getAsString();
        String collection = params.get("collection").getAsString();
        Document filterDoc = documentOrNull(params, "filter");
        Document projectionDoc = documentOrNull(params, "projection");
        Document sortDoc = documentOrNull(params, "sort");
        Collation collation = collationOrNull(documentOrNull(params, "collation"));
        int batchSize = findCursorBatchSize(params);

        FindIterable<Document> iterable = client.getDatabase(database)
            .getCollection(collection)
            .find(filterDoc == null ? new Document() : filterDoc)
            .batchSize(batchSize);
        if (projectionDoc != null) {
            iterable = iterable.projection(projectionDoc);
        }
        if (sortDoc != null) {
            iterable = iterable.sort(sortDoc);
        }
        if (collation != null) {
            iterable = iterable.collation(collation);
        }

        String cursorId = UUID.randomUUID().toString();
        FIND_CURSORS.put(cursorId, iterable.iterator());
        if (owner != null) {
            owner.add(cursorId);
        }
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("cursor_id", cursorId);
        result.put("batch_size", batchSize);
        return result;
    }

    private static Object fetchFindCursor(JsonObject params) {
        String cursorId = requiredCursorId(params);
        MongoCursor<Document> cursor = FIND_CURSORS.get(cursorId);
        if (cursor == null) {
            throw new IllegalStateException("Find cursor not found");
        }
        int limit = params.has("limit") ? params.get("limit").getAsInt() : DEFAULT_FIND_CURSOR_BATCH_SIZE;
        if (limit <= 0) {
            throw new IllegalArgumentException("Find cursor limit must be a positive integer");
        }
        List<JsonObject> documents = new ArrayList<>();
        try {
            while (documents.size() < limit && cursor.hasNext()) {
                documents.add(bsonToCanonicalExtendedJson(cursor.next()));
            }
        } catch (RuntimeException error) {
            // A cursor that fails mid-iteration (server-side idle timeout, lost connection) can
            // never be resumed, so drop it instead of leaking a slot in the cursor budgets.
            closeFindCursorById(cursorId);
            throw error;
        }
        boolean exhausted = !cursor.hasNext();
        if (exhausted) {
            closeFindCursorById(cursorId);
        }
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("documents", documents);
        result.put("exhausted", exhausted);
        return result;
    }

    private static Object closeFindCursor(JsonObject params) {
        closeFindCursorById(requiredCursorId(params));
        return Collections.singletonMap("ok", true);
    }

    private static String requiredCursorId(JsonObject params) {
        String cursorId = stringOrNull(params, "cursor_id");
        if (cursorId == null || cursorId.isBlank()) {
            throw new IllegalArgumentException("cursor_id is required");
        }
        return cursorId;
    }

    private static int findCursorBatchSize(JsonObject params) {
        if (!params.has("batch_size") || params.get("batch_size").isJsonNull()) {
            return DEFAULT_FIND_CURSOR_BATCH_SIZE;
        }
        int batchSize = params.get("batch_size").getAsInt();
        if (batchSize <= 0) {
            throw new IllegalArgumentException("batch_size must be a positive integer");
        }
        return batchSize;
    }

    private static void closeFindCursorById(String cursorId) {
        MongoCursor<Document> cursor = FIND_CURSORS.remove(cursorId);
        if (cursor != null) {
            try {
                cursor.close();
            } catch (RuntimeException ignored) {
                // Closing a server cursor is best-effort; the client may already be gone.
            }
        }
        Set<String> owner = CURRENT_FIND_CURSOR_OWNER.get();
        if (owner != null) {
            owner.remove(cursorId);
        }
        LEGACY_FIND_CURSOR_IDS.remove(cursorId);
    }

    private static void closeFindCursors(Set<String> cursorIds) {
        for (String cursorId : new ArrayList<>(cursorIds)) {
            closeFindCursorById(cursorId);
        }
        cursorIds.clear();
    }

    static void resetFindCursorsForTests() {
        for (String cursorId : new ArrayList<>(FIND_CURSORS.keySet())) {
            closeFindCursorById(cursorId);
        }
        LEGACY_FIND_CURSOR_IDS.clear();
    }

    static Object parseId(String id) {
        return parseIdCandidates(id).get(0);
    }

    static List<Object> parseIdCandidates(String id) {
        String stringId = decodeStringDocumentId(id);
        if (stringId != null) {
            return Collections.singletonList(stringId);
        }
        String trimmed = id.trim();
        Object extendedJsonId = parseExtendedJsonId(trimmed);
        if (extendedJsonId != null) {
            return Collections.singletonList(extendedJsonId);
        }

        List<Object> candidates = new ArrayList<>();
        try {
            candidates.add(new ObjectId(id));
        } catch (Exception e) {
            // Fall through to numeric and string candidates.
        }
        Object numericId = parseNumericId(id);
        if (numericId != null) {
            candidates.add(numericId);
        }
        candidates.add(id);
        return candidates;
    }

    // The grid sends number _id values as plain text (string IDs carry the marker above).
    // MongoDB equality matches across numeric BSON types, so a Long also finds an int32 _id.
    private static Object parseNumericId(String id) {
        try {
            return Long.parseLong(id);
        } catch (NumberFormatException e) {
            // not an integer; try a decimal below
        }
        try {
            double value = new BigDecimal(id).doubleValue();
            return Double.isFinite(value) ? value : null;
        } catch (NumberFormatException e) {
            return null;
        }
    }

    private static String decodeStringDocumentId(String id) {
        String prefix = "__dbx_mongo_string_id__";
        if (!id.startsWith(prefix)) {
            return null;
        }
        try {
            JsonElement value = JsonParser.parseString(id.substring(prefix.length()));
            return value.isJsonPrimitive() && value.getAsJsonPrimitive().isString() ? value.getAsString() : null;
        } catch (Exception e) {
            return null;
        }
    }

    private static Object parseExtendedJsonId(String value) {
        try {
            JsonElement parsed = JsonParser.parseString(value);
            if (!parsed.isJsonObject()) {
                return null;
            }
            JsonObject wrapper = parsed.getAsJsonObject();
            if (wrapper.size() != 1 || (!wrapper.has("$oid") && !wrapper.has("$numberLong"))) {
                return null;
            }
            // The document browser preserves BSON _id types as Extended JSON;
            // decode only known wrappers so JSON-looking string IDs stay strings.
            return Document.parse("{\"_id\":" + value + "}").get("_id");
        } catch (Exception e) {
            return null;
        }
    }

    private static Object updateDocument(JsonObject params) {
        MongoClient c = requireClient();
        String database = params.get("database").getAsString();
        String collection = params.get("collection").getAsString();
        String id = params.get("id").getAsString();
        String docJson = params.get("doc_json").getAsString();

        var col = c.getDatabase(database).getCollection(collection);
        Document newDoc = documentForWrite(docJson);
        UpdateResult result = null;
        for (Object parsedId : parseIdCandidates(id)) {
            var filter = new Document("_id", parsedId);
            result = isUpdateOperatorDocument(newDoc)
                ? col.updateOne(filter, newDoc)
                : col.replaceOne(filter, replacementDocument(newDoc));
            if (result.getMatchedCount() > 0) {
                return Collections.singletonMap("modified_count", result.getModifiedCount());
            }
        }
        requireMatchedDocument(id, result);
        return Collections.singletonMap("modified_count", result.getModifiedCount());
    }

    static void requireMatchedDocument(String id, UpdateResult result) {
        if (result.getMatchedCount() == 0) {
            throw new IllegalStateException(noMatchingDocumentError(id));
        }
    }

    private static String noMatchingDocumentError(String id) {
        String display = decodeStringDocumentId(id);
        return "No document matched _id " + (display == null ? id : display)
            + ". It may have been deleted or its _id changed since the query ran.";
    }

    private static Object updateDocuments(JsonObject params) {
        MongoClient c = requireClient();
        String database = params.get("database").getAsString();
        String collection = params.get("collection").getAsString();
        String filterJson = params.get("filter_json").getAsString();
        String updateJson = params.get("update_json").getAsString();
        boolean many = params.get("many").getAsBoolean();
        String optionsJson = params.has("options_json") && !params.get("options_json").isJsonNull()
            ? params.get("options_json").getAsString()
            : null;

        var col = c.getDatabase(database).getCollection(collection);
        Document filter = documentForWrite(filterJson);
        UpdateOptions options = updateOptionsForWrite(optionsJson);
        var result = isUpdatePipelineJson(updateJson)
            ? updateDocumentsWithPipeline(col, filter, updatePipelineForWrite(updateJson), options, many)
            : updateDocumentsWithDocument(col, filter, documentForWrite(updateJson), options, many);
        return Collections.singletonMap("modified_count", result.getModifiedCount());
    }

    private static UpdateResult updateDocumentsWithDocument(
        MongoCollection<Document> col, Document filter, Document update,
        UpdateOptions options, boolean many) {
        requireBulkUpdateOperatorDocument(update);
        return many ? col.updateMany(filter, update, options) : col.updateOne(filter, update, options);
    }

    private static UpdateResult updateDocumentsWithPipeline(
        MongoCollection<Document> col, Document filter, List<Document> pipeline,
        UpdateOptions options, boolean many) {
        return many ? col.updateMany(filter, pipeline, options) : col.updateOne(filter, pipeline, options);
    }

    static UpdateOptions updateOptionsForWrite(String optionsJson) {
        UpdateOptions result = new UpdateOptions();
        if (optionsJson == null || optionsJson.trim().isEmpty()) {
            return result;
        }
        Document options = Document.parse(optionsJson);
        for (String key : options.keySet()) {
            if (!"arrayFilters".equals(key) && !"upsert".equals(key)) {
                throw new IllegalArgumentException("Unsupported update option: " + key);
            }
        }
        Object rawUpsert = options.get("upsert");
        if (rawUpsert != null) {
            if (!(rawUpsert instanceof Boolean)) {
                throw new IllegalArgumentException("upsert must be a boolean");
            }
            result.upsert((Boolean) rawUpsert);
        }
        Object rawFilters = options.get("arrayFilters");
        if (rawFilters == null) {
            return result;
        }
        if (!(rawFilters instanceof List<?>)) {
            throw new IllegalArgumentException("arrayFilters must be an array");
        }
        List<Document> filters = new ArrayList<>();
        for (Object filter : (List<?>) rawFilters) {
            if (!(filter instanceof Document)) {
                throw new IllegalArgumentException("Each arrayFilters entry must be an object");
            }
            filters.add((Document) filter);
        }
        return result.arrayFilters(filters);
    }

    static Document documentForWrite(String docJson) {
        Document doc = Document.parse(docJson);
        convertMongoShellDates(doc);
        return doc;
    }

    private static boolean isUpdatePipelineJson(String updateJson) {
        return updateJson.trim().startsWith("[");
    }

    static List<Document> updatePipelineForWrite(String updateJson) {
        JsonElement parsed = JsonParser.parseString(updateJson);
        if (!parsed.isJsonArray()) {
            throw new IllegalArgumentException("Update pipeline must be an array");
        }
        JsonArray stages = parsed.getAsJsonArray();
        List<Document> pipeline = new ArrayList<>(stages.size());
        for (JsonElement stage : stages) {
            if (!stage.isJsonObject()) {
                // The Java driver pipeline overload accepts BSON stages, not scalar array entries.
                throw new IllegalArgumentException("Each update pipeline stage must be an object");
            }
            pipeline.add(documentForWrite(stage.toString()));
        }
        return pipeline;
    }

    private static Document replacementDocument(Document doc) {
        Document replacement = new Document(doc);
        replacement.remove("_id");
        return replacement;
    }

    static boolean isUpdateOperatorDocument(Document doc) {
        if (doc.isEmpty()) {
            return false;
        }
        for (String key : doc.keySet()) {
            if (!key.startsWith("$")) {
                return false;
            }
        }
        return true;
    }

    private static Object replaceDocument(JsonObject params) {
        MongoClient c = requireClient();
        String database = params.get("database").getAsString();
        String collection = params.get("collection").getAsString();
        String filterJson = params.get("filter_json").getAsString();
        String replacementJson = params.get("replacement_json").getAsString();
        String optionsJson = params.has("options_json") && !params.get("options_json").isJsonNull()
            ? params.get("options_json").getAsString()
            : null;

        var col = c.getDatabase(database).getCollection(collection);
        Document filter = documentForWrite(filterJson);
        Document replacement = documentForWrite(replacementJson);
        requireReplacementDocument(replacement);
        ReplaceOptions options = replaceOptionsForWrite(optionsJson);
        var result = col.replaceOne(filter, replacement, options);
        return Collections.singletonMap("modified_count", result.getModifiedCount());
    }

    private static Object bulkWrite(JsonObject params) {
        MongoClient c = requireClient();
        String database = params.get("database").getAsString();
        String collection = params.get("collection").getAsString();
        String operationsJson = params.get("operations_json").getAsString();
        String optionsJson = params.has("options_json") && !params.get("options_json").isJsonNull()
            ? params.get("options_json").getAsString()
            : null;

        var col = c.getDatabase(database).getCollection(collection);
        List<WriteModel<Document>> models = bulkWriteModelsForWrite(operationsJson);
        BulkWriteOptions options = bulkWriteOptionsForWrite(optionsJson);
        try {
            return bulkWriteCounts(col.bulkWrite(models, options));
        } catch (MongoBulkWriteException error) {
            // Report what did complete alongside the failures, as the native driver does.
            StringBuilder failures = new StringBuilder();
            for (BulkWriteError writeError : error.getWriteErrors()) {
                if (failures.length() > 0) {
                    failures.append("; ");
                }
                failures.append("operation ").append(writeError.getIndex() + 1).append(": ").append(writeError.getMessage());
            }
            Map<String, Object> completed = bulkWriteCounts(error.getWriteResult());
            throw new IllegalArgumentException(
                "bulkWrite " + (options.isOrdered() ? "stopped at " : "finished with failed ")
                    + failures + ". Completed: inserted " + completed.get("inserted_count")
                    + ", matched " + completed.get("matched_count") + ", modified " + completed.get("modified_count")
                    + ", deleted " + completed.get("deleted_count") + ", upserted " + completed.get("upserted_count"));
        }
    }

    private static Map<String, Object> bulkWriteCounts(BulkWriteResult result) {
        Map<String, Object> counts = new LinkedHashMap<>();
        counts.put("inserted_count", result.getInsertedCount());
        counts.put("matched_count", result.getMatchedCount());
        counts.put("modified_count", result.getModifiedCount());
        counts.put("deleted_count", result.getDeletedCount());
        counts.put("upserted_count", result.getUpserts().size());
        return counts;
    }

    /** The shell's `bulkWrite([...])` entries, each `{ <op>: { ... } }`, as driver write models. */
    static List<WriteModel<Document>> bulkWriteModelsForWrite(String operationsJson) {
        JsonElement parsed = JsonParser.parseString(operationsJson);
        if (!parsed.isJsonArray() || parsed.getAsJsonArray().isEmpty()) {
            throw new IllegalArgumentException("bulkWrite requires a non-empty array of operations");
        }
        List<WriteModel<Document>> models = new ArrayList<>();
        int position = 0;
        for (JsonElement entry : parsed.getAsJsonArray()) {
            position++;
            if (!entry.isJsonObject() || entry.getAsJsonObject().size() != 1) {
                throw new IllegalArgumentException("bulkWrite operation " + position + " must have exactly one operation key");
            }
            String kind = entry.getAsJsonObject().keySet().iterator().next();
            JsonElement rawSpec = entry.getAsJsonObject().get(kind);
            if (!rawSpec.isJsonObject()) {
                throw new IllegalArgumentException("bulkWrite operation " + position + " (" + kind + ") must be a document");
            }
            Document spec = documentForWrite(rawSpec.toString());
            models.add(bulkWriteModel(position, kind, spec));
        }
        return models;
    }

    private static WriteModel<Document> bulkWriteModel(int position, String kind, Document spec) {
        switch (kind) {
            case "insertOne":
                return new InsertOneModel<>(requireBulkField(position, kind, spec, "document"));
            case "updateOne":
            case "updateMany": {
                Document filter = requireBulkField(position, kind, spec, "filter");
                Object rawUpdate = spec.get("update");
                UpdateOptions options = new UpdateOptions();
                if (spec.containsKey("upsert")) {
                    options.upsert(requireBulkBoolean(position, kind, spec, "upsert"));
                }
                if (spec.get("arrayFilters") instanceof List<?> filters) {
                    List<Document> arrayFilters = new ArrayList<>();
                    for (Object filterEntry : filters) {
                        if (!(filterEntry instanceof Document)) {
                            throw new IllegalArgumentException("bulkWrite operation " + position + " arrayFilters entries must be documents");
                        }
                        arrayFilters.add((Document) filterEntry);
                    }
                    options.arrayFilters(arrayFilters);
                }
                if (rawUpdate instanceof List<?> stages) {
                    List<Document> pipeline = new ArrayList<>();
                    for (Object stage : stages) {
                        if (!(stage instanceof Document)) {
                            throw new IllegalArgumentException("bulkWrite operation " + position + " (" + kind + ") pipeline stages must be documents");
                        }
                        pipeline.add((Document) stage);
                    }
                    if (pipeline.isEmpty()) {
                        throw new IllegalArgumentException("bulkWrite operation " + position + " (" + kind + ") update pipeline must not be empty");
                    }
                    return kind.equals("updateOne") ? new UpdateOneModel<>(filter, pipeline, options) : new UpdateManyModel<>(filter, pipeline, options);
                }
                if (!(rawUpdate instanceof Document update)) {
                    throw new IllegalArgumentException("bulkWrite operation " + position + " (" + kind + ") requires an update document or pipeline");
                }
                requireBulkUpdateOperatorDocument(update);
                return kind.equals("updateOne") ? new UpdateOneModel<>(filter, update, options) : new UpdateManyModel<>(filter, update, options);
            }
            case "replaceOne": {
                Document replacement = requireBulkField(position, kind, spec, "replacement");
                requireReplacementDocument(replacement);
                ReplaceOptions options = new ReplaceOptions();
                if (spec.containsKey("upsert")) {
                    options.upsert(requireBulkBoolean(position, kind, spec, "upsert"));
                }
                return new ReplaceOneModel<>(requireBulkField(position, kind, spec, "filter"), replacement, options);
            }
            case "deleteOne":
                return new DeleteOneModel<>(requireBulkField(position, kind, spec, "filter"));
            case "deleteMany":
                return new DeleteManyModel<>(requireBulkField(position, kind, spec, "filter"));
            default:
                throw new IllegalArgumentException("bulkWrite operation " + position + " uses unsupported operation " + kind);
        }
    }

    private static Document requireBulkField(int position, String kind, Document spec, String field) {
        Object value = spec.get(field);
        if (!(value instanceof Document)) {
            throw new IllegalArgumentException("bulkWrite operation " + position + " (" + kind + ") requires a " + field + " document");
        }
        return (Document) value;
    }

    private static boolean requireBulkBoolean(int position, String kind, Document spec, String field) {
        Object value = spec.get(field);
        if (!(value instanceof Boolean)) {
            throw new IllegalArgumentException("bulkWrite operation " + position + " (" + kind + ") " + field + " must be a boolean");
        }
        return (Boolean) value;
    }

    static BulkWriteOptions bulkWriteOptionsForWrite(String optionsJson) {
        BulkWriteOptions result = new BulkWriteOptions();
        if (optionsJson == null || optionsJson.trim().isEmpty()) {
            return result;
        }
        Document options = Document.parse(optionsJson);
        for (String key : options.keySet()) {
            if (!"ordered".equals(key)) {
                throw new IllegalArgumentException("Unsupported bulkWrite option: " + key);
            }
        }
        Object ordered = options.get("ordered");
        if (ordered != null) {
            if (!(ordered instanceof Boolean)) {
                throw new IllegalArgumentException("ordered must be a boolean");
            }
            result.ordered((Boolean) ordered);
        }
        return result;
    }

    /** replaceOne swaps the whole document; update operators here mean updateOne was intended. */
    static void requireReplacementDocument(Document doc) {
        for (String key : doc.keySet()) {
            if (key.startsWith("$")) {
                throw new IllegalArgumentException(
                    "Replacement document must not contain update operators such as " + key);
            }
        }
    }

    static ReplaceOptions replaceOptionsForWrite(String optionsJson) {
        ReplaceOptions result = new ReplaceOptions();
        if (optionsJson == null || optionsJson.trim().isEmpty()) {
            return result;
        }
        Document options = Document.parse(optionsJson);
        for (String key : options.keySet()) {
            if (!"upsert".equals(key)) {
                throw new IllegalArgumentException("Unsupported replace option: " + key);
            }
        }
        Object rawUpsert = options.get("upsert");
        if (rawUpsert != null) {
            if (!(rawUpsert instanceof Boolean)) {
                throw new IllegalArgumentException("upsert must be a boolean");
            }
            result.upsert((Boolean) rawUpsert);
        }
        return result;
    }

    static void requireBulkUpdateOperatorDocument(Document doc) {
        if (!isUpdateOperatorDocument(doc)) {
            // updateOne/updateMany are shell-style bulk updates here; replacements stay on the
            // single-document save path so a broad filter cannot replace many documents by accident.
            throw new IllegalArgumentException("Bulk update requires update operators such as $set");
        }
    }

    private static Object deleteDocument(JsonObject params) {
        MongoClient c = requireClient();
        String database = params.get("database").getAsString();
        String collection = params.get("collection").getAsString();
        JsonElement id = params.get("id");
        var col = c.getDatabase(database).getCollection(collection);
        if (id instanceof JsonObject typedId) {
            if (typedId.size() != 1 || !(typedId.get("bsonDocument") instanceof JsonObject bsonDocument)
                || bsonDocument.keySet().stream().anyMatch(key -> key.startsWith("$"))) {
                throw new IllegalArgumentException("Expected a BSON document ID");
            }
            // Parse canonical Extended JSON without interpreting shell-like string values.
            Object value = Document.parse("{\"value\":" + bsonDocument + "}").get("value");
            var result = col.deleteOne(new Document("_id", new Document("$eq", value)));
            return Collections.singletonMap("deleted_count", result.getDeletedCount());
        }
        for (Object parsedId : parseIdCandidates(id.getAsString())) {
            var result = col.deleteOne(new Document("_id", parsedId));
            if (result.getDeletedCount() > 0) {
                return Collections.singletonMap("deleted_count", result.getDeletedCount());
            }
        }
        return Collections.singletonMap("deleted_count", 0L);
    }

    private static Object deleteDocuments(JsonObject params) {
        MongoClient c = requireClient();
        String database = params.get("database").getAsString();
        String collection = params.get("collection").getAsString();
        String filterJson = params.get("filter_json").getAsString();
        boolean many = params.get("many").getAsBoolean();

        var col = c.getDatabase(database).getCollection(collection);
        Document filter = documentForWrite(filterJson);
        // Shell deleteOne/deleteMany use a filter document, unlike the row-view
        // delete path which always targets a single _id.
        var result = many ? col.deleteMany(filter) : col.deleteOne(filter);
        return Collections.singletonMap("deleted_count", result.getDeletedCount());
    }

    private static Map<String, Object> bsonToJson(Document doc) {
        Map<String, Object> result = new LinkedHashMap<>();
        for (Map.Entry<String, Object> entry : doc.entrySet()) {
            result.put(entry.getKey(), convertDocumentFieldValue(entry.getKey(), entry.getValue()));
        }
        return result;
    }

    static Object convertDocumentFieldValue(String key, Object value) {
        if ("_id".equals(key) && value instanceof Long longValue) {
            return Collections.singletonMap("$numberLong", longValue.toString());
        }
        return convertValue(value);
    }

    static JsonObject bsonToExtendedJson(Document doc) {
        JsonObject relaxed = JsonParser.parseString(doc.toJson(EXTENDED_JSON_SETTINGS)).getAsJsonObject();
        return preserveUnsafeLongsForJsonClients(doc, relaxed).getAsJsonObject();
    }

    static JsonObject bsonToCanonicalExtendedJson(Document doc) {
        return JsonParser.parseString(doc.toJson(CANONICAL_JSON_SETTINGS)).getAsJsonObject();
    }

    private static JsonElement preserveUnsafeLongsForJsonClients(Object bsonValue, JsonElement relaxedValue) {
        if (
            bsonValue instanceof Long longValue &&
            (longValue < -JS_MAX_SAFE_INTEGER || longValue > JS_MAX_SAFE_INTEGER)
        ) {
            JsonObject wrapper = new JsonObject();
            wrapper.addProperty("$numberLong", longValue.toString());
            return wrapper;
        }
        if (bsonValue instanceof Document document && relaxedValue.isJsonObject()) {
            JsonObject object = relaxedValue.getAsJsonObject();
            for (Map.Entry<String, Object> entry : document.entrySet()) {
                if (object.has(entry.getKey())) {
                    object.add(
                        entry.getKey(),
                        preserveUnsafeLongsForJsonClients(entry.getValue(), object.get(entry.getKey()))
                    );
                }
            }
        } else if (bsonValue instanceof List<?> values && relaxedValue.isJsonArray()) {
            JsonArray array = relaxedValue.getAsJsonArray();
            for (int index = 0; index < Math.min(values.size(), array.size()); index++) {
                array.set(index, preserveUnsafeLongsForJsonClients(values.get(index), array.get(index)));
            }
        }
        return relaxedValue;
    }

    static Object convertValue(Object value) {
        if (value == null) {
            return null;
        }
        if (value instanceof ObjectId objectId) {
            return objectId.toHexString();
        }
        if (value instanceof Document document) {
            return bsonToJson(document);
        }
        if (value instanceof List<?> values) {
            List<Object> result = new ArrayList<>();
            for (Object item : values) {
                result.add(convertValue(item));
            }
            return result;
        }
        if (value instanceof java.util.Date date) {
            Instant instant = Instant.ofEpochMilli(date.getTime());
            return "ISODate(\"" + DATE_FORMAT.format(instant) + "\")";
        }
        if (value instanceof Long longValue) {
            return longValue < -JS_MAX_SAFE_INTEGER || longValue > JS_MAX_SAFE_INTEGER ? longValue.toString() : longValue;
        }
        if (value instanceof Boolean || value instanceof Integer || value instanceof Double || value instanceof String) {
            return value;
        }
        return value.toString();
    }

    @SuppressWarnings("unchecked")
    private static Object convertMongoShellDates(Object value) {
        if (value instanceof Document document) {
            for (String key : new ArrayList<>(document.keySet())) {
                document.put(key, convertMongoShellDates(document.get(key)));
            }
            return document;
        }
        if (value instanceof List<?> values) {
            List<Object> converted = (List<Object>) values;
            for (int i = 0; i < converted.size(); i++) {
                converted.set(i, convertMongoShellDates(converted.get(i)));
            }
            return converted;
        }
        if (value instanceof String text) {
            // Plain JSON strings must retain their BSON type; only explicit shell date syntax
            // is converted here. Extended JSON $date values are decoded by Document.parse.
            Date date = parseMongoShellDate(text);
            return date == null ? value : date;
        }
        return value;
    }

    static Date parseMongoShellDate(String value) {
        String trimmed = value.trim();
        String inner = null;
        if (trimmed.startsWith("ISODate(") && trimmed.endsWith(")")) {
            inner = trimmed.substring("ISODate(".length(), trimmed.length() - 1).trim();
        } else if (trimmed.startsWith("new Date(") && trimmed.endsWith(")")) {
            inner = trimmed.substring("new Date(".length(), trimmed.length() - 1).trim();
        }
        if (inner == null || inner.length() < 2) {
            return null;
        }
        char quote = inner.charAt(0);
        if ((quote != '"' && quote != '\'') || inner.charAt(inner.length() - 1) != quote) {
            return null;
        }
        try {
            Instant instant = Instant.parse(inner.substring(1, inner.length() - 1));
            return Date.from(instant);
        } catch (Exception e) {
            return null;
        }
    }

    private static Object dispatch(String method, JsonObject params) {
        return switch (method) {
            case AgentProtocol.METHOD_HANDSHAKE -> AgentProtocol.mongoLegacyHandshakeResult();
            case AgentProtocol.METHOD_CONNECT -> connect(params);
            case AgentProtocol.MONGO_METHOD_LIST_DATABASES -> listDatabases();
            case AgentProtocol.MONGO_METHOD_LIST_COLLECTIONS -> listCollections(params);
            case AgentProtocol.METHOD_LIST_INDEXES -> listIndexes(params);
            case AgentProtocol.MONGO_METHOD_FIND_DOCUMENTS -> findDocuments(params);
            case AgentProtocol.MONGO_METHOD_FIND_ONE -> findOne(params);
            case AgentProtocol.MONGO_METHOD_EXPLAIN_FIND -> explainFind(params);
            case AgentProtocol.MONGO_METHOD_AGGREGATE_DOCUMENTS -> aggregateDocuments(params);
            case AgentProtocol.MONGO_METHOD_FIND_DOCUMENTS_EXTENDED_JSON -> findDocumentsExtendedJson(params);
            case AgentProtocol.MONGO_METHOD_COUNT_DOCUMENTS -> countDocuments(params);
            case AgentProtocol.MONGO_METHOD_SERVER_VERSION -> serverVersion(params);
            case AgentProtocol.MONGO_METHOD_CREATE_INDEX -> createIndex(params);
            case AgentProtocol.MONGO_METHOD_CREATE_USER -> createUser(params);
            case AgentProtocol.MONGO_METHOD_DROP_INDEXES -> dropIndexes(params);
            case AgentProtocol.MONGO_METHOD_DROP_COLLECTION -> dropCollection(params);
            case AgentProtocol.MONGO_METHOD_CLONE_COLLECTION -> cloneCollection(params);
            case AgentProtocol.MONGO_METHOD_DROP_DATABASE -> dropDatabase(params);
            case AgentProtocol.MONGO_METHOD_INSERT_DOCUMENT -> insertDocument(params);
            case AgentProtocol.MONGO_METHOD_INSERT_DOCUMENTS -> insertDocuments(params);
            case AgentProtocol.MONGO_METHOD_START_FIND_CURSOR -> startFindCursor(params);
            case AgentProtocol.MONGO_METHOD_FETCH_FIND_CURSOR -> fetchFindCursor(params);
            case AgentProtocol.MONGO_METHOD_CLOSE_FIND_CURSOR -> closeFindCursor(params);
            case AgentProtocol.MONGO_METHOD_UPDATE_DOCUMENT -> updateDocument(params);
            case AgentProtocol.MONGO_METHOD_UPDATE_DOCUMENTS -> updateDocuments(params);
            case AgentProtocol.MONGO_METHOD_REPLACE_DOCUMENT -> replaceDocument(params);
            case AgentProtocol.MONGO_METHOD_BULK_WRITE -> bulkWrite(params);
            case AgentProtocol.MONGO_METHOD_RENAME_COLLECTION -> renameCollection(params);
            case AgentProtocol.MONGO_METHOD_DELETE_DOCUMENT -> deleteDocument(params);
            case AgentProtocol.MONGO_METHOD_DELETE_DOCUMENTS -> deleteDocuments(params);
            case AgentProtocol.MONGO_METHOD_RUN_COMMAND -> runCommand(params);
            case AgentProtocol.METHOD_DISCONNECT, AgentProtocol.METHOD_SHUTDOWN -> {
                closeFindCursors(LEGACY_FIND_CURSOR_IDS);
                closeLegacyClient();
                if (AgentProtocol.METHOD_SHUTDOWN.equals(method)) {
                    System.exit(0);
                }
                yield Collections.singletonMap("ok", true);
            }
            default -> throw new IllegalArgumentException("Unknown method: " + method);
        };
    }

    static AgentProtocol.HandshakeResult runtimeHandshakeResult() {
        return AgentProtocol.mongoLegacyMultiSessionHandshakeResult();
    }

    private static MongoClient requireClient() {
        MongoClient client = CURRENT_CLIENT.get();
        if (client == null) {
            client = legacyClient;
        }
        if (client == null) {
            throw new IllegalStateException("Not connected");
        }
        return client;
    }

    private static void closeLegacyClient() {
        if (legacyClient != null) {
            legacyClient.close();
            legacyClient = null;
        }
    }

    private static String coalesce(String value) {
        return value == null ? "" : value;
    }

    private static String defaultString(String value, String fallback) {
        return value == null ? fallback : value;
    }

    static String handleRequest(String line) {
        return handleRequest(line, null);
    }

    static String handleRequest(String line, MongoClient client) {
        if (client != null) {
            CURRENT_CLIENT.set(client);
            CURRENT_FIND_CURSOR_OWNER.set(LEGACY_FIND_CURSOR_IDS);
        }
        try {
            JsonObject req = JsonParser.parseString(line).getAsJsonObject();
            JsonElement id = req.get("id");
            String method = req.get("method").getAsString();
            JsonObject params = req.has("params") && req.get("params").isJsonObject()
                ? req.getAsJsonObject("params")
                : new JsonObject();

            JsonObject response = new JsonObject();
            response.addProperty("jsonrpc", "2.0");
            response.add("id", id);

            try {
                Object result = dispatch(method, params);
                response.add("result", GSON.toJsonTree(result));
            } catch (Exception e) {
                JsonObject error = new JsonObject();
                error.addProperty("code", -1);
                error.addProperty("message", e.getMessage() == null ? "Unknown error" : e.getMessage());
                response.add("error", error);
            }

            return GSON.toJson(response);
        } finally {
            if (client != null) {
                CURRENT_CLIENT.remove();
                CURRENT_FIND_CURSOR_OWNER.remove();
            }
        }
    }

    static String relaxedDisabledAlgorithms(String current) {
        if (current == null || current.isBlank()) {
            return "";
        }
        List<String> kept = new ArrayList<>();
        for (String rawPart : current.split(",")) {
            String part = rawPart.trim();
            if (!part.isEmpty() && !LEGACY_TLS_ALGORITHMS_TO_ALLOW.contains(part.toUpperCase(Locale.ROOT))) {
                kept.add(part);
            }
        }
        return String.join(", ", kept);
    }

    /** The disabled-list entries demoted into jdk.tls.legacyAlgorithms, in original casing. */
    static List<String> demotedLegacyAlgorithms(String current) {
        List<String> demoted = new ArrayList<>();
        if (current == null) {
            return demoted;
        }
        for (String rawPart : current.split(",")) {
            String part = rawPart.trim();
            if (!part.isEmpty() && LEGACY_TLS_ALGORITHMS_TO_DEMOTE.contains(part.toUpperCase(Locale.ROOT))) {
                demoted.add(part);
            }
        }
        return demoted;
    }

    // Mirrors DBeaver's launcher merge: jdk.tls.legacyAlgorithms keeps its existing
    // entries and only gains the demoted ones, so they remain documented as fallbacks.
    static String mergedLegacyAlgorithms(String current, List<String> additions) {
        List<String> merged = new ArrayList<>();
        if (current != null && !current.isBlank()) {
            for (String rawPart : current.split(",")) {
                String part = rawPart.trim();
                if (!part.isEmpty()) {
                    merged.add(part);
                }
            }
        }
        for (String addition : additions) {
            boolean present = false;
            for (String existing : merged) {
                if (existing.equalsIgnoreCase(addition)) {
                    present = true;
                    break;
                }
            }
            if (!present) {
                merged.add(addition);
            }
        }
        return String.join(", ", merged);
    }

    // Must run before JSSE first reads the policy, i.e. before the first TLS connection
    // of this process. JSSE caches jdk.tls.disabledAlgorithms when the sun.security.ssl
    // classes initialize, so the relaxation is process-wide once applied; it therefore
    // runs lazily and only for connections that explicitly request legacy TLS.
    static synchronized void relaxLegacyTlsPolicy() {
        String disabled = Security.getProperty(TLS_DISABLED_ALGORITHMS_KEY);
        String legacy = Security.getProperty(TLS_LEGACY_ALGORITHMS_KEY);
        String relaxed = relaxedDisabledAlgorithms(disabled);
        String merged = mergedLegacyAlgorithms(legacy, demotedLegacyAlgorithms(disabled));
        if (Objects.equals(disabled, relaxed) && Objects.equals(legacy, merged)) {
            return;
        }
        Security.setProperty(TLS_DISABLED_ALGORITHMS_KEY, relaxed);
        Security.setProperty(TLS_LEGACY_ALGORITHMS_KEY, merged);
        System.err.println("INFO: relaxed jdk.tls.disabledAlgorithms (TLSv1, TLSv1.1, TLS_RSA_*, "
            + "rsa_pkcs1_sha1) on request (tlsAllowLegacyProtocols); the legacy TLS policy "
            + "is process-wide for this agent");
    }

    public static void main(String[] args) throws Exception {
        System.out.println("{\"ready\":true}");
        System.out.flush();
        new RuntimeServer().run();
    }

    private static final class RuntimeServer {
        private final Map<String, Session> sessions = new ConcurrentHashMap<>();
        private final ExecutorService requests = Executors.newCachedThreadPool();
        private final Object outputLock = new Object();

        private void run() throws Exception {
            BufferedReader reader = new BufferedReader(new InputStreamReader(System.in));
            String line;
            while ((line = reader.readLine()) != null) {
                String request = line;
                requests.submit(() -> writeResponse(handleRuntimeRequest(request)));
            }
            closeAllSessions();
            requests.shutdownNow();
        }

        private String handleRuntimeRequest(String line) {
            JsonObject req = JsonParser.parseString(line).getAsJsonObject();
            JsonElement id = req.get("id");
            String method = req.get("method").getAsString();
            JsonObject params = req.has("params") && req.get("params").isJsonObject()
                ? req.getAsJsonObject("params")
                : new JsonObject();
            JsonObject response = new JsonObject();
            response.addProperty("jsonrpc", "2.0");
            response.add("id", id);
            try {
                Object result;
                if (AgentProtocol.METHOD_HANDSHAKE.equals(method)) {
                    result = runtimeHandshakeResult();
                } else if (AgentProtocol.METHOD_OPEN_SESSION.equals(method)) {
                    result = openSession(requiredSessionId(params), params);
                } else if (AgentProtocol.METHOD_CLOSE_SESSION.equals(method)) {
                    result = closeSession(requiredSessionId(params));
                } else if (AgentProtocol.METHOD_VALIDATE_SESSION.equals(method)) {
                    result = session(requiredSessionId(params)).validate(params);
                } else if (AgentProtocol.METHOD_CANCEL_SESSION.equals(method)) {
                    // The legacy synchronous MongoDB driver has no safe per-operation cancel API.
                    result = Collections.singletonMap("ok", true);
                } else if (AgentProtocol.METHOD_CONNECT.equals(method)) {
                    closeSession(LEGACY_SESSION_ID);
                    result = openSession(LEGACY_SESSION_ID, params);
                } else if (AgentProtocol.METHOD_DISCONNECT.equals(method)) {
                    result = closeSession(LEGACY_SESSION_ID);
                } else if (AgentProtocol.METHOD_SHUTDOWN.equals(method)) {
                    closeAllSessions();
                    result = Collections.singletonMap("ok", true);
                } else {
                    String sessionId = params.has("agentSessionId")
                        ? params.get("agentSessionId").getAsString()
                        : LEGACY_SESSION_ID;
                    result = session(sessionId).handle(method, params);
                }
                response.add("result", GSON.toJsonTree(result));
            } catch (Exception error) {
                JsonObject rpcError = new JsonObject();
                rpcError.addProperty("code", -1);
                rpcError.addProperty("message", error.getMessage() == null ? "Unknown error" : error.getMessage());
                response.add("error", rpcError);
            }
            return GSON.toJson(response);
        }

        private Object openSession(String sessionId, JsonObject params) {
            if (sessions.size() >= MAX_SESSIONS && !sessions.containsKey(sessionId)) {
                throw new IllegalStateException("Agent session limit reached: " + MAX_SESSIONS);
            }
            Session created = new Session(openClient(params));
            Session existing = sessions.putIfAbsent(sessionId, created);
            if (existing != null) {
                created.close();
                throw new IllegalStateException("Agent session already exists: " + sessionId);
            }
            return Collections.singletonMap("ok", true);
        }

        private Object closeSession(String sessionId) {
            Session removed = sessions.remove(sessionId);
            if (removed != null) {
                removed.close();
            }
            return Collections.singletonMap("ok", true);
        }

        private Session session(String sessionId) {
            Session session = sessions.get(sessionId);
            if (session == null) {
                throw new IllegalStateException("Agent session not found: " + sessionId);
            }
            return session;
        }

        private void closeAllSessions() {
            for (String sessionId : sessions.keySet()) {
                closeSession(sessionId);
            }
        }

        private static String requiredSessionId(JsonObject params) {
            if (!params.has("agentSessionId") || params.get("agentSessionId").getAsString().trim().isEmpty()) {
                throw new IllegalArgumentException("agentSessionId is required");
            }
            return params.get("agentSessionId").getAsString();
        }

        private void writeResponse(String response) {
            synchronized (outputLock) {
                System.out.println(response);
                System.out.flush();
            }
        }
    }

    private static final class Session {
        private final MongoClient client;
        private final Set<String> findCursorIds = ConcurrentHashMap.newKeySet();

        private Session(MongoClient client) {
            this.client = client;
        }

        private synchronized Object handle(String method, JsonObject params) {
            CURRENT_CLIENT.set(client);
            CURRENT_FIND_CURSOR_OWNER.set(findCursorIds);
            try {
                return dispatch(method, params);
            } finally {
                CURRENT_CLIENT.remove();
                CURRENT_FIND_CURSOR_OWNER.remove();
            }
        }

        private Object validate(JsonObject params) {
            JsonObject connection = params.has("connection") && params.get("connection").isJsonObject()
                ? params.getAsJsonObject("connection")
                : params;
            String database = defaultString(stringOrNull(connection, "database"), "admin");
            client.getDatabase(database).runCommand(new Document("ping", 1));
            return Collections.singletonMap("ok", true);
        }

        private synchronized void close() {
            closeFindCursors(findCursorIds);
            client.close();
        }
    }
}
