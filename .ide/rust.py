"""Scoped DBX Rust checks for CNB. See .ide/rust.md for examples."""

import argparse
import fcntl
import hashlib
import json
import os
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
from contextlib import ExitStack, contextmanager
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


@contextmanager
def cache(mode, env):
    if mode == "native":
        yield
        return
    if env.get("RUSTC_WRAPPER"):
        raise ValueError("Refusing to override RUSTC_WRAPPER.")
    if not shutil.which("sccache"):
        raise ValueError("Install sccache first.")
    if any(
        k.startswith("SCCACHE_") and k not in ("SCCACHE_DIR", "SCCACHE_CACHE_SIZE")
        for k in env
    ):
        raise ValueError("Unset remote sccache settings before using --cache disk.")
    env.setdefault("SCCACHE_DIR", str(Path.home() / ".cache/sccache"))
    env.setdefault("SCCACHE_CACHE_SIZE", "8G")
    # A private socket prevents adoption of another task's cache backend or credentials.
    with tempfile.TemporaryDirectory(prefix="dbx-cache-") as folder:
        env.update(
            SCCACHE_SERVER_UDS=folder + "/sock",
            SCCACHE_ALLOW_INCREMENTAL="1",
            SCCACHE_CONF=folder + "/config",
            SCCACHE_IDLE_TIMEOUT="120",
        )
        subprocess.run(["sccache", "--start-server"], env=env, check=True)
        try:
            env["RUSTC_WRAPPER"] = "sccache"
            yield
        finally:
            subprocess.run(["sccache", "--stop-server"], env=env, check=False)


def output(*cmd):
    return subprocess.check_output(cmd, text=True).strip()


def isolate_workspace(env, git_dir):
    # Cargo hashes the wrapper path into workspace artifacts only. An older
    # checkout can otherwise reuse another tree's test binary despite locking.
    if any(
        env.get(k)
        for k in ("RUSTC_WORKSPACE_WRAPPER", "CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER")
    ):
        raise ValueError(
            "Cannot isolate this checkout with an existing workspace wrapper."
        )
    wrapper = git_dir / "dbx-workspace-rustc"
    try:
        wrapper.symlink_to("/usr/bin/env")
    except FileExistsError:
        if not wrapper.is_symlink() or os.readlink(wrapper) != "/usr/bin/env":
            raise ValueError(f"Unexpected workspace wrapper: {wrapper}") from None
    env["RUSTC_WORKSPACE_WRAPPER"] = str(wrapper)


def changes(base):
    rev = output("git", "rev-parse", "--verify", "--end-of-options", base + "^{commit}")
    tracked = subprocess.check_output(
        ["git", "diff", "--no-renames", "--name-only", "-z", rev, "--"]
    )
    new = subprocess.check_output(
        ["git", "ls-files", "--others", "--exclude-standard", "-z"]
    )
    return {ROOT / os.fsdecode(name) for name in (tracked + new).split(b"\0") if name}


def affected(packages, paths):
    """Only narrow to integration binaries when every edit maps to a target root."""
    roots = {Path(p["manifest_path"]).parent: p for p in packages.values()}
    selected = {}
    for path in sorted(paths):
        owner = next((roots[d] for d in path.parents if d in roots), None)
        if not owner:
            raise ValueError(
                f"Cannot infer scope for {path.relative_to(ROOT)}. Specify -p explicitly."
            )
        selected.setdefault(owner["name"], []).append(path)
    if not selected:
        raise ValueError("No changes. Specify -p or --base.")
    for name, files in selected.items():
        tests = {
            Path(t["src_path"]): t["name"]
            for t in packages[name]["targets"]
            if t["kind"] == ["test"]
        }
        if all(f in tests for f in files):
            yield [name], [arg for f in files for arg in ("--test", tests[f])]
        else:
            yield [name], []


def downstream(packages, names):
    result = set(names)
    while True:
        added = {
            name
            for name, p in packages.items()
            if any(d.get("path") and d["name"] in result for d in p["dependencies"])
        } - result
        if not added:
            return sorted(result)
        result.update(added)


def plan(args, packages):
    if any(not term.strip() or term.startswith("-") for term in args.filter):
        raise ValueError("Expected a nonempty test name, not a test flag.")
    if args.package:
        if args.base:
            raise ValueError("Choose -p or --base.")
        targets = ["--lib"] if args.lib else []
        for kind in ("test", "bin"):
            for name in getattr(args, kind):
                targets.extend(["--" + kind, name])
        groups = [(args.package, targets)]
    else:
        if args.lib or args.test or args.bin:
            raise ValueError("Explicit targets require -p.")
        groups = list(affected(packages, changes(args.base or "HEAD")))
    names = {name for group, _ in groups for name in group}
    if names - packages.keys():
        raise ValueError(
            f"Unknown workspace package: {sorted(names - packages.keys())}"
        )
    if args.action == "check":
        if args.filter:
            raise ValueError("Test filters require test.")
        if args.downstream:
            if any((args.test, args.bin, args.lib)):
                raise ValueError(
                    "--downstream checks packages, remove target selectors."
                )
            groups = [(downstream(packages, names), [])]
    elif args.downstream:
        raise ValueError("--downstream is only for check.")
    if {n for group, _ in groups for n in group} == packages.keys():
        raise ValueError("Refusing an unscoped workspace build.")
    for group, targets in groups:
        cmd = (
            ["cargo", "check"]
            if args.action == "check"
            else ["cargo", "nextest", "run", "--no-tests", "fail"]
        )
        cmd += ["--locked", "--no-default-features"]
        for name in group:
            cmd.extend(["-p", name])
        if any("sqlite-bundled" in packages[n]["features"] for n in group):
            cmd += ["--features", "sqlite-bundled"]
        if args.diagnose:
            cmd += ["--timings"]
        cmd += targets
        if args.filter:
            cmd += ["--", *args.filter]
        yield cmd


@contextmanager
def queue(target, timeout):
    # Cargo creates CACHEDIR.TAG only when it creates the target directory itself.
    key = hashlib.sha256(os.fsencode(target.resolve())).hexdigest()
    path = Path("/tmp") / f"dbx-rust-{os.getuid()}-{key}.lock"
    start = time.monotonic()
    with os.fdopen(
        os.open(path, os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW, 0o600), "w"
    ) as lock:
        while True:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() - start >= timeout:
                    raise TimeoutError(f"Busy target: {target}")
                time.sleep(0.2)
        print(f"target={target} wait={time.monotonic() - start:.2f}s", flush=True)
        yield lock.fileno()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["test", "check"])
    parser.add_argument("-p", "--package", action="append", default=[])
    parser.add_argument("--base", help="Diff this revision against the working tree")
    parser.add_argument("--lib", action="store_true")
    for opt in ("test", "bin", "filter"):
        parser.add_argument("--" + opt, action="append", default=[])
    parser.add_argument("--downstream", action="store_true")
    parser.add_argument("--diagnose", action="store_true")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument(
        "--wait", type=int, default=900, help="Queue timeout in seconds"
    )
    parser.add_argument("--cache", choices=["native", "disk"], default="native")
    parser.add_argument("--mold", action="store_true")
    parser.add_argument("--no-debug", action="store_true")
    args = parser.parse_args()
    os.chdir(ROOT)
    env = os.environ.copy()
    env.setdefault("RUST_MIN_STACK", "8388608")
    default = Path("/workspace/target")
    if default.is_dir():
        env.setdefault("CARGO_TARGET_DIR", str(default))
    meta = json.loads(
        subprocess.check_output(
            ["cargo", "metadata", "--format-version=1", "--locked", "--no-deps"],
            env=env,
        )
    )
    packages = {
        p["name"]: p for p in meta["packages"] if p["id"] in meta["workspace_members"]
    }
    commands = list(plan(args, packages))
    target = Path(meta["target_directory"]).resolve()
    if args.no_debug:
        env["CARGO_PROFILE_DEV_DEBUG"] = env["CARGO_PROFILE_TEST_DEBUG"] = "0"
    if args.mold:
        if env.get("CARGO_ENCODED_RUSTFLAGS") or env.get("RUSTFLAGS"):
            raise ValueError("Cannot replace existing Rust flags.")
        if not shutil.which("mold"):
            raise ValueError("Install mold first.")
        # As in CI, wrap new links only. Changing RUSTFLAGS rebuilds unrelated dependencies.
        commands = [["mold", "-run", *cmd] for cmd in commands]
    if args.diagnose:
        env["CARGO_LOG"] = "cargo::core::compiler::fingerprint=info"
    print(
        f"cache={args.cache} mold={args.mold} debug={'0' if args.no_debug else 'inherited'}",
        flush=True,
    )
    for cmd in commands:
        print(shlex.join(cmd), flush=True)
    if args.dry_run:
        print(f"target={target}")
        return
    # Resolve aliases and reserve both directories in a consistent order.
    directories = {target, Path(meta.get("build_directory", target)).resolve()}
    with ExitStack() as stack:
        locks = tuple(
            stack.enter_context(queue(d, args.wait)) for d in sorted(directories)
        )
        isolate_workspace(env, Path(output("git", "rev-parse", "--absolute-git-dir")))
        stack.enter_context(cache(args.cache, env))
        for cmd in commands:
            start = time.monotonic()
            result = subprocess.run(cmd, env=env, pass_fds=locks, check=False)
            print(
                f"elapsed={time.monotonic() - start:.2f}s exit={result.returncode}",
                flush=True,
            )
            if result.returncode:
                sys.exit(result.returncode)


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
