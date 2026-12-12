package com.dbx.agent.ograc;

import com.dbx.agent.ConnectParams;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.jar.JarEntry;
import java.util.jar.JarOutputStream;
import javax.tools.JavaCompiler;
import javax.tools.ToolProvider;
import org.junit.jupiter.api.Assertions;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/**
 * 验证 oGRAC 的厂商 JDBC 驱动确实由用户提供的 jar 加载。
 *
 * <p>DBX 不内置 oGRAC 的 JDBC 驱动（jar 只存在于 oGRAC 源码构建产物或官网发布包里），
 * 所以连接时必须通过 {@code jdbc_driver_paths} 把 jar 交给 Agent，Agent 再用
 * {@code URLClassLoader} 隔离加载 {@code org.opengauss.Driver}。本用例在测试期
 * 现场编译一个同名桩驱动并打成 jar，用它验证这条加载链路，避免因为环境里没有
 * 真实 oGRAC 驱动而无法回归。
 */
class OgracExternalDriverLoadingTest {
    /** 桩驱动在 connect 时抛出的标记，用来证明驱动确实被外部 jar 加载并调用到。 */
    private static final String STUB_MARKER = "ograc-stub-driver-loaded";

    private static final String STUB_DRIVER_SOURCE = """
        package org.opengauss;

        import java.sql.Connection;
        import java.sql.DriverPropertyInfo;
        import java.sql.SQLException;
        import java.sql.SQLFeatureNotSupportedException;
        import java.util.Properties;
        import java.util.logging.Logger;

        public class Driver implements java.sql.Driver {
            public static final String MARKER = "ograc-stub-driver-loaded";

            @Override
            public Connection connect(String url, Properties info) throws SQLException {
                if (!acceptsURL(url)) {
                    return null;
                }
                throw new SQLException(MARKER + "|database=" + info.getProperty("database"));
            }

            @Override
            public boolean acceptsURL(String url) {
                return url != null && url.startsWith("jdbc:oGRAC://");
            }

            @Override
            public DriverPropertyInfo[] getPropertyInfo(String url, Properties info) {
                return new DriverPropertyInfo[0];
            }

            @Override
            public int getMajorVersion() {
                return 1;
            }

            @Override
            public int getMinorVersion() {
                return 0;
            }

            @Override
            public boolean jdbcCompliant() {
                return false;
            }

            @Override
            public Logger getParentLogger() throws SQLFeatureNotSupportedException {
                throw new SQLFeatureNotSupportedException();
            }
        }
        """;

    @Test
    void loadsTheVendorDriverClassFromTheUserProvidedJar(@TempDir Path tempDir) throws Exception {
        Path jar = buildStubDriverJar(tempDir);

        ConnectParams params = new ConnectParams("127.0.0.1", 1611, "warehouse", "ograc", "secret", "", "", false);
        params.setJdbc_driver_class("org.opengauss.Driver");
        params.setJdbc_driver_paths(List.of(jar.toString()));

        RuntimeException failure = Assertions.assertThrows(
                RuntimeException.class,
                () -> new OgracAgent().testConnectionWithInfo(params));

        // 桩驱动被调用并收到 database 属性，说明 org.opengauss.Driver 来自用户
        // 提供的 jar，而不是 Agent 自带，同时证明库名没有拼进 URL。
        Assertions.assertTrue(
                failureChainContains(failure, STUB_MARKER + "|database=warehouse"),
                () -> "expected the external driver jar to receive database=warehouse, but got: " + failureChainText(failure));
        Assertions.assertFalse(
                failureChainContains(failure, "ClassNotFoundException"),
                () -> "external driver loading must not fail with ClassNotFoundException: " + failureChainText(failure));
    }

    @Test
    void failsWithClassNotFoundWhenNoVendorJarIsProvided(@TempDir Path tempDir) {
        ConnectParams params = new ConnectParams("127.0.0.1", 1611, "warehouse", "ograc", "secret", "", "", false);
        params.setJdbc_driver_class("org.opengauss.Driver");
        params.setJdbc_driver_paths(List.of());

        RuntimeException failure = Assertions.assertThrows(
                RuntimeException.class,
                () -> new OgracAgent().testConnectionWithInfo(params));

        // Agent 自带包里没有厂商驱动，所以前端必须强制用户选择 jar，否则一定会走到这里。
        Assertions.assertTrue(
                failureChainContains(failure, "ClassNotFoundException"),
                () -> "expected ClassNotFoundException without a vendor jar, but got: " + failureChainText(failure));
        Assertions.assertTrue(
                failureChainContains(failure, "org.opengauss.Driver"),
                () -> "expected the missing driver class to be named, but got: " + failureChainText(failure));
    }

    private static Path buildStubDriverJar(Path tempDir) throws Exception {
        Path sourceFile = tempDir.resolve("stub-src").resolve("org").resolve("opengauss").resolve("Driver.java");
        Files.createDirectories(sourceFile.getParent());
        Files.writeString(sourceFile, STUB_DRIVER_SOURCE, StandardCharsets.UTF_8);

        Path classesDir = tempDir.resolve("stub-classes");
        Files.createDirectories(classesDir);
        JavaCompiler compiler = ToolProvider.getSystemJavaCompiler();
        Assertions.assertNotNull(compiler, "the test must run on a JDK that ships javac");
        int exitCode = compiler.run(null, null, null, "-d", classesDir.toString(), sourceFile.toString());
        Assertions.assertEquals(0, exitCode, "failed to compile the stub vendor driver");

        Path classFile = classesDir.resolve("org").resolve("opengauss").resolve("Driver.class");
        // Agent 用 URLClassLoader 加载厂商 jar，Windows 下会一直占用该文件直到 JVM 退出，
        // 所以桩 jar 不能放在 @TempDir 里，否则 JUnit 清理临时目录时会失败。
        Path jarDir = Path.of("build", "tmp", "ograc-external-driver-test");
        Files.createDirectories(jarDir);
        Path jar = jarDir.resolve("ograc-stub-jdbc-" + System.nanoTime() + ".jar");
        try (JarOutputStream output = new JarOutputStream(Files.newOutputStream(jar))) {
            output.putNextEntry(new JarEntry("org/opengauss/Driver.class"));
            output.write(Files.readAllBytes(classFile));
            output.closeEntry();
        }
        return jar;
    }

    private static boolean failureChainContains(Throwable failure, String text) {
        return failureChainText(failure).contains(text);
    }

    private static String failureChainText(Throwable failure) {
        StringBuilder builder = new StringBuilder();
        for (Throwable current = failure; current != null; current = current.getCause()) {
            builder.append(current.getClass().getName()).append(": ").append(current.getMessage()).append(" | ");
        }
        return builder.toString();
    }
}
