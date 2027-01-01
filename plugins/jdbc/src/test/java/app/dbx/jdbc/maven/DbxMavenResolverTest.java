package app.dbx.jdbc.maven;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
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
