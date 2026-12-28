"""Report Linux runner and build process tree usage during application tests."""

import os
from pathlib import Path
import shutil
import sys
import time
from typing import NamedTuple


class Process(NamedTuple):
    name: str
    parent: int
    started: int
    cpu_ticks: int
    rss_mib: float


PROC = Path("/proc")
MIB = 1024**2


def read_processes():
    processes = {}
    for path in PROC.glob("[0-9]*/stat"):
        try:
            stat = path.read_text(errors="replace")
        except (FileNotFoundError, ProcessLookupError, PermissionError):
            continue
        # comm is parenthesized and may contain spaces or closing parentheses.
        prefix, fields = stat.rsplit(")", 1)
        pid, name = prefix.split(" (", 1)
        fields = fields.split()  # Starts at field 3 (state) in proc_pid_stat(5).
        processes[int(pid)] = Process(
            name, int(fields[1]), int(fields[19]), int(fields[11]) + int(fields[12]),
            int(fields[21]) * os.sysconf("SC_PAGE_SIZE") / MIB,
        )
    return processes


def build_pids(processes, shell_pid):
    children = {}
    for pid, process in processes.items():
        children.setdefault(process.parent, []).append(pid)
    pending = [shell_pid]
    result = []
    while pending:
        pid = pending.pop()
        if pid in processes and pid != os.getpid():
            result.append(pid)
            pending.extend(children.get(pid, ()))
    return result


def runner_cpu():
    # Exclude guest counters, already included in user and nice.
    ticks = list(map(int, (PROC / "stat").read_text().splitlines()[0].split()[1:9]))
    return sum(ticks), ticks[3] + ticks[4]


def report(shell_pid):
    previous = read_processes()
    total_before, idle_before = runner_cpu()
    start = time.monotonic()
    time.sleep(1)
    current = read_processes()
    elapsed = time.monotonic() - start
    total, idle = runner_cpu()
    busy = 100 * (1 - (idle - idle_before) / max(1, total - total_before))
    memory = dict(line.split(":", 1) for line in (PROC / "meminfo").read_text().splitlines())
    available, capacity = (int(memory[key].split()[0]) / 1024 for key in ("MemAvailable", "MemTotal"))
    disk = shutil.disk_usage(".")
    print(f"[runner] {time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())} CPU busy={busy:.1f}% "
          f"memory available/total={available:.0f}/{capacity:.0f} MiB "
          f"workspace disk free/total={disk.free / MIB:.0f}/{disk.total / MIB:.0f} MiB")

    ticks_per_second = os.sysconf("SC_CLK_TCK")
    cpu = {}
    for pid, process in current.items():
        old = previous.get(pid)
        earlier_ticks = old.cpu_ticks if old and old.started == process.started else 0
        cpu[pid] = 100 * (process.cpu_ticks - earlier_ticks) / ticks_per_second / elapsed
    build = build_pids(current, shell_pid)
    print(f"[build] processes={len(build)} CPU={sum(cpu[pid] for pid in build):.1f}% (100%=1 core) "
          f"summed RSS={sum(current[pid].rss_mib for pid in build):.0f} MiB")
    for label, key in (("CPU", cpu.get), ("RSS", lambda pid: current[pid].rss_mib)):
        print(f"[runner top {label}] PID NAME CPU% RSS_MiB")
        for pid in sorted(current, key=key, reverse=True)[:5]:
            print(f"  {pid} {current[pid].name!r} {cpu[pid]:.1f} {current[pid].rss_mib:.1f}")


if __name__ == "__main__":
    shell_pid = int(sys.argv[1])
    while True:
        report(shell_pid)
        time.sleep(59)
