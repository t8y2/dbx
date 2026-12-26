import importlib.util
import io
from pathlib import Path
import tarfile
import tempfile
import unittest
from unittest.mock import patch
import zipfile

spec = importlib.util.spec_from_file_location("compat_build", Path(__file__).with_name("build.py"))
build = importlib.util.module_from_spec(spec)
spec.loader.exec_module(build)


class CompatibilityBuildTests(unittest.TestCase):
    def test_source_patch_rejects_changed_or_already_patched_source(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            pom = root / "pom.xml"
            original = "<artifactId>maven-shade-plugin</artifactId>\n          <version>2.4.3</version>"
            pom.write_text(original)
            build.patch_source(root)
            self.assertIn("3.0.0", pom.read_text())
            with self.assertRaises(ValueError):
                build.patch_source(root)
            pom.write_text(original + original)
            with self.assertRaises(ValueError):
                build.patch_source(root)

    def test_normalization_preserves_classes_and_removes_only_approved_metadata(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            outputs = []
            for index, user in enumerate(["alice", "bob"]):
                source, output = root / f"input{index}.jar", root / f"out{index}.jar"
                entries = {"A.class": b"not-real-bytecode-but-must-not-change", "META-INF/MANIFEST.MF": f"Manifest-Version: 1.0\nBuilt-By: {user}\nImplementation-Version: 5.0\n\n".encode(), "META-INF/maven/org.apache.phoenix/core/pom.properties": f"#time {index}\nversion=5.0\n".encode(), "META-INF/NOTICE": b"notice", "resource": b"exact"}
                with zipfile.ZipFile(source, "w") as archive:
                    for name in list(entries)[::1 if index else -1]:
                        archive.writestr(name, entries[name])
                result = build.normalize_jar(source, output)
                outputs.append(output.read_bytes())
                self.assertTrue(result["class_bytes_preserved"])
                with zipfile.ZipFile(output) as normalized:
                    self.assertEqual(normalized.read("resource"), b"exact")
                    self.assertEqual(normalized.read("META-INF/NOTICE"), b"notice")
                    self.assertIn(b"Implementation-Version: 5.0", normalized.read("META-INF/MANIFEST.MF"))
            self.assertEqual(*outputs)

    def test_normalization_refuses_signed_jars(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "signed.jar"
            with zipfile.ZipFile(source, "w") as archive:
                archive.writestr("META-INF/VENDOR.SF", "signature")
            with self.assertRaisesRegex(ValueError, "signed"):
                build.normalize_jar(source, Path(directory) / "out.jar")

    def test_archive_extraction_rejects_links_and_traversal(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for index, (name, member_type) in enumerate([("../outside", tarfile.REGTYPE), ("root/link", tarfile.SYMTYPE)]):
                archive = root / f"source{index}.tar.gz"
                with tarfile.open(archive, "w:gz") as output:
                    member = tarfile.TarInfo(name)
                    member.type = member_type
                    member.linkname = "/etc/passwd"
                    output.addfile(member, io.BytesIO())
                with self.assertRaises(ValueError):
                    build.extract_source(archive, root / "target")
            self.assertFalse((root / "target").exists())

    def test_corrupt_seed_does_not_become_verified_input(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source, destination = root / "bad.jar", root / "repo/file.jar"
            source.write_bytes(b"tampered")
            with self.assertRaisesRegex(ValueError, "Checksum"):
                build.acquire("https://repo.maven.apache.org/maven2/example.jar", destination, "0" * 64, seed=source)
            self.assertFalse(destination.exists())

    def test_repository_lock_excludes_phoenix_main_binary_and_pins_metadata(self):
        lock = build.load_lock()
        self.assertGreater(len(lock["artifacts"]), 0)
        for entry in lock["artifacts"]:
            self.assertEqual(len(entry["sha256"]), 64)
            self.assertGreater(entry["size"], 0)
        self.assertEqual(len(lock["metadata"]), 2)
        self.assertTrue(any("3.0.1-b12" in x["content"] for x in lock["metadata"]))

    def test_logging_patch_and_client_execution_are_scoped(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            pom = root / "phoenix-client/pom.xml"
            pom.parent.mkdir()
            pom.write_text("                  <exclude>xom:xom</exclude>\n  <dependencies>\n    <!-- Depend on all other internal projects -->")
            build.patch_client(root)
            for coordinate in ("log4j:log4j", "org.slf4j:slf4j-log4j12"):
                self.assertIn(f"<exclude>{coordinate}</exclude>", pom.read_text())
            with self.assertRaises(ValueError):
                build.patch_client(root)
            log = root / "build.log"
            old = "[INFO] Including log4j:log4j:jar:1.2.17 in the shaded jar.\n"
            marker = "[INFO] --- shade:3.0.0:shade (default) @ phoenix-client ---\n"
            entries = "".join(f"[INFO] Including org.slf4j:{name}:jar:1.7.36 in the shaded jar.\n"
                              for name in ("slf4j-api", "slf4j-nop", "log4j-over-slf4j"))
            log.write_text(old + marker + entries)
            self.assertEqual(len(build.client_inputs(log)), 3)
            for text in (entries, marker * 2 + entries, marker + entries + old,
                         marker + entries.replace("slf4j-nop", "slf4j-log4j12")):
                log.write_text(text)
                with self.assertRaises(ValueError):
                    build.client_inputs(log)

    def test_logging_fingerprint_rejects_implementation_or_altered_bridge(self):
        name = "org/apache/log4j/Logger.class"
        digest = build.hashlib.sha256(name.encode() + b"\0" + build.hashlib.sha256(b"bridge").digest()).hexdigest()
        with patch.object(build, "LOGGING_SHA256", digest):
            for changes in ({}, {name: b"replacement"}, {"org/apache/log4j/Hierarchy.class": b"extra"},
                            {"org/slf4j/impl/StaticLoggerBinder.class": b"reverse"}, {"nested.jar": b"nested"}):
                jar = io.BytesIO()
                with zipfile.ZipFile(jar, "w") as archive:
                    for path, content in {name: b"bridge", **changes}.items():
                        archive.writestr(path, content)
                if changes:
                    with self.assertRaises(ValueError):
                        build.inspect_client(jar)
                else:
                    self.assertEqual(build.inspect_client(jar), [])

    @patch.object(build, "inspect_client", return_value=[])
    def test_release_gate_rejects_changed_bytes(self, inspect):
        with tempfile.TemporaryDirectory() as directory:
            dist = Path(directory)
            archive = dist / build.ZIP_NAME
            jars = {
                build.PHOENIX_NAME: b"normalized Phoenix JAR",
                Path(build.ZK_PATH).name: b"locked ZooKeeper JAR",
            }
            prefix = f"jdbc/maven/{build.BUNDLE_ID}/jars/"
            entries = {prefix + name: content for name, content in jars.items()}
            entries["licenses/slf4j/LICENSE.txt"] = build.SLF4J_LICENSE
            build.write_zip(archive, entries)
            checksum = build.digest(archive)
            artifacts = [
                {"file_name": name, "size": len(content), "sha256": build.digest_stream(io.BytesIO(content))}
                for name, content in jars.items()
            ]
            candidate = build.catalog_candidate(archive, checksum, artifacts)
            (dist / "catalog-candidate.json").write_bytes(build.json_bytes(candidate))
            (dist / "SHA256SUMS").write_text(checksum + "  " + build.ZIP_NAME + "\n")
            (dist / "repository-lock.json").write_bytes((build.ROOT / "repository-lock.json").read_bytes())
            source = dist / build.SOURCE_ARCHIVE
            source.write_bytes(b"locked source fixture")
            source_sha256 = build.digest(source)
            provenance = {
                "source_sha256": source_sha256,
                "repository_lock_sha256": build.digest(dist / "repository-lock.json"),
                "normalized_jar_sha256": artifacts[0]["sha256"],
                "embedded_maven_components": [],
                "client_shade_inputs": [f"org.slf4j:{name}:jar:1.7.36" for name in ("log4j-over-slf4j", "slf4j-api", "slf4j-nop")],
            }
            (dist / "build-provenance.json").write_bytes(build.json_bytes(provenance))

            with patch.object(build, "SOURCE_SHA256", source_sha256):
                build.verify_release(dist, checksum)
                inspect.assert_called_once()
                with self.assertRaisesRegex(ValueError, "Checksum"):
                    build.verify_release(dist, "0" * 64)

                candidate["runtimes"][0]["artifacts"][0]["sha256"] = "0" * 64
                provenance["source_sha256"] = "0" * 64
                for name, modified, error in (
                    (build.ZIP_NAME, b"changed ZIP", "Checksum"),
                    ("SHA256SUMS", b"", "SHA256SUMS"),
                    ("catalog-candidate.json", build.json_bytes(candidate), "Candidate catalog"),
                    ("repository-lock.json", b"changed lock", "Checksum"),
                    (build.SOURCE_ARCHIVE, b"changed source", "Checksum"),
                    ("build-provenance.json", build.json_bytes(provenance), "provenance"),
                ):
                    with self.subTest(file=name):
                        path = dist / name
                        original = path.read_bytes()
                        try:
                            path.write_bytes(modified)
                            with self.assertRaisesRegex(ValueError, error):
                                build.verify_release(dist, checksum)
                        finally:
                            path.write_bytes(original)

    def test_generated_test_classpath_has_no_machine_paths_and_rejects_unknown_input(self):
        dependency = build.load_lock()["artifacts"][0]["path"]
        for prefix in ("/home/builder/work/", "/Volumes/Dev/test/"):
            raw = (prefix + "m2/" + dependency + ":/jdk/jre/../lib/tools.jar").encode()
            self.assertEqual(build.normalized_entry("mrapp-generated-classpath", raw), ("m2/" + dependency + ":jdk/lib/tools.jar").encode())
        with self.assertRaisesRegex(ValueError, "Unrecognized"):
            build.normalized_entry("mrapp-generated-classpath", b"/unlocked.jar")


if __name__ == "__main__":
    unittest.main()
