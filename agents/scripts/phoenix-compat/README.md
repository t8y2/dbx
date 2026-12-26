# Phoenix 5.0 / HBase 2.0 compatibility build

This is a DBX compatibility rebuild, **not an Apache release**. It changes the
official Phoenix 5.0.0-HBase-2.0 source's Shade plugin from 2.4.3 to 3.0.0, then
changes the final client's logging dependencies and recompiles the Phoenix
reactor. It does not patch JVM class bytes after Shade or downgrade the DBX
Java runtime. Use the capability `jdbc.external-classpath-isolation-v1`, not
just a version check: DBX v0.6.85 shipped JDBC 0.1.59 without it. This change
sets both plugin versions to 0.1.60 because a manifest change suppresses the
release script's automatic bump. Recheck availability before publishing.

## Build and approve

Use Zulu JDK `1.8.0_512-b09` (`JAVA_HOME`), Python 3 and approximately 2 GiB of
temporary space for the build (allow additional space for cached inputs). Maven 3.9.9 and the source archive are acquired by the script
with pinned checksums. A fresh output directory is required:

```sh
python3 -m unittest discover -s agents/scripts/phoenix-compat -p 'test_*.py'
python3 agents/scripts/phoenix-compat/build.py build --work /absolute/new/build-directory
```

The private Maven repository is populated from `repository-lock.json`. Every
JAR/POM is SHA-256 pinned; the two version-range metadata documents are frozen.
Maven then runs **offline**, so a new transitive dependency or changed historical
range cannot silently enter the build. The lock is a complete observed build
repository, not a claim that every entry is minimally necessary. No Phoenix
main binary may appear in the lock; its published tests JAR is a build input.

`--repository-seed`, `--source-archive`, and `--maven-archive` may point at retained
verified inputs to avoid downloading them again. Inputs are copied, hash-checked
and never modified. Failed downloads never become approved repository files.

The build writes the archive, SHA-256 and candidate catalog metadata to
`dist/`. Review them along with the build provenance and runtime test results.
Any later change to published bytes requires a new release identity.

## What is actually shipped

The outer ZIP contains two runtime JARs. The rebuilt `phoenix-client` is a
fat JAR, not a thin wrapper. `build-provenance.json` records two views:

- `client_shade_inputs`: 193 coordinates reported by the **client** Shade
  execution, including Phoenix core, Flume, Pig and Spark 5.0.0-HBase-2.0,
  HBase client 2.0.0, Hadoop common 3.0.0, Guava 13.0.1, Commons Logging 1.2,
  Woodstox 5.0.3, stax2-api 3.1.4 and ZooKeeper 3.4.10 (relocated).
- `embedded_maven_components`: 171 Maven descriptors read back from the
  normalized client (64,449 classes). Not every input supplies metadata;
  Shade also relocates, filters and merges entries. Neither list alone is a
  complete class-to-origin map. The separate unrelocated `zookeeper-3.4.10.jar`
  is copied byte-for-byte from the lock, not resolved on the user's machine.

The original client included the [end-of-life Log4j 1.x](https://logging.apache.org/log4j/1.x/)
implementation. The client Shade exclusions remove `log4j:log4j:1.2.17` and
`org.slf4j:slf4j-log4j12:1.7.25`. Removing the reverse binding avoids a logging
loop. We pin `log4j-over-slf4j`, `slf4j-api` and `slf4j-nop` to 1.7.36 inside
the isolated client. Legacy API calls go to a no-op logger, not to configured
Log4j appenders. This deliberately loses those diagnostics. The SLF4J MIT
notice is in `licenses/slf4j/LICENSE.txt`.

Do not infer inclusion from the historical build lock or the earlier
`@ phoenix-pig` Shade log. That separate fat Pig output is not distributed.
The final `@ phoenix-client` log must exclude both old artifacts. The remaining
`org/apache/log4j` classes are compatibility stubs from the bridge. The build
and release checks hash all 67 logging classes in the final JAR, including the
binding. To review a changed fingerprint, compare against the three pinned
inputs after the same ASM 5.1 `RemappingClassAdapter` round trip (expanded
frames, no logging relocation). Hash sorted UTF-8 paths followed by a NUL and
the raw SHA-256 of each class as in `inspect_client`. Do not simply refresh
the constant when the check fails.

The [bridge](https://www.slf4j.org/legacy.html#log4j-over-slf4j) is not a full
Log4j implementation. Hadoop server appenders, YARN logging and ZooKeeper JMX
utilities can reference absent types such as `AsyncAppender`, `QuietWriter`
and `HierarchyDynamicMBean`. These are not supported runtime entry points.
The package is for JDBC only. Removing Log4j does not establish that all
historical dependencies are secure or that all HBase paths work.

For a Java 21 smoke check, unpack the two JARs and supply only those paths to
the built DBX JDBC plugin. Exercise `registerDrivers` both with
`org.apache.phoenix.jdbc.PhoenixDriver` and via SPI in fresh JVMs using
`-Xverify:all`. Check the selected loader's class origins, `acceptsURL`,
Hadoop `Configuration` XML loading, Phoenix `SQLParser`, a bridge log call and
`org.slf4j.helpers.NOPLoggerFactory`. This does not open a database connection.
Real query/reconnect validation remains a separate release prerequisite.

## Portable package

The package contains `compatibility.json`, one synthetic DBX bundle manifest,
the rebuilt Phoenix JAR, unchanged ZooKeeper 3.4.10, provenance and extracted
LICENSE/NOTICE files. `app.dbx.compat:phoenix-hbase-2.0:5.0.0-dbx.1` is an internal
bundle identity, not a Maven Central coordinate. It is installed without changing
the JDBC plugin. The backend validates the catalog hash and each JAR before
activating the bundle. Online and local-file installation consume identical bytes.

Canonicalization sorts ZIP entries and uses stored entries with a fixed 1980
timestamp (larger files, independent of zlib versions). It removes only the outer
Phoenix manifest's `Built-By`, `Build-Jdk`, `Created-By` and comments in Phoenix
`pom.properties`. The `mrapp-generated-classpath` file generated by Phoenix's
`generate-test-resources` phase contains the build machine's absolute Maven/JDK
paths; its dependency order is retained with locked Maven-relative paths. No
Phoenix source or packaged client class references that resource name. Every
class byte is compared before and after. Signed outer
JARs are rejected; signatures are never silently invalidated. Dependencies'
retained license and notice files are not rewritten. JVM verification and actual
connection tests are still required; metadata normalization is not a test suite.

`package --phoenix ... --zookeeper ... --output ...` packages an existing input
for review. That command is **not evidence of a fresh source build**.

## Release dependency and validation limits

Pull requests that change the build scripts or workflow verify the Linux build
and upload its candidate artifact. To publish, a maintainer runs
`Phoenix compatibility runtime` on upstream `main` with the default build-only
inputs. After reviewing the finished run's `phoenix-compatibility-runtime`
artifact, calculate the SHA-256 of the ZIP and compare it with `SHA256SUMS`
and `catalog-candidate.json`.

Run the same workflow on upstream `main` with `publish: true`, the reviewed
`build_run_id` and `approved_sha256`. The publication job verifies the run
and ZIP, then tags the build's source commit and uploads those same bytes. The
DBX application release remains the latest release.

Before enabling the client runtime, verify the published ZIP and JAR hashes
against the reviewed candidate and confirm that the published JDBC plugin
declares `jdbc.external-classpath-isolation-v1`. The client catalog can then
pin the published package.

The historical source build skips Phoenix's full test suite, checkstyle, RAT and
Javadoc. Its Java21 read/query/reconnect tests and DBX desktop verification are
separate. The locked javax.el version differs from the historical Apache binary,
and Shade changes SPI resource relocation. Do not promise arbitrary HBase APIs,
DDL/writes, Windows, or all Java21 functionality without their own tests.
