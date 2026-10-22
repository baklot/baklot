#!/usr/bin/env python3
"""Observe the descendants of one test invocation from outside the Bun worker.

PR185 planner Unit A. The observer is a separate process. It never signals,
kills, or waits on anything it does not own, and it only tracks processes that
descend from --root-pid, plus children named in the invocation's own process
trace (so a child that is reparented to launchd after its parent exits is still
followed until it dies).

Every interval it appends one JSON line to observations.jsonl: each tracked
process's pid, parent, process group, state, RSS, cumulative CPU seconds, elapsed
seconds, and executable basename. A process that leaves the table is recorded
once under "exited" with the last time it was seen alive.

When a tracked process has made no CPU progress over the stall window it is
sampled with /usr/bin/sample (a short native stack, written to samples/) and
its inherited stdio descriptors are listed with lsof. Both are read-only. A
failed ps or sample is recorded as unknown, never as absence.

Arguments and environment are never read. Only executable basenames are kept.
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import time
from pathlib import Path

PS_FIELDS = "pid=,ppid=,pgid=,stat=,rss=,time=,etime=,comm="


def parse_clock(text: str) -> float:
    """Parses ps time fields: [[dd-]hh:]mm:ss[.ff]."""
    days = 0
    if "-" in text:
        day_text, text = text.split("-", 1)
        days = int(day_text)
    seconds = 0.0
    for part in text.split(":"):
        seconds = seconds * 60 + float(part)
    return days * 86400 + seconds


def snapshot() -> tuple[dict[int, dict[str, object]] | None, str | None]:
    try:
        result = subprocess.run(
            ["ps", "-axo", PS_FIELDS],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
    except (OSError, subprocess.SubprocessError) as error:
        return None, f"ps unavailable: {type(error).__name__}"
    if result.returncode != 0:
        return None, f"ps exited {result.returncode}"
    rows: dict[int, dict[str, object]] = {}
    for line in result.stdout.splitlines():
        fields = line.split(None, 7)
        if len(fields) < 8:
            continue
        pid = int(fields[0])
        rows[pid] = {
            "ppid": int(fields[1]),
            "pgid": int(fields[2]),
            "stat": fields[3],
            "rss_kb": int(fields[4]),
            "cpu_s": round(parse_clock(fields[5]), 2),
            "etime_s": round(parse_clock(fields[6]), 2),
            "exe": os.path.basename(fields[7].strip()),
        }
    return rows, None


class Trace:
    """Incremental reader of the invocation's own trace file, for spawned child pids."""

    def __init__(self, path: Path | None) -> None:
        self.path = path
        self.offset = 0
        self.spawned: set[int] = set()

    def poll(self) -> set[int]:
        new: set[int] = set()
        if self.path is None or not self.path.exists():
            return new
        with self.path.open("rb") as handle:
            handle.seek(self.offset)
            data = handle.read()
        complete = data.rfind(b"\n")
        if complete == -1:
            return new
        self.offset += complete + 1
        for raw in data[: complete + 1].splitlines():
            try:
                record = json.loads(raw)
            except json.JSONDecodeError:
                continue
            child = record.get("child")
            if record.get("stage") == "spawn" and isinstance(child, int):
                self.spawned.add(child)
                new.add(child)
        return new


def run_capture(argv: list[str], timeout: float) -> tuple[int | None, str]:
    try:
        result = subprocess.run(argv, capture_output=True, text=True, timeout=timeout, check=False)
    except (OSError, subprocess.SubprocessError) as error:
        return None, f"unknown: {type(error).__name__}"
    return result.returncode, result.stdout + result.stderr


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--root-pid", type=int, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--trace", type=Path, default=None)
    parser.add_argument("--interval", type=float, default=2.0)
    parser.add_argument("--max-seconds", type=float, default=1800.0)
    parser.add_argument("--after-root-seconds", type=float, default=60.0)
    parser.add_argument("--stall-window", type=float, default=10.0)
    parser.add_argument("--stall-cpu-seconds", type=float, default=0.05)
    parser.add_argument("--sample-budget", type=int, default=60)
    args = parser.parse_args()

    out: Path = args.out
    samples_dir = out / "samples"
    samples_dir.mkdir(parents=True, exist_ok=False)
    observations = (out / "observations.jsonl").open("w", encoding="utf-8")
    trace = Trace(args.trace)

    tracked: set[int] = {args.root_pid}
    last_seen: dict[int, dict[str, object]] = {}
    last_sampled_at: dict[int, float] = {}
    last_sample_cpu: dict[int, tuple[float, float]] = {}
    exited_pids: set[int] = set()
    samples_taken = 0
    started = time.monotonic()
    root_gone_at: float | None = None
    max_live = 0
    summary: dict[str, object] = {"root_pid": args.root_pid, "ps_unknown_samples": 0}

    def write(record: dict[str, object]) -> None:
        observations.write(json.dumps(record, sort_keys=True) + "\n")
        observations.flush()

    try:
        while True:
            now = time.monotonic() - started
            rows, ps_error = snapshot()
            trace.poll()
            tracked |= trace.spawned

            if rows is None:
                summary["ps_unknown_samples"] = int(summary["ps_unknown_samples"]) + 1  # type: ignore[arg-type]
                write({"t": round(now, 2), "wall": time.strftime("%H:%M:%S"), "ps": ps_error, "procs": None})
                time.sleep(args.interval)
                continue

            changed = True
            while changed:
                changed = False
                for pid, row in rows.items():
                    if pid not in tracked and row["ppid"] in tracked:
                        tracked.add(pid)
                        changed = True

            root_alive = args.root_pid in rows
            if not root_alive and root_gone_at is None:
                root_gone_at = now

            alive_records: list[dict[str, object]] = []
            for pid in sorted(tracked):
                row = rows.get(pid)
                if row is None:
                    if pid not in exited_pids and pid in last_seen:
                        exited_pids.add(pid)
                        write({"t": round(now, 2), "event": "exited", "pid": pid, "last_seen": last_seen[pid]})
                    continue
                cpu_now = float(row["cpu_s"])  # type: ignore[arg-type]
                previous = last_sample_cpu.get(pid)
                cpu_delta = None if previous is None else round(cpu_now - previous[1], 2)  # since window start
                record = {
                    "pid": pid,
                    "ppid": row["ppid"],
                    "pgid": row["pgid"],
                    "stat": row["stat"],
                    "rss_kb": row["rss_kb"],
                    "cpu_s": cpu_now,
                    "cpu_window_s": cpu_delta,
                    "etime_s": row["etime_s"],
                    "exe": row["exe"],
                }
                alive_records.append(record)
                last_seen[pid] = {"t": round(now, 2), **record}

                window_start = previous[0] if previous is not None else now
                if previous is None or now - window_start < args.stall_window:
                    if previous is None:
                        last_sample_cpu[pid] = (now, cpu_now)
                    continue
                stalled = cpu_delta is not None and cpu_delta < args.stall_cpu_seconds
                due = now - last_sampled_at.get(pid, -1e9) >= args.stall_window * 2
                if stalled and due and samples_taken < args.sample_budget:
                    samples_taken += 1
                    last_sampled_at[pid] = now
                    stamp = f"{int(now):05d}-{pid}"
                    code, text = run_capture(
                        ["/usr/bin/sample", str(pid), "2", "-file", str(samples_dir / f"{stamp}.sample.txt")],
                        timeout=40,
                    )
                    lsof_code, lsof_text = run_capture(
                        ["lsof", "-nP", "-p", str(pid), "-a", "-d", "0,1,2"], timeout=20
                    )
                    lines = lsof_text.splitlines()[:40]
                    (samples_dir / f"{stamp}.lsof.txt").write_text("\n".join(lines) + "\n", encoding="utf-8")
                    write(
                        {
                            "t": round(now, 2),
                            "event": "stall-sample",
                            "pid": pid,
                            "exe": row["exe"],
                            "stat": row["stat"],
                            "cpu_window_s": cpu_delta,
                            "sample_exit": code,
                            "sample_output": text[-200:] if code is None else None,
                            "lsof_exit": lsof_code,
                        }
                    )
                last_sample_cpu[pid] = (now, cpu_now)

            max_live = max(max_live, len(alive_records))
            write({"t": round(now, 2), "wall": time.strftime("%H:%M:%S"), "root_alive": root_alive, "procs": alive_records})

            if root_gone_at is not None and (
                not alive_records or now - root_gone_at >= args.after_root_seconds
            ):
                break
            if now >= args.max_seconds:
                write({"t": round(now, 2), "event": "max-seconds-reached"})
                break
            time.sleep(args.interval)
    finally:
        summary.update(
            {
                "elapsed_s": round(time.monotonic() - started, 2),
                "max_concurrent_tracked": max_live,
                "tracked_total": len(tracked),
                "exited_total": len(exited_pids),
                "stall_samples_taken": samples_taken,
                "root_gone_at_s": None if root_gone_at is None else round(root_gone_at, 2),
            }
        )
        (out / "summary.json").write_text(json.dumps(summary, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        observations.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
