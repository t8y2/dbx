package com.dbx.agent.dameng;

import java.io.IOException;
import java.io.InputStream;
import java.net.URL;
import java.net.URLClassLoader;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.sql.Driver;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;

final class DamengDriverLoader {
    private static final Map<String, LoadedDriver> EXTERNAL = new HashMap<>();

    private DamengDriverLoader() {
    }

    static synchronized LoadedDriver loadExternal(List<String> driverPaths, String driverClass) throws Exception {
        if (driverPaths == null || driverPaths.isEmpty()) {
            throw new IllegalArgumentException("Custom Dameng driver profile requires at least one JDBC JAR path");
        }
        List<URL> urls = new ArrayList<>();
        List<String> identities = new ArrayList<>();
        for (String driverPath : driverPaths) {
            Path path = Path.of(driverPath).toAbsolutePath().normalize();
            if (!Files.isRegularFile(path)) {
                throw new IOException("Custom Dameng JDBC JAR does not exist: " + path);
            }
            path = path.toRealPath();
            identities.add(path + ":" + sha256(path));
            urls.add(path.toUri().toURL());
        }
        String effectiveDriverClass = driverClass == null || driverClass.isBlank()
            ? "dm.jdbc.driver.DmDriver"
            : driverClass.trim();
        String identity = effectiveDriverClass + "|" + String.join("|", identities);
        LoadedDriver cached = EXTERNAL.get(identity);
        if (cached != null) {
            return cached;
        }

        URLClassLoader classLoader = new URLClassLoader(
            urls.toArray(new URL[0]),
            ClassLoader.getPlatformClassLoader()
        );
        try {
            Driver driver = (Driver) Class.forName(effectiveDriverClass, true, classLoader)
                .getDeclaredConstructor()
                .newInstance();
            LoadedDriver loaded = new LoadedDriver(identity, driver, classLoader);
            EXTERNAL.put(identity, loaded);
            return loaded;
        } catch (Exception error) {
            closeAfterFailure(classLoader, error);
            throw error;
        } catch (LinkageError error) {
            closeAfterFailure(classLoader, error);
            throw error;
        }
    }

    private static String sha256(Path path) throws Exception {
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        try (InputStream input = Files.newInputStream(path)) {
            byte[] buffer = new byte[8192];
            int read;
            while ((read = input.read(buffer)) >= 0) {
                if (read > 0) {
                    digest.update(buffer, 0, read);
                }
            }
        }
        return HexFormat.of().formatHex(digest.digest());
    }

    private static void closeAfterFailure(URLClassLoader classLoader, Throwable error) {
        try {
            classLoader.close();
        } catch (IOException closeError) {
            error.addSuppressed(closeError);
        }
    }

    record LoadedDriver(String identity, Driver driver, URLClassLoader classLoader) {
    }
}
