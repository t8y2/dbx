package app.dbx.jdbc.maven;

import com.sun.net.httpserver.SimpleFileServer;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;
import org.eclipse.aether.resolution.DependencyResolutionException;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class DbxMavenResolverTest {
    @TempDir Path home;

    @Test
    void absoluteRepositoryReusesLocalDriverAndItsRuntimeDependencies() throws Exception {
        Path repository = home.resolve("Maven 仓库");
        Path cache = home.resolve("maven-cache");
        Path driver = artifact(repository, "driver", """
            <dependencies>
              <dependency>
                <groupId>fixture</groupId><artifactId>codec</artifactId><version>1.0</version><scope>runtime</scope>
              </dependency>
              <dependency>
                <groupId>fixture</groupId><artifactId>tools</artifactId><version>1.0</version><scope>test</scope>
              </dependency>
            </dependencies>
            """);
        Path codec = artifact(repository, "codec", "");
        var result = resolve(repository, cache);
        assertEquals(List.of(driver, codec), result.artifacts().stream().map(a -> Path.of(a.file())).toList());
        assertTrue(result.artifacts().stream().allMatch(a -> a.size() > 0 && a.sha256().length() == 64));
        assertFalse(Files.exists(cache.resolve("fixture")));
    }

    @Test
    void localModeNeverFetchesMissingDependenciesFromPomRepositoriesOrAnOlderCache() throws Exception {
        Path repository = home.resolve("local");
        Path cache = home.resolve("maven-cache");
        Path fallback = home.resolve("fallback");
        artifact(cache, "codec", "");
        artifact(fallback, "codec", "");
        artifact(repository, "driver", """
            <repositories>
              <repository><id>fallback</id><url>%s</url></repository>
            </repositories>
            <dependencies>
              <dependency>
                <groupId>fixture</groupId><artifactId>codec</artifactId><version>1.0</version>
              </dependency>
            </dependencies>
            """.formatted(fallback.toUri()));
        assertThrows(DependencyResolutionException.class, () -> resolve(repository, cache));
        assertFalse(Files.exists(repository.resolve("fixture/codec")));
        assertFalse(Files.exists(cache.resolve("fixture/driver")));
    }

    @Test
    void missingLocalDirectoryIsNotCreatedOrReplacedByCachedContent() throws IOException {
        Path repository = home.resolve("missing");
        Path cache = home.resolve("maven-cache");
        artifact(cache, "driver", "");
        assertThrows(IllegalArgumentException.class, () -> resolve(repository, cache));
        assertFalse(Files.exists(repository));
    }

    @Test
    void localJarWithoutItsPomCannotSilentlyLoseRuntimeDependencies() throws Exception {
        Path repository = home.resolve("local");
        Path jar = artifact(repository, "driver", "");
        Files.delete(jar.resolveSibling("driver-1.0.pom"));
        assertThrows(DependencyResolutionException.class, () -> resolve(repository, home.resolve("maven-cache")));
    }

    @Test
    void singleHttpRepositoryDownloadsTheDriverIntoTheConfiguredCache() throws Exception {
        Path repository = home.resolve("remote");
        Path driver = artifact(repository, "driver", "");
        Path cache = home.resolve("maven-cache");
        var server = SimpleFileServer.createFileServer(
            new InetSocketAddress("127.0.0.1", 0), repository, SimpleFileServer.OutputLevel.NONE);
        server.start();
        try {
            String url = "http://127.0.0.1:" + server.getAddress().getPort() + "/";
            var result = DbxMavenResolver.resolve(new String[] {
                "resolve", "--coordinate", "fixture:driver:1.0", "--local-repo", cache.toString(), "--repo", url
            });
            Path cached = cache.resolve(repository.relativize(driver));
            assertEquals(List.of(cached), result.artifacts().stream().map(a -> Path.of(a.file())).toList());
            assertEquals(-1, Files.mismatch(driver, cached));
        } finally {
            server.stop(0);
        }
    }

    @Test
    void multipleRepositoriesResolveTheDriverAndItsRuntimeDependencyFromDifferentSources() throws Exception {
        Path primary = home.resolve("primary");
        Path secondary = home.resolve("secondary");
        Path cache = home.resolve("maven-cache");
        Path driver = artifact(primary, "driver", """
            <dependencies>
              <dependency>
                <groupId>fixture</groupId><artifactId>codec</artifactId><version>1.0</version><scope>runtime</scope>
              </dependency>
            </dependencies>
            """);
        Path codec = artifact(secondary, "codec", "");
        var result = DbxMavenResolver.resolve(new String[] {
            "resolve", "--coordinate", "fixture:driver:1.0", "--local-repo", cache.toString(),
            "--repo", primary.toUri().toString(), "--repo", secondary.toUri().toString()
        });
        assertEquals(
            List.of(cache.resolve(primary.relativize(driver)), cache.resolve(secondary.relativize(codec))),
            result.artifacts().stream().map(a -> Path.of(a.file())).toList());
    }

    private DbxMavenResolver.ResolveResult resolve(Path repository, Path cache) throws Exception {
        return DbxMavenResolver.resolve(new String[] {
            "resolve", "--coordinate", "fixture:driver:1.0", "--local-repo", cache.toString(), "--repo", repository.toString()
        });
    }

    private static Path artifact(Path repository, String name, String extra) throws IOException {
        Path directory = Files.createDirectories(repository.resolve("fixture").resolve(name).resolve("1.0"));
        String base = name + "-1.0";
        Files.writeString(directory.resolve(base + ".pom"), """
            <project>
              <modelVersion>4.0.0</modelVersion>
              <groupId>fixture</groupId><artifactId>%s</artifactId><version>1.0</version>
              %s
            </project>
            """.formatted(name, extra));
        Path jar = directory.resolve(base + ".jar");
        try (ZipOutputStream zip = new ZipOutputStream(Files.newOutputStream(jar))) {
            zip.putNextEntry(new ZipEntry("fixture.txt"));
            zip.write(1);
            zip.closeEntry();
        }
        // 本地 Maven 的仓库来源名称通常和 DBX 生成的 repo-0 不同。
        Files.writeString(directory.resolve("_remote.repositories"), base + ".pom>central=\n" + base + ".jar>central=\n");
        return jar;
    }
}
