"""Lightweight stage-level profiler for local nesting runs.

Zero external dependencies. Activated per solve() call and writes a human-readable
timing report to `<repo_root>/nesting-profile.log` (gitignored via `*.log`) so real
slow jobs can be diagnosed without touching stdout JSON or altering search behavior.
"""
from __future__ import annotations

from collections import defaultdict
from contextlib import contextmanager
from datetime import datetime
import os
from pathlib import Path
import time


class _PhaseStat:
    __slots__ = ("calls", "seconds", "extra")

    def __init__(self):
        self.calls = 0
        self.seconds = 0.0
        self.extra = defaultdict(int)


class NestingProfiler:
    def __init__(self, *, import_seconds: float = 0.0, script_start: float | None = None):
        self.created_at = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        self.script_start = script_start if script_start is not None else time.perf_counter()
        self.solve_start = time.perf_counter()
        self.import_seconds = import_seconds
        self.meta: dict[str, object] = {}
        self.phases: dict[str, _PhaseStat] = defaultdict(_PhaseStat)
        self.pack_by_stage: dict[str, _PhaseStat] = defaultdict(_PhaseStat)
        self.pack_by_angles: dict[str, _PhaseStat] = defaultdict(_PhaseStat)
        self.stage_stack: list[str] = []
        self.counters: dict[str, int] = defaultdict(int)

    @property
    def current_stage(self) -> str:
        return "/".join(self.stage_stack) if self.stage_stack else "root"

    @contextmanager
    def stage(self, name: str):
        self.stage_stack.append(name)
        t0 = time.perf_counter()
        try:
            yield
        finally:
            dt = time.perf_counter() - t0
            self.stage_stack.pop()
            stat = self.phases[f"stage:{name}"]
            stat.calls += 1
            stat.seconds += dt

    @contextmanager
    def measure(self, name: str):
        t0 = time.perf_counter()
        try:
            yield
        finally:
            dt = time.perf_counter() - t0
            stat = self.phases[name]
            stat.calls += 1
            stat.seconds += dt

    def add(self, name: str, seconds: float, count: int = 1):
        stat = self.phases[name]
        stat.calls += count
        stat.seconds += seconds

    def inc(self, name: str, delta: int = 1):
        self.counters[name] += delta

    def record_pack(
        self,
        *,
        backend: str,
        total_seconds: float,
        native_seconds: float,
        max_angles: int,
        lookahead: int,
        seeded: bool,
        placed_count: int,
    ):
        stage = self.current_stage
        stat = self.pack_by_stage[stage]
        stat.calls += 1
        stat.seconds += total_seconds
        stat.extra["native_ms"] += int(round(native_seconds * 1000))
        stat.extra["placed"] += placed_count
        if seeded:
            stat.extra["seeded"] += 1
        if backend != "rust":
            stat.extra["python_fallback"] += 1

        bucket = f"angles={max_angles},la={lookahead},seeded={int(seeded)}"
        bstat = self.pack_by_angles[bucket]
        bstat.calls += 1
        bstat.seconds += total_seconds
        bstat.extra["native_ms"] += int(round(native_seconds * 1000))

    def format_report(self, *, total_solve_seconds: float) -> str:
        total_ms = total_solve_seconds * 1000.0
        lines = [
            "=" * 88,
            f"[PYTHON_SOLVER] {self.created_at} | strategy={self.meta.get('strategy')} "
            f"| objective={self.meta.get('objective')} | total={total_solve_seconds:.3f}s "
            f"(imports={self.import_seconds:.3f}s)",
            f"  board={self.meta.get('board')} gap={self.meta.get('gap')}mm "
            f"res={self.meta.get('resolution')}mm allowBaseMixing={self.meta.get('allowBaseMixing')}",
            f"  items={self.meta.get('uniqueItems')} totalQT={self.meta.get('totalQt')} "
            f"angles48={self.meta.get('angles48Count')} angles24={self.meta.get('angles24Count')} "
            f"vertices(min/med/max/sum)={self.meta.get('verticesSummary')}",
            f"  result: sheets={self.meta.get('sheetsUsed')} templates={self.meta.get('templates')} "
            f"placed={self.meta.get('placed')} unplaced={self.meta.get('unplaced')} "
            f"util={self.meta.get('utilization')} core={self.meta.get('coreLabel')}",
            f"  cache: maskHits={self.counters['mask_cache_hit']} maskMisses={self.counters['mask_cache_miss']} "
            f"baselineReused={self.meta.get('baselineReused', [])} "
            f"nativeBankCreates={self.phases['native_bank_create'].calls} "
            f"({self.phases['native_bank_create'].seconds:.3f}s)",
        ]

        # Key phase breakdown
        lines.append("  --- Phase & Function Breakdown (sorted by time) ---")
        for name, stat in sorted(self.phases.items(), key=lambda kv: -kv[1].seconds):
            pct = (stat.seconds / total_solve_seconds * 100.0) if total_solve_seconds > 0 else 0.0
            if stat.seconds < 0.0005 and stat.calls == 0:
                continue
            lines.append(
                f"    {name:<42s} {stat.seconds:8.3f}s ({pct:5.1f}%) | calls={stat.calls}"
            )

        # Compact hit rate & rasterization stats
        refill_calls = self.counters["compact_refill_calls"]
        refill_hits = self.counters["compact_refill_added"]
        if refill_calls or self.counters["rasterize_fast"] or self.counters["rasterize_slow"]:
            lines.append(
                f"  --- Compaction & Rasterize Efficiency ---\n"
                f"    compact_and_refill: calls={refill_calls}, added_pieces_hits={refill_hits} "
                f"(hit_rate={(100.0 * refill_hits / refill_calls) if refill_calls else 0.0:.1f}%)\n"
                f"    rasterize_placements: fast_mask={self.counters['rasterize_fast']}, "
                f"slow_shapely_opencv={self.counters['rasterize_slow']}"
            )

        # pack_one breakdown by calling stage
        if self.pack_by_stage:
            total_pack_calls = sum(s.calls for s in self.pack_by_stage.values())
            total_pack_sec = sum(s.seconds for s in self.pack_by_stage.values())
            total_native_sec = sum(s.extra["native_ms"] for s in self.pack_by_stage.values()) / 1000.0
            lines.append(
                f"  --- pack_one Calls by Stage (total={total_pack_calls} calls, "
                f"wall={total_pack_sec:.3f}s, native_rust={total_native_sec:.3f}s, "
                f"py_bridge={max(0.0, total_pack_sec - total_native_sec):.3f}s) ---"
            )
            for stage, stat in sorted(self.pack_by_stage.items(), key=lambda kv: -kv[1].seconds):
                pct = (stat.seconds / total_solve_seconds * 100.0) if total_solve_seconds > 0 else 0.0
                lines.append(
                    f"    {stage:<48s} {stat.seconds:7.3f}s ({pct:5.1f}%) | "
                    f"calls={stat.calls:<4d} native={stat.extra['native_ms'] / 1000.0:6.3f}s "
                    f"seeded={stat.extra['seeded']}"
                )

        # pack_one breakdown by angle/lookahead bucket
        if self.pack_by_angles:
            lines.append("  --- pack_one Calls by (angles, lookahead, seeded) ---")
            for bucket, stat in sorted(self.pack_by_angles.items(), key=lambda kv: -kv[1].seconds):
                lines.append(
                    f"    {bucket:<36s} {stat.seconds:7.3f}s | calls={stat.calls:<4d} "
                    f"native={stat.extra['native_ms'] / 1000.0:6.3f}s"
                )

        lines.append(f"  [total_solve_ms={total_ms:.1f}]")
        return "\n".join(lines) + "\n"


_ACTIVE: NestingProfiler | None = None


def get_profiler() -> NestingProfiler | None:
    return _ACTIVE


def set_profiler(profiler: NestingProfiler | None) -> None:
    global _ACTIVE
    _ACTIVE = profiler


@contextmanager
def profile_stage(name: str):
    prof = _ACTIVE
    if prof is None:
        yield
        return
    with prof.stage(name):
        yield


@contextmanager
def profile_measure(name: str):
    prof = _ACTIVE
    if prof is None:
        yield
        return
    with prof.measure(name):
        yield


def profile_inc(name: str, delta: int = 1):
    prof = _ACTIVE
    if prof is not None:
        prof.inc(name, delta)


def write_profile_log(root: Path, text: str) -> None:
    if os.environ.get("PRINTFLOW_NESTING_PROFILE", "1").strip() == "0":
        return
    try:
        target = root / "nesting-profile.log"
        # Cap file size around 512 KiB so repeated runs never bloat disk.
        if target.exists() and target.stat().st_size > 512 * 1024:
            tail = target.read_text(encoding="utf-8", errors="replace")[-128 * 1024:]
            target.write_text(tail + text, encoding="utf-8")
        else:
            with target.open("a", encoding="utf-8") as stream:
                stream.write(text)
    except OSError:
        pass
