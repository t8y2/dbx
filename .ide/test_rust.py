import argparse
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import rust


def package(name, deps=(), features=()):
    root = rust.ROOT / "crates" / name
    return {
        "name": name,
        "manifest_path": str(root / "Cargo.toml"),
        "features": features,
        "dependencies": [{"name": d, "path": str(root.parent / d)} for d in deps],
        "targets": [
            {
                "kind": ["test"],
                "name": "smoke",
                "src_path": str(root / "tests/smoke.rs"),
            }
        ],
    }


def command(packages, **options):
    args = {
        "action": "test",
        "package": ["core"],
        "lib": False,
        "test": [],
        "bin": [],
        "filter": [],
        "diagnose": False,
        "downstream": False,
        "base": None,
    }
    args.update(options)
    return list(rust.plan(argparse.Namespace(**args), packages))


class ScopeTest(unittest.TestCase):
    def setUp(self):
        self.packages = {
            p["name"]: p
            for p in [
                package("core", ["types"], ["sqlite-bundled"]),
                package("types"),
                package("web", ["core"]),
                package("other"),
            ]
        }
        self.folder = rust.ROOT / "crates/core"

    def test_only_test_root(self):
        with patch.object(
            rust, "changes", return_value={self.folder / "tests/smoke.rs"}
        ):
            (cmd,) = command(self.packages, package=[])
        self.assertEqual(cmd[-2:], ["--test", "smoke"])
        self.assertIn("sqlite-bundled", cmd)
        self.assertIn("--locked", cmd)
        self.assertIn("--no-default-features", cmd)
        self.assertEqual(cmd[cmd.index("--no-tests") + 1], "fail")

    def test_shared_or_deleted_sources_keep_package(self):
        for name in [
            "tests/support/mod.rs",
            "tests/gone.rs",
            "src/lib.rs",
            "Cargo.toml",
        ]:
            with patch.object(
                rust,
                "changes",
                return_value={self.folder / "tests/smoke.rs", self.folder / name},
            ):
                (cmd,) = command(self.packages, package=[])
            self.assertNotIn("--test", cmd)
            self.assertNotIn("--lib", cmd)

    def test_stop_on_unknown_or_empty(self):
        for files in [set(), {rust.ROOT / "Cargo.lock"}]:
            with (
                patch.object(rust, "changes", return_value=files),
                self.assertRaises(ValueError),
            ):
                command(self.packages, package=[])

    def test_reverse_dependency_closure(self):
        (cmd,) = command(
            self.packages, action="check", package=["types"], downstream=True
        )
        self.assertEqual(
            {cmd[i + 1] for i, value in enumerate(cmd) if value == "-p"},
            {"types", "core", "web"},
        )
        self.assertIn("sqlite-bundled", cmd)

    def test_no_unknown_features(self):
        (cmd,) = command(
            self.packages, package=["types"], lib=True, filter=["index_owner"]
        )
        self.assertNotIn("--features", cmd)
        self.assertEqual(cmd[-3:], ["--lib", "--", "index_owner"])

    def test_invalid_scope(self):
        for opts in [
            {"package": ["typo"]},
            {"package": list(self.packages)},
            {"action": "check", "filter": ["x"]},
            {"downstream": True},
            {"base": "main"},
            {"package": [], "lib": True},
            {"filter": [""]},
            {"filter": ["--ignored"]},
        ]:
            with self.assertRaises(ValueError):
                command(self.packages, **opts)

    def test_queue_alias_timeout_and_release(self):
        with tempfile.TemporaryDirectory() as folder:
            target = Path(folder) / "target"
            alias = Path(folder) / "alias"
            alias.symlink_to(target)
            with rust.queue(target, 0):
                self.assertFalse(
                    target.exists(), "Cargo needs to initialize CACHEDIR.TAG itself"
                )
                with self.assertRaises(TimeoutError), rust.queue(alias, 0):
                    self.fail("duplicate builder entered")
                with rust.queue(Path(folder) / "other", 0):
                    pass
            with rust.queue(target, 0):
                pass

    def test_workspace_isolation(self):
        with tempfile.TemporaryDirectory() as folder:
            wrappers = set()
            for name in ("primary", "other"):
                git_dir = Path(folder) / name
                git_dir.mkdir()
                for _ in range(2):
                    env = {}
                    rust.isolate_workspace(env, git_dir)
                    wrappers.add(env["RUSTC_WORKSPACE_WRAPPER"])
                    self.assertEqual(
                        Path(env["RUSTC_WORKSPACE_WRAPPER"]).readlink(),
                        Path("/usr/bin/env"),
                    )
            self.assertEqual(len(wrappers), 2)

    def test_unexpected_wrapper_is_rejected(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "dbx-workspace-rustc").touch()
            with self.assertRaises(ValueError):
                rust.isolate_workspace({}, root)
            with self.assertRaises(ValueError):
                rust.isolate_workspace({"RUSTC_WORKSPACE_WRAPPER": "/custom"}, root)

    def test_cache_stops_after_failure(self):
        env = {}
        with (
            patch.object(rust.shutil, "which", return_value="sccache"),
            patch.object(rust.subprocess, "run") as run,
        ):
            with self.assertRaises(RuntimeError), rust.cache("disk", env):
                self.assertEqual(env["SCCACHE_ALLOW_INCREMENTAL"], "1")
                self.assertEqual(env["RUSTC_WRAPPER"], "sccache")
                raise RuntimeError("failed test")
            self.assertEqual(run.call_args.args[0], ["sccache", "--stop-server"])

    def test_changed_packages_are_isolated(self):
        files = {
            self.folder / "tests/smoke.rs",
            self.folder.parent / "types/src/lib.rs",
        }
        with patch.object(rust, "changes", return_value=files):
            core, types = command(self.packages, package=[])
        self.assertIn("--test", core)
        self.assertNotIn("--test", types)
        self.assertNotIn("--features", types)

    def test_cache_is_opt_in(self):
        env = {"RUSTC_WRAPPER": "custom"}
        with rust.cache("native", env):
            self.assertEqual(env["RUSTC_WRAPPER"], "custom")
        with self.assertRaises(ValueError), rust.cache("disk", env):
            self.fail("overrode wrapper")
        with (
            patch.object(rust.shutil, "which", return_value="sccache"),
            self.assertRaises(ValueError),
            rust.cache("disk", {"SCCACHE_BUCKET": "example"}),
        ):
            self.fail("invalid cache settings")


if __name__ == "__main__":
    unittest.main()
