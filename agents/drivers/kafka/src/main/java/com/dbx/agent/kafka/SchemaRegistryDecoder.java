package com.dbx.agent.kafka;

import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParseException;
import com.google.gson.JsonParser;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLContext;
import javax.net.ssl.TrustManagerFactory;
import javax.net.ssl.X509TrustManager;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URLEncoder;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.GeneralSecurityException;
import java.security.KeyStore;
import java.security.cert.Certificate;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.time.Duration;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.function.Function;

/**
 * Renders Avro record values as JSON using schemas from a registry.
 *
 * <p>Two REST APIs are supported, chosen from the configured URL: Apicurio Registry's core API
 * ({@code .../apis/registry/v2} or {@code /v3}) and the Confluent-compatible API used by every
 * other URL, including Apicurio's {@code .../apis/ccompat/v7}. The schema ID is read from
 * Apicurio's record headers or from the payload prefix (a zero byte and a 4- or 8-byte ID).
 *
 * <p>Decoding is best effort. Records that cannot be decoded return {@code null} so that the
 * caller keeps showing the original payload.
 */
final class SchemaRegistryDecoder {
    static final String PROPERTY_PREFIX = "schema.registry.";
    static final String URL_PROPERTY = PROPERTY_PREFIX + "url";

    private static final String GLOBAL_ID_HEADER = "apicurio.value.globalId";
    private static final String CONTENT_ID_HEADER = "apicurio.value.contentId";
    private static final String GLOBAL_IDS = "globalIds";
    private static final String CONTENT_IDS = "contentIds";
    private static final int TIMEOUT_MS = 5_000;
    // Keeps one missing schema or an unreachable registry from delaying every record of a page.
    private static final long RETRY_AFTER_NS = Duration.ofSeconds(30).toNanos();
    private static final int MAX_CACHED_SCHEMAS = 1_000;
    private static final Gson GSON = new GsonBuilder().serializeNulls().disableHtmlEscaping().create();

    private final String baseUrl;
    private final boolean apicurioApi;
    private final boolean apicurioV2;
    private final SSLContext tls;
    private final boolean skipTlsVerify;
    private final Map<String, CachedSchema> schemas = new LinkedHashMap<>() {
        @Override
        protected boolean removeEldestEntry(Map.Entry<String, CachedSchema> eldest) {
            return size() > MAX_CACHED_SCHEMAS;
        }
    };
    private long unavailableSinceNs;
    private boolean unavailable;

    /** A null schema records a failed lookup. */
    private record CachedSchema(AvroJsonDecoder.Schema schema, long loadedNs) {}

    /** The registry answered, but the schema cannot be used. */
    private static final class RegistryException extends IOException {
        private static final long serialVersionUID = 1L;

        private RegistryException(String message) {
            super(message);
        }
    }

    private SchemaRegistryDecoder(String url, SSLContext tls, boolean skipTlsVerify) {
        this.baseUrl = url.replaceAll("/+$", "");
        this.apicurioV2 = baseUrl.endsWith("/apis/registry/v2");
        this.apicurioApi = apicurioV2 || baseUrl.endsWith("/apis/registry/v3");
        this.tls = tls;
        this.skipTlsVerify = skipTlsVerify;
    }

    /** Returns null when the connection has no schema registry. */
    static SchemaRegistryDecoder create(String url, String caCertPath, boolean skipTlsVerify) throws Exception {
        if (url == null || url.isBlank()) return null;
        URI uri = URI.create(url.trim());
        if (uri.getHost() == null || !("http".equals(uri.getScheme()) || "https".equals(uri.getScheme()))) {
            throw new IllegalArgumentException("Schema Registry URL must be an http or https URL");
        }
        SSLContext tls = "https".equals(uri.getScheme()) ? tlsContext(caCertPath, skipTlsVerify) : null;
        return new SchemaRegistryDecoder(url.trim(), tls, skipTlsVerify);
    }

    /** Uses the connection's TLS settings. The CA certificate extends the default trust store. */
    private static SSLContext tlsContext(String caCertPath, boolean skipTlsVerify)
            throws GeneralSecurityException, IOException {
        TrustManagerFactory trust;
        if (skipTlsVerify) {
            DbxInsecureTrustManagerFactory.ensureRegistered();
            trust = TrustManagerFactory.getInstance(DbxInsecureTrustManagerFactory.ALGORITHM);
        } else if (caCertPath != null && !caCertPath.isBlank()) {
            KeyStore store = KeyStore.getInstance(KeyStore.getDefaultType());
            store.load(null, null);
            int index = 0;
            TrustManagerFactory defaults = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
            defaults.init((KeyStore) null);
            for (X509Certificate issuer : ((X509TrustManager) defaults.getTrustManagers()[0]).getAcceptedIssuers()) {
                store.setCertificateEntry("ca-" + index++, issuer);
            }
            byte[] pem = Files.readAllBytes(Path.of(caCertPath));
            for (Certificate ca : CertificateFactory.getInstance("X.509").generateCertificates(new ByteArrayInputStream(pem))) {
                store.setCertificateEntry("ca-" + index++, ca);
            }
            trust = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
            trust.init(store);
        } else {
            return null;
        }
        SSLContext context = SSLContext.getInstance("TLS");
        context.init(null, trust.getTrustManagers(), null);
        return context;
    }

    /** Fails with a readable message when the registry cannot be used. */
    void testConnection() {
        try {
            JsonParser.parseString(get(apicurioApi ? "/system/info" : "/schemas/types"));
        } catch (IOException | JsonParseException e) {
            throw new IllegalStateException(
                "Schema Registry check failed for " + baseUrl + ": " + describe(e), e);
        }
    }

    /**
     * Decodes a record value.
     *
     * @param header returns the last header value for a name, or null
     * @return the value as JSON, or null if it was not decoded
     */
    String decode(byte[] value, Function<String, byte[]> header) {
        if (value == null || value.length == 0) return null;
        if (apicurioApi) {
            boolean hasHeaderId = false;
            for (String kind : List.of(GLOBAL_IDS, CONTENT_IDS)) {
                byte[] id = header.apply(kind.equals(GLOBAL_IDS) ? GLOBAL_ID_HEADER : CONTENT_ID_HEADER);
                if (id != null && id.length == Long.BYTES) {
                    hasHeaderId = true;
                    String json = decode(kind, ByteBuffer.wrap(id).getLong(), ByteBuffer.wrap(value));
                    if (json != null) return json;
                }
            }
            // With an ID header the value is plain Avro, so it must not be searched for an ID prefix.
            if (hasHeaderId) return null;
        }

        ByteBuffer payload = ByteBuffer.wrap(value);
        if (value.length < 1 + Integer.BYTES || payload.get() != 0) return null;
        long id = payload.getInt();
        // IDs start at 1, so four leading zero bytes mean Apicurio's 8-byte ID format.
        if (id == 0 && payload.remaining() >= Integer.BYTES) id = Integer.toUnsignedLong(payload.getInt());
        if (id <= 0) return null;
        if (!apicurioApi) return decode("", id, payload);

        // The payload does not say which kind of ID it holds. Apicurio's serializers default to
        // the global ID in 2.x and the content ID in 3.x, so try that first and then the other.
        String first = apicurioV2 ? GLOBAL_IDS : CONTENT_IDS;
        String json = decode(first, id, payload.duplicate());
        return json != null ? json : decode(first.equals(GLOBAL_IDS) ? CONTENT_IDS : GLOBAL_IDS, id, payload);
    }

    private String decode(String kind, long id, ByteBuffer payload) {
        AvroJsonDecoder.Schema schema = schema(kind, id);
        if (schema == null) return null;
        try {
            return GSON.toJson(AvroJsonDecoder.decode(schema, payload));
        } catch (RuntimeException e) {
            logger().debug("Could not decode a Kafka record with schema {} {}", kind, id, e);
            return null;
        }
    }

    private AvroJsonDecoder.Schema schema(String kind, long id) {
        String key = kind + "/" + id;
        long now = System.nanoTime();
        CachedSchema cached = schemas.get(key);
        if (cached != null && (cached.schema != null || now - cached.loadedNs < RETRY_AFTER_NS)) return cached.schema;
        if (unavailable && now - unavailableSinceNs < RETRY_AFTER_NS) return null;

        AvroJsonDecoder.Schema schema = null;
        try {
            schema = apicurioApi ? loadApicurio(kind, id) : loadConfluent(id);
            unavailable = false;
        } catch (RegistryException | RuntimeException e) {
            logger().warn("Could not load schema {} {} from the Schema Registry: {}", kind, id, describe(e));
        } catch (IOException e) {
            logger().warn("Schema Registry is unavailable: {}", describe(e));
            unavailable = true;
            unavailableSinceNs = System.nanoTime();
            return null;
        }
        schemas.put(key, new CachedSchema(schema, System.nanoTime()));
        return schema;
    }

    private AvroJsonDecoder.Schema loadApicurio(String kind, long id) throws IOException {
        Map<String, AvroJsonDecoder.Schema> names = new HashMap<>();
        String path = "/ids/" + kind + "/" + id;
        JsonElement schema = JsonParser.parseString(get(path));
        loadApicurioReferences(path, names, new HashSet<>());
        return AvroJsonDecoder.Schema.parse(schema, names);
    }

    private void loadApicurioReferences(String path, Map<String, AvroJsonDecoder.Schema> names, Set<String> seen)
            throws IOException {
        for (JsonElement element : JsonParser.parseString(get(path + "/references")).getAsJsonArray()) {
            JsonObject reference = element.getAsJsonObject();
            String group = reference.has("groupId") && !reference.get("groupId").isJsonNull()
                ? reference.get("groupId").getAsString() : "default";
            String version = "/groups/" + encode(group)
                + "/artifacts/" + encode(reference.get("artifactId").getAsString())
                + "/versions/" + encode(reference.get("version").getAsString());
            if (!seen.add(version)) continue;
            loadApicurioReferences(version, names, seen);
            AvroJsonDecoder.Schema.parse(JsonParser.parseString(get(apicurioV2 ? version : version + "/content")), names);
        }
    }

    private AvroJsonDecoder.Schema loadConfluent(long id) throws IOException {
        return parseConfluent(get("/schemas/ids/" + id), new HashMap<>(), new HashSet<>());
    }

    private AvroJsonDecoder.Schema parseConfluent(
        String response, Map<String, AvroJsonDecoder.Schema> names, Set<String> seen
    ) throws IOException {
        JsonObject body = JsonParser.parseString(response).getAsJsonObject();
        if (body.has("schemaType") && !"AVRO".equals(body.get("schemaType").getAsString())) {
            throw new RegistryException("only Avro schemas are supported, not " + body.get("schemaType").getAsString());
        }
        JsonArray references = body.has("references") && body.get("references").isJsonArray()
            ? body.getAsJsonArray("references") : new JsonArray();
        for (JsonElement element : references) {
            JsonObject reference = element.getAsJsonObject();
            String path = "/subjects/" + encode(reference.get("subject").getAsString())
                + "/versions/" + encode(reference.get("version").getAsString());
            if (seen.add(path)) parseConfluent(get(path), names, seen);
        }
        return AvroJsonDecoder.Schema.parse(JsonParser.parseString(body.get("schema").getAsString()), names);
    }

    // HttpURLConnection instead of HttpClient: the bundled JRE does not include java.net.http.
    private String get(String path) throws IOException {
        HttpURLConnection connection = (HttpURLConnection) URI.create(baseUrl + path).toURL().openConnection();
        if (tls != null && connection instanceof HttpsURLConnection https) {
            https.setSSLSocketFactory(tls.getSocketFactory());
            if (skipTlsVerify) https.setHostnameVerifier((host, session) -> true);
        }
        connection.setConnectTimeout(TIMEOUT_MS);
        connection.setReadTimeout(TIMEOUT_MS);
        connection.setRequestProperty("Accept", "application/json, application/vnd.schemaregistry.v1+json, */*;q=0.5");
        int status = connection.getResponseCode();
        if (status >= 500) throw new IOException("HTTP " + status + " for " + path);
        if (status != 200) throw new RegistryException("HTTP " + status + " for " + path);
        try (InputStream body = connection.getInputStream()) {
            return new String(body.readAllBytes(), StandardCharsets.UTF_8);
        }
    }

    private static String encode(String segment) {
        return URLEncoder.encode(segment, StandardCharsets.UTF_8).replace("+", "%20");
    }

    private static String describe(Exception e) {
        return e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
    }

    private static Logger logger() {
        return LoggerHolder.INSTANCE;
    }

    // Loaded lazily because KafkaAgent.main must configure slf4j-simple first.
    private static final class LoggerHolder {
        private static final Logger INSTANCE = LoggerFactory.getLogger(SchemaRegistryDecoder.class);
    }
}
