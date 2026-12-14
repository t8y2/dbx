package com.dbx.agent.db2;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.io.OutputStream;
import java.lang.reflect.Field;
import java.lang.reflect.InvocationHandler;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.security.KeyStore;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.stream.Stream;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * Covers the staging-file handling in {@code materializeStore}.
 *
 * <p>{@code createTempFile} hands out a new random name per call, so a staging
 * file that survives a failed write is never reused and would accumulate one
 * entry per failure. That is the only part of the store directory that grows
 * without a natural bound, because the finished {@code .p12} is named after the
 * content hash and is therefore reused.
 */
class Db2SslStoreStagingTest {

    private static final String SELF_SIGNED_CERT = """
        -----BEGIN CERTIFICATE-----
        MIICwzCCAaugAwIBAgIIH4hAcf1Pu6YwDQYJKoZIhvcNAQEMBQAwEDEOMAwGA1UE
        AxMFcHJvYmUwHhcNMjYxMjE0MDIwNDE1WhcNMjYxMjE1MDIwNDE1WjAQMQ4wDAYD
        VQQDEwVwcm9iZTCCASIwDQYJKoZIhvcNAQEBBQADggEPADCCAQoCggEBALjiwhpZ
        ApGNU/jTSFsRr8WUxqioFKmFGjtfOi0j4PmTKHCczyMPHVVYMSeNZN7EMYum7bzk
        8DH+WiSq2Qt7tQjDOEkSWuBLuMDyDc3EVvGvtEb+wfspyxIENJyS0JVJrLl99MXj
        /ERcCVnvIbEFdSGSE6LuDJq7q3wXemHlyp1S27HHW35R9LbXBIuqBS8v6uhOW/qB
        3i/HM0SQelT8c79b8yOGvoFx6l1HMYc3DeyDlHaGRYz2qr3/MhS+HAuF8HWt9wsP
        0yzQr+mBSNzd+GYRO1vgWpis/OfYNMTjPnDzCaXg18Vk0a6Az75gWCqDSkvBSjXA
        n85dsXMfunUDFZECAwEAAaMhMB8wHQYDVR0OBBYEFGsnRu2AG4aN8eDc1KeNqGBc
        IGuHMA0GCSqGSIb3DQEBDAUAA4IBAQCYRyz3oircGC4NqnwLKTFbYTSYTh4DHx6X
        mY6x9omrkUgYTCgxvjhlUEuRtkbkvaDwnq74XSPADYwe0lbBJweTEOojCTMAOt6q
        Fq1CyvScQaASXDL404rh1Z9Ljmt/tnBBstD9l8z0nlF1lwXqwbcQRtHS/OKRm6oY
        FguNzrSKvkmOFzxvqdRUX9l4AhoUpi+jFG7P4d7t04svdFG/xFKyx19pHkMunLL8
        OGat9SBUtJHTqY86udiueVhQAYKV3WQiQzvvjzUHyO0NekuihtV/P+gJcGaGMMV1
        SvzzU8D6QQXq17G2/qxSQh8nTuvaHu9yP7OBJasgrXwHLgkm8VOS
        -----END CERTIFICATE-----
        """;

    @TempDir
    Path tempDir;

    private String previousTmpDir;

    @AfterEach
    void restoreTmpDir() throws Exception {
        if (previousTmpDir != null) {
            System.setProperty("java.io.tmpdir", previousTmpDir);
            previousTmpDir = null;
        }
        // expireStaleStores runs once per process; rearm it so the next test
        // observes a fresh sweep instead of inheriting this one's flag.
        resetExpiryFlag();
    }

    /** Clears the one-shot guard so each test can exercise the sweep. */
    private static void resetExpiryFlag() throws Exception {
        Field field = Db2Agent.class.getDeclaredField("STORES_EXPIRED");
        field.setAccessible(true);
        ((AtomicBoolean) field.get(null)).set(false);
    }

    @Test
    void stagingFileIsRemovedWhenTheFinalMoveFails() throws Exception {
        Path pem = writePem();
        Path storeDir = isolateTempDir();

        // Make the final move fail: the destination is an existing *directory*,
        // so REPLACE_EXISTING cannot overwrite it. The staging file has already
        // been written and closed by the time the move runs.
        Path digest = storeDir.resolve("trust-" + sha256Hex(Files.readAllBytes(pem)) + ".p12");
        Files.createDirectories(storeDir);
        Files.createDirectories(digest);

        Throwable error = assertThrows(Throwable.class, () -> invokeMaterializeStore(pem, null, "trust"));
        assertTrue(String.valueOf(error.getMessage()).contains("Failed to build trust store"),
            "expected the store build to fail, got: " + error.getMessage());

        assertEquals(List.of(), stagingFiles(storeDir),
            "a failed move must not leave a staging file behind");
    }

    @Test
    void stagingFileIsGoneAfterASuccessfulWrite() throws Exception {
        Path pem = writePem();
        Path storeDir = isolateTempDir();

        Object storeFile = invokeMaterializeStore(pem, null, "trust");
        Path written = Path.of((String) reflect(storeFile, "location"));

        assertTrue(Files.exists(written), "the finished store must exist");
        assertTrue(written.getFileName().toString().endsWith(".p12"));
        assertEquals(List.of(), stagingFiles(storeDir),
            "a successful move must not leave the staging file behind");
    }

    @Test
    void repeatedFailuresDoNotAccumulateStagingFiles() throws Exception {
        Path pem = writePem();
        Path storeDir = isolateTempDir();

        Path digest = storeDir.resolve("trust-" + sha256Hex(Files.readAllBytes(pem)) + ".p12");
        Files.createDirectories(storeDir);
        Files.createDirectories(digest);

        for (int attempt = 0; attempt < 5; attempt++) {
            assertThrows(Throwable.class, () -> invokeMaterializeStore(pem, null, "trust"));
        }

        assertEquals(List.of(), stagingFiles(storeDir),
            "each attempt picks a random staging name, so any survivor would accumulate");
    }

    @Test
    void staleStoresAreRemovedAndFreshOnesSurvive() throws Exception {
        Path pem = writePem();
        Path storeDir = isolateTempDir();
        Files.createDirectories(storeDir);

        // A store last used well outside the retention window.
        Path stale = storeDir.resolve("key-deadbeef.p12");
        Files.writeString(stale, "old");
        Files.setLastModifiedTime(stale, FileTime.from(Instant.now().minus(Duration.ofDays(30))));

        // A staging file abandoned by a crash, also old.
        Path staleTmp = storeDir.resolve("key-abandoned.tmp");
        Files.writeString(staleTmp, "old");
        Files.setLastModifiedTime(staleTmp, FileTime.from(Instant.now().minus(Duration.ofDays(30))));

        // A recently used store must survive.
        Path fresh = storeDir.resolve("trust-cafebabe.p12");
        Files.writeString(fresh, "new");

        // An unrelated file must never be touched, even when old.
        Path unrelated = storeDir.resolve("keep-me.txt");
        Files.writeString(unrelated, "keep");
        Files.setLastModifiedTime(unrelated, FileTime.from(Instant.now().minus(Duration.ofDays(30))));

        invokeMaterializeStore(pem, null, "trust");

        assertFalse(Files.exists(stale), "a store unused for 30 days should be removed");
        assertFalse(Files.exists(staleTmp), "an abandoned staging file should be removed");
        assertTrue(Files.exists(fresh), "a recently used store must survive");
        assertTrue(Files.exists(unrelated), "files this driver did not create must be left alone");
    }

    @Test
    void reuseRefreshesTheFileSoItIsNotExpired() throws Exception {
        Path pem = writePem();
        Path storeDir = isolateTempDir();

        // First use writes the store.
        Object first = invokeMaterializeStore(pem, null, "trust");
        Path store = Path.of((String) reflect(first, "location"));

        // Age it, as if this certificate sat unused for a long time.
        Files.setLastModifiedTime(store, FileTime.from(Instant.now().minus(Duration.ofDays(30))));

        // A later connection with the same certificate rewrites the same file.
        invokeMaterializeStore(pem, null, "trust");
        long age = System.currentTimeMillis() - Files.getLastModifiedTime(store).toMillis();

        assertTrue(age < Duration.ofMinutes(1).toMillis(),
            "reusing a store must refresh its timestamp so it does not expire while in use");
    }

    /**
     * The sweep must keep stores inside the retention window, however many times
     * it runs.
     *
     * <p>This is the concern behind a long-running agent: the process stays up for
     * weeks and sweeps repeatedly, so a store that is used every few days must not
     * age out between uses.
     *
     * <p>The stores here carry digests the certificate does not produce, so
     * {@code materializeStore} cannot rewrite them and the assertion sees the
     * sweep's own decision rather than a fresh copy. Each sweep is paired with a
     * 30-day-old store, which proves the sweep actually ran.
     */
    @Test
    void storesInsideTheRetentionWindowSurviveEverySweep() throws Exception {
        Path pem = writePem();
        Path storeDir = isolateTempDir();
        Files.createDirectories(storeDir);

        // Just inside the 7-day window, so it must never be collected.
        Path recent = storeDir.resolve("trust-recent0000.p12");
        Files.writeString(recent, "recent");
        Files.setLastModifiedTime(recent, FileTime.from(Instant.now().minus(Duration.ofDays(6))));

        for (int sweep = 1; sweep <= 10; sweep++) {
            Path abandoned = storeDir.resolve("trust-abandoned" + sweep + ".p12");
            Files.writeString(abandoned, "old");
            Files.setLastModifiedTime(abandoned, FileTime.from(Instant.now().minus(Duration.ofDays(30))));

            resetExpiryFlag();
            invokeMaterializeStore(pem, null, "trust");

            assertFalse(Files.exists(abandoned),
                "sweep " + sweep + " should have removed a 30-day-old store, "
                    + "otherwise this test says nothing about the one in the window");
            assertTrue(Files.exists(recent),
                "sweep " + sweep + " must keep a store that is still inside the retention window");
        }
    }

    /**
     * Pins the boundary itself: six days is kept, eight days is dropped.
     *
     * <p>Without this the retention window could be changed to any value and the
     * suite would still pass, because every other test uses either "moments ago"
     * or "a month ago".
     */
    @Test
    void theRetentionBoundaryIsSevenDays() throws Exception {
        Path pem = writePem();
        Path storeDir = isolateTempDir();
        Files.createDirectories(storeDir);

        Path inside = storeDir.resolve("trust-inside.p12");
        Files.writeString(inside, "inside");
        Files.setLastModifiedTime(inside, FileTime.from(Instant.now().minus(Duration.ofDays(6))));

        Path outside = storeDir.resolve("trust-outside.p12");
        Files.writeString(outside, "outside");
        Files.setLastModifiedTime(outside, FileTime.from(Instant.now().minus(Duration.ofDays(8))));

        invokeMaterializeStore(pem, null, "trust");

        assertTrue(Files.exists(inside), "6 days is inside the 7-day window and must be kept");
        assertFalse(Files.exists(outside), "8 days is outside the 7-day window and must be removed");
    }

    /**
     * The sweep is armed once per process, so an agent that has been up for weeks
     * does not keep rescanning the directory on every connection.
     *
     * <p>Worth pinning because the guard is what keeps a long-lived process from
     * touching the shared temp directory repeatedly, and because it makes the
     * expiry predictable: exactly one pass, at the first SSL store lookup.
     */
    @Test
    void theSweepRunsOnlyOncePerProcess() throws Exception {
        Path pem = writePem();
        Path storeDir = isolateTempDir();
        Files.createDirectories(storeDir);

        Path firstStale = storeDir.resolve("key-first.p12");
        Files.writeString(firstStale, "old");
        Files.setLastModifiedTime(firstStale, FileTime.from(Instant.now().minus(Duration.ofDays(30))));

        // The first lookup sweeps and removes what is already stale.
        invokeMaterializeStore(pem, null, "trust");
        assertFalse(Files.exists(firstStale), "the first sweep should remove a 30-day-old store");

        Path secondStale = storeDir.resolve("key-second.p12");
        Files.writeString(secondStale, "old");
        Files.setLastModifiedTime(secondStale, FileTime.from(Instant.now().minus(Duration.ofDays(30))));

        // Later lookups in the same process do not sweep again.
        invokeMaterializeStore(pem, null, "trust");
        assertTrue(Files.exists(secondStale),
            "the sweep is armed once per process, so a later connection must not scan again");
    }

    private static String sha256Hex(byte[] bytes) throws Exception {
        byte[] digest = java.security.MessageDigest.getInstance("SHA-256").digest(bytes);
        return java.util.HexFormat.of().formatHex(digest);
    }

    private Path writePem() throws Exception {
        Path pem = tempDir.resolve("ca.pem");
        Files.writeString(pem, SELF_SIGNED_CERT, StandardCharsets.ISO_8859_1);
        return pem;
    }

    /** Points {@code java.io.tmpdir} at a scratch directory so the store lands there. */
    private Path isolateTempDir() throws Exception {
        previousTmpDir = System.getProperty("java.io.tmpdir");
        System.setProperty("java.io.tmpdir", tempDir.toString());
        return tempDir.resolve("dbx-db2-ssl");
    }

    private static List<String> stagingFiles(Path storeDir) throws Exception {
        if (!Files.isDirectory(storeDir)) {
            return List.of();
        }
        try (Stream<Path> entries = Files.list(storeDir)) {
            return entries
                .map(path -> path.getFileName().toString())
                .filter(name -> name.endsWith(".tmp"))
                .sorted()
                .toList();
        }
    }

    /** Calls the private static {@code materializeStore} and returns its StoreFile record. */
    private static Object invokeMaterializeStore(Path primary, Path key, String role) throws Exception {
        Method method = Db2Agent.class.getDeclaredMethod(
            "materializeStore", String.class, String.class, String.class);
        method.setAccessible(true);
        try {
            return method.invoke(null, primary.toString(), key == null ? null : key.toString(), role);
        } catch (java.lang.reflect.InvocationTargetException e) {
            Throwable cause = e.getCause();
            if (cause instanceof Exception checked) {
                throw checked;
            }
            throw e;
        }
    }

    private static Object reflect(Object target, String accessor) throws Exception {
        Method method = target.getClass().getDeclaredMethod(accessor);
        method.setAccessible(true);
        return method.invoke(target);
    }
}
