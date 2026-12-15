"""Millimetre adapter for the application's local nesting strategies.

Only contours enter the solver. A QT quantity reuses its source's uint8 mask
bank, and image pixels/SVG embedded images never enter collision searches.
"""
from __future__ import annotations

import time
_SCRIPT_START = time.perf_counter()

import contextlib
import hashlib
import json
import math
import os
from pathlib import Path
import sys
from collections import Counter
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[4]
sys.path.insert(0, str(Path(__file__).resolve().parent))
from nesting_profile import (
    NestingProfiler,
    profile_measure,
    profile_stage,
    set_profiler,
    write_profile_log,
)
from nesting_common import make_masks, pack_material_boards
from nest_uniform import pack_uniform_boards
from nest_replan import append_to_fixed_boards, pack_template_replan, _placement
from nest_combined import (CuttingScore, _validate_complete, backtrack_initial_tail, dense_run_baseline, fill_in_order,
                           pack_combined_boards, tighten_contours, tighten_strategy_baseline)
from nesting_rust import MaskBank, core_status, native_validate_board
from shapely import affinity
from shapely.geometry import Polygon, box
from shapely.strtree import STRtree

_IMPORT_SECONDS = time.perf_counter() - _SCRIPT_START


class Progress:
    def __init__(self):
        self.last = 0.0
        self.percent = 0.0

    def emit(self, phase, detail, completed=0, total=0, percent=0, force=False):
        now = time.monotonic()
        if not force and now - self.last < .5:
            return
        self.last = now
        self.percent = max(self.percent, min(100, percent))
        print("PRINTFLOW_PROGRESS " + json.dumps(dict(
            phase=phase, status="completed" if phase == "completed" else "running",
            detail=detail, completed=completed, total=total,
            percent=self.percent, algorithm="local-tools"), ensure_ascii=True),
            file=sys.stderr, flush=True)


def _search_detail(detail, bank):
    """Show the executing core, including temporary memory-pressure recovery."""
    status = core_status(bank)
    backend = status.get("current_backend")
    if backend is None:
        return detail
    if backend == "rust":
        prefix = "已恢复 " if status.get("recovered") else ""
        label = f"{prefix}Rust · {status.get('threads', 1)} 线程"
    elif status.get("resource_recovery"):
        label = "内存暂时不足，Python 临时搜索；恢复后自动切回 Rust"
    else:
        label = "Python 兼容搜索"
    return f"{label} · {detail}"


def _qt_id(ident, ordinal):
    return ident if ordinal == 0 else f"{ident}#qt-{ordinal + 1}"


def _positive(value, label):
    value = float(value)
    if not math.isfinite(value) or value <= 0:
        raise ValueError(f"{label}必须是正数")
    return value


BASELINE_CACHE_TTL_SECONDS = 600
BASELINE_CACHE_MAX_FILES = 24
_CODE_FINGERPRINT_CACHE = None


def _cache_directory():
    base = Path(os.environ.get("LOCALAPPDATA", str(ROOT / ".tools")))
    result = base / "PrintFlow" / "nesting" / "local-tools-v3"
    result.mkdir(parents=True, exist_ok=True)
    return result


def _code_fingerprint():
    global _CODE_FINGERPRINT_CACHE
    if _CODE_FINGERPRINT_CACHE is None:
        folder = Path(__file__).resolve().parent
        entries = []
        for path in sorted(folder.glob("*.py")):
            try:
                st = path.stat()
                entries.append(f"{path.name}:{st.st_size}:{st.st_mtime_ns}")
            except OSError:
                pass
        _CODE_FINGERPRINT_CACHE = hashlib.sha256("|".join(entries).encode()).hexdigest()[:16]
    return _CODE_FINGERPRINT_CACHE


def _baseline_key(args, srcs, group_quantities, allow_base_mixing, line_only):
    payload = [
        _code_fingerprint(),
        round(float(args.board_width), 6), round(float(args.board_height), 6),
        round(float(args.gap), 6), round(float(args.margin), 6),
        round(float(args.resolution), 6), int(args.seed), int(args.runs), int(args.lookahead),
        bool(allow_base_mixing), bool(line_only),
        [[s["digest"], int(q), bool(s.get("line_only", False)), bool(s.get("excluded_black_ref", False))]
         for s, q in zip(srcs, group_quantities)],
    ]
    raw = json.dumps(payload, separators=(",", ":")).encode()
    return hashlib.sha256(raw).hexdigest()[:24]


def _save_baseline_cache(cache, key, strategy, boards, search_core):
    try:
        folder = cache / "_baselines"
        folder.mkdir(parents=True, exist_ok=True)
        target = folder / f"{strategy}_{key}.json"
        temp = folder / f".{strategy}_{key}.{os.getpid()}.tmp"
        temp.write_text(json.dumps(dict(savedAt=time.time(), boards=boards, searchCore=search_core),
                                   separators=(",", ":")), encoding="utf-8")
        os.replace(temp, target)
        files = sorted(folder.glob("*.json"), key=lambda p: p.stat().st_mtime, reverse=True)
        for stale in files[BASELINE_CACHE_MAX_FILES:]:
            try:
                stale.unlink()
            except OSError:
                pass
    except OSError:
        pass


def _load_baseline_cache(cache, key, strategy):
    try:
        target = cache / "_baselines" / f"{strategy}_{key}.json"
        if not target.is_file():
            return None, None
        data = json.loads(target.read_text(encoding="utf-8"))
        if time.time() - float(data.get("savedAt", 0)) > BASELINE_CACHE_TTL_SECONDS:
            return None, None
        cached_core = data.get("searchCore") or {}
        requested = os.environ.get("PRINTFLOW_NESTING_CORE", "auto").strip().lower()
        backend = cached_core.get("backend")
        if requested == "python" and backend != "python":
            return None, None
        if requested in ("rust", "auto") and backend != "rust":
            return None, None
        boards = data.get("boards")
        if not isinstance(boards, list) or not boards:
            return None, None
        return boards, cached_core
    except (OSError, ValueError, TypeError):
        return None, None


def _dense_candidate(cache, key, job, args, validate):
    """Only reuse completed runs for the same geometry, demand and finishing settings."""
    boards, status = _load_baseline_cache(cache, key, 'dense')
    if boards:
        try:
            _validate_complete(job['srcs'], job['quantities'], boards, validate)
        except (ValueError, KeyError, TypeError, IndexError):
            pass
        else:
            if not hasattr(job['bank'], '_native_status'):
                job['bank']._native_status = dict(status)
            return boards, True
    with profile_stage('search.dense_runs'):
        return dense_run_baseline(job, args, validate), False


def _source(item, index, cache):
    ident = str(item["id"])
    width = _positive(item["widthMm"], "图片宽度")
    height = _positive(item["heightMm"], "图片高度")
    points = item.get("polygon", [])
    if len(points) < 3:
        raise ValueError("缺少真实轮廓")
    points = [[float(p[0]), float(p[1])] for p in points]
    if any(not math.isfinite(v) for p in points for v in p):
        raise ValueError("轮廓包含非有限坐标")
    poly = Polygon(points)
    if not poly.is_valid or poly.area <= 1e-8:
        raise ValueError("真实轮廓自交或退化，未参与拼版")
    # A frame is used only at board edges. Transparent corners do not become
    # obstacles between products, so opposite rotations can still interlock.
    # When black reference lines protruding past the red cutting contour were
    # excluded, clamp effective-area edge checks to the red contour's tight
    # bounds while keeping render_frame for exact canvas/PDF placement coords.
    render_frame = box(0, 0, width, height)
    if not render_frame.buffer(1e-7).covers(poly):
        raise ValueError("真实轮廓超出图片毫米尺寸，未参与拼版")
    excluded_black_ref = item.get("excludedBlackRef") is True
    frame = box(*poly.bounds) if excluded_black_ref else render_frame
    encoded_payload = [points, width, height, True] if excluded_black_ref else [points, width, height]
    encoded = json.dumps(encoded_payload, separators=(",", ":")).encode()
    digest = hashlib.sha256(encoded).hexdigest()
    filename = cache / (digest + ".json")
    if not filename.exists():
        filename.write_bytes(encoded)
    return dict(i=index, id=ident, name=ident, file=filename, poly=poly, polygon=points,
                frame=frame, render_frame=render_frame, width=width, height=height, area=poly.area,
                quantity=int(item.get("quantity", 1)), digest=digest,
                line_only=item.get("lineOnly") is True,
                excluded_black_ref=excluded_black_ref)


def _single_sheet_placement(source, width, height):
    """Find a legal angle for the rectangular cutting frame between sampled rotations."""
    x0, y0, x1, y1 = source['frame'].bounds
    w, h = x1 - x0, y1 - y0
    diagonal = math.hypot(w, h)
    candidates = [0., math.pi / 2]
    for limit, peak in ((width, math.atan2(h, w)), (height, math.atan2(w, h))):
        if limit < diagonal:
            delta = math.acos(limit / diagonal)
            candidates.extend((peak - delta, peak + delta))
    for theta in sorted(candidates):
        if not 0 <= theta <= math.pi / 2:
            continue
        angle = math.degrees(theta)
        left, top, right, bottom = affinity.rotate(source['frame'], angle, origin=(0, 0)).bounds
        if right - left <= width + 1e-8 and bottom - top <= height + 1e-8:
            return dict(i=source['i'], angle=angle, tx=-left, ty=-top)
    return None


def _validate_boards(srcs, boards, width, height, gap, allow_base_mixing=False, validated_cache=None):
    """Check final true polygons, not the raster search approximation."""
    with profile_measure("validate_boards"):
        region = box(0, 0, width, height).buffer(1e-7)
        checked = set()
        cache_scope = (round(float(width), 6), round(float(height), 6), round(float(gap), 6), bool(allow_base_mixing))
        for board in boards:
            if not allow_base_mixing and len({srcs[p["i"]].get("line_only", False) for p in board}) > 1:
                raise ValueError("纯线条 SVG 必须单独开板，不能与其他图片混排")
            signature = tuple((p["i"], p["angle"], p["tx"], p["ty"]) for p in board)
            if signature in checked:
                continue
            checked.add(signature)
            cache_key = (cache_scope, signature) if validated_cache is not None else None
            if cache_key is not None and cache_key in validated_cache:
                continue
            if native_validate_board(srcs, board, width, height, gap, 0.0) is True:
                if cache_key is not None:
                    validated_cache.add(cache_key)
                continue
            polys = []
            for p in board:
                source = srcs[p["i"]]
                poly = affinity.translate(affinity.rotate(source["poly"], p["angle"], origin=(0, 0)), p["tx"], p["ty"])
                frame = affinity.translate(affinity.rotate(source["frame"], p["angle"], origin=(0, 0)), p["tx"], p["ty"])
                if not region.covers(poly) or not region.covers(frame):
                    raise ValueError(f'图片 {source["id"]} 的最终位置越出有效区域')
                polys.append(poly)
            tree = STRtree(polys)
            for i, poly in enumerate(polys):
                for j in tree.query(poly.buffer(gap + 1e-7)):
                    if j <= i:
                        continue
                    other = polys[j]
                    if poly.intersection(other).area > 1e-7 or poly.distance(other) < gap - 1e-6:
                        raise ValueError(f'图片 {srcs[board[i]["i"]]["id"]} 与 {srcs[board[j]["i"]]["id"]} 的最终轮廓间距不足')
            if cache_key is not None:
                validated_cache.add(cache_key)


def _replan_partition(request, srcs, origin, validate, allow_base_mixing=False):
    """Preserve other-class sheets unless the user enables base mixing.

    The complete source/bank indexes stay unchanged. Repeated untouched sheets
    share their placement lists and never rebuild their contour masks.
    """
    if not isinstance(request, dict) or not isinstance(request.get("templates"), list):
        raise ValueError("跨方案重排缺少原始版式")
    by_id = {source["id"]: source for source in srcs}
    parsed = {}
    for template in request["templates"]:
        if not isinstance(template, dict):
            raise ValueError("跨方案重排的原始版式无效")
        ident = str(template.get("id", ""))
        repeat = template.get("repeatCount")
        raw = template.get("placements")
        if not ident or ident in parsed or isinstance(repeat, bool) or not isinstance(repeat, int) or repeat < 1:
            raise ValueError("原始版式编号或生产份数无效")
        if not isinstance(raw, list) or not raw:
            raise ValueError("原始版式不能为空")
        placements = [_placement(item, by_id, origin) for item in raw]
        kinds = {False if allow_base_mixing else srcs[p["i"]].get("line_only", False) for p in placements}
        if len(kinds) != 1:
            raise ValueError("原版式混有纯线条 SVG 和其他图片，请先重新计算以单独开板")
        validate([placements])
        parsed[ident] = (template, placements, kinds.pop())
    source_id, target_id = request.get("sourceTemplateId"), request.get("targetTemplateId")
    if source_id == target_id or source_id not in parsed or target_id not in parsed:
        raise ValueError("跨方案重排的来源或目标版式无效")
    line_only = parsed[source_id][2]
    if line_only != parsed[target_id][2]:
        raise ValueError("纯线条 SVG 与其他图片必须分别开板，不能跨这两类版式移动")
    preserved, preserved_counts, scoped = [], Counter(), []
    for template, placements, kind in parsed.values():
        if kind == line_only:
            scoped.append(template)
        else:
            repeat = template["repeatCount"]
            preserved.extend([placements] * repeat)
            for p in placements:
                preserved_counts[p["i"]] += repeat
    if any(preserved_counts[s["i"]] != s["quantity"] for s in srcs if not allow_base_mixing and s.get("line_only", False) != line_only):
        raise ValueError("未参与跨方案重排的另一类版式 QT 不完整，请先重新计算")
    return dict(request, templates=scoped), line_only, preserved


def _solve(request, *, cache_dir=None, progress=None, resolution=.5):
    prof = NestingProfiler(import_seconds=_IMPORT_SECONDS, script_start=_SCRIPT_START)
    set_profiler(prof)
    t_solve_start = time.perf_counter()
    try:
        return _solve_impl(request, prof, cache_dir=cache_dir, progress=progress, resolution=resolution)
    finally:
        total_sec = time.perf_counter() - t_solve_start
        set_profiler(None)
        if cache_dir is None:
            write_profile_log(ROOT, prof.format_report(total_solve_seconds=total_sec))


def _solve_impl(request, prof, *, cache_dir=None, progress=None, resolution=.5):
    progress = progress or Progress()
    plate_width = _positive(request["plateWidthMm"], "板材宽度")
    plate_height = _positive(request["plateHeightMm"], "板材高度")
    right = max(0, float(request.get("effectiveRightMm", 0)))
    width = min(_positive(request["effectiveWidthMm"], "有效宽度"), plate_width - right)
    height = min(_positive(request["effectiveHeightMm"], "有效高度"), plate_height)
    if width <= 0 or not math.isfinite(right):
        raise ValueError("有效区域右侧距无效")
    gap = max(0, float(request.get("spacingMm", 3)))
    if not math.isfinite(gap):
        raise ValueError("图片间距无效")
    left, top = plate_width - right - width, (plate_height - height) / 2
    cache = Path(cache_dir) if cache_dir else _cache_directory()
    cache.mkdir(parents=True, exist_ok=True)
    args = SimpleNamespace(board_width=width, board_height=height, gap=gap, margin=0.,
                           resolution=resolution, rotation_step=15, runs=3, lookahead=1, seed=0)
    srcs, bank, excluded, warnings, requested = [], MaskBank(), [], [], []
    isolated = {}
    template_repack = request.get("templateRepack")
    append_boards = request.get("appendBoards")
    sources_by_digest = {}
    items = request.get("items", [])
    for item in items:
        qty = int(item.get("quantity", 1))
        if qty > 0:
            requested.append((str(item["id"]), qty))
    progress.emit("geometry", "读取唯一图片轮廓，QT 共用轮廓缓存", 0, len(items), 2, True)
    angles48_count = 0
    angles24_count = 0
    vertex_counts = []
    with profile_stage("geometry"):
        for item_index, item in enumerate(items):
            if int(item.get("quantity", 1)) <= 0:
                continue
            ident = str(item["id"])
            try:
                source = _source(item, len(srcs), cache)
                vertex_counts.append(len(source["polygon"]))
                mask_key = (source["digest"], args.resolution)
                if mask_key not in sources_by_digest:
                    # tools cache keys traditionally use source name and file
                    # size. Use the contour/frame content hash as that name so
                    # changing a path without changing its text length cannot
                    # accidentally reuse old geometry.
                    mask_source = dict(source, i=0, name=source["digest"])
                    # Concave outlines can interlock at intermediate orientations.
                    # Keep the established convex search, and refine only shapes
                    # with usable notches. Every QT still shares one mask bank.
                    concavity = source["poly"].convex_hull.area - source["area"]
                    step = 7.5 if concavity > max(1e-6, source["area"] * .001) else args.rotation_step
                    angles = [index * step for index in range(round(360 / step))]
                    if len(angles) > 24:
                        angles48_count += 1
                    else:
                        angles24_count += 1
                    def mask_progress(_index, angle_no, count):
                        progress.emit("geometry", f"图片 {ident}：生成旋转轮廓 {angle_no}/{count}；其余 QT 复用", item_index, len(items), 2 + 23 * (item_index + angle_no / count) / max(1, len(items)))
                    masks = make_masks([mask_source], cache, args.resolution, angles, gap, mask_progress)[0]
                    sources_by_digest[mask_key] = masks
                masks = sources_by_digest[mask_key]
                usable = [m for m in masks if m["frame_width"] <= width + 1e-7 and m["frame_height"] <= height + 1e-7]
                if not usable:
                    placement = _single_sheet_placement(source, width, height)
                    if placement is None:
                        raise ValueError("图片尺寸超出单块板材有效区域，任意旋转角度均无法放入")
                    if template_repack is not None or append_boards:
                        raise ValueError("图片仅能按精确角度独立开板，当前固定版面操作无法重排")
                    isolated[source['i']] = placement
                srcs.append(source)
                bank[source["i"]] = usable
            except MemoryError:
                # Memory pressure belongs to the job, not to this artwork. The
                # public wrapper retries all sources together at the tool's 1 mm
                # fallback resolution rather than marking valid artwork invalid.
                raise
            except Exception as exc:
                excluded.append(dict(id=ident, reason=str(exc)))
            progress.emit("geometry", f"已处理 {item_index + 1}/{len(items)} 种图片；只缓存基础轮廓", item_index + 1, len(items), 2 + 23 * (item_index + 1) / max(1, len(items)))

    quantities = [source["quantity"] for source in srcs]
    total = sum(quantities)
    objective = request.get("objective", "least-material")
    if template_repack is not None and append_boards:
        raise ValueError('跨方案重排与固定版面追加不能同时执行')
    allow_base_mixing = request.get("allowBaseMixing") is True
    strategy = "combined" if objective in ("combined", "least-combined") else ("uniform" if objective == "least-cutting" else "material")
    vc_sorted = sorted(vertex_counts)
    v_summary = (
        f"{vc_sorted[0]}/{vc_sorted[len(vc_sorted)//2]}/{vc_sorted[-1]}/{sum(vc_sorted)}"
        if vc_sorted else "0/0/0/0"
    )
    prof.meta.update(
        strategy="template-repack" if template_repack is not None else strategy,
        objective=objective,
        board=f"{width:.1f}x{height:.1f}mm",
        gap=gap,
        resolution=args.resolution,
        allowBaseMixing=allow_base_mixing,
        uniqueItems=len(srcs),
        totalQt=total,
        angles48Count=angles48_count,
        angles24Count=angles24_count,
        verticesSummary=v_summary,
        baselineReused=[],
    )
    combined_diagnostics = {}
    boards = []
    validated_cache = set()
    validate_all = lambda pages: _validate_boards(srcs, pages, width, height, gap, allow_base_mixing, validated_cache)
    progress.emit("search", "开始搜索：" + ("综合最少，先减少板数，再减少切割方案，比较基线后补排余隙并重组版式" if strategy == "combined" else ("切割方案优先，先排满模板再按 QT 配比复用" if strategy == "uniform" else "节省板材，每板多角度试排后选放入数量最多的方案")), 0, total, 25, True)
    if template_repack is not None:
        if excluded:
            raise ValueError('跨方案重排的完整 QT 包含无效图片，结果未提交：' + '; '.join(item['id'] + '：' + item['reason'] for item in excluded))
        if not srcs:
            raise ValueError('跨方案重排没有有效图片')
        scoped, line_only, preserved = _replan_partition(
            template_repack, srcs, (left, top),
            validate_all,
            allow_base_mixing=allow_base_mixing)
        scoped_quantities = [quantity if allow_base_mixing or source["line_only"] == line_only else 0
                             for source, quantity in zip(srcs, quantities)]
        def replan_progress(detail, done, count):
            progress.emit("search", _search_detail(detail, bank), done, count, 25 + 65 * done / max(1, count))
        boards = pack_template_replan(dict(srcs=srcs, bank=bank, quantities=scoped_quantities), args,
                                      scoped, origin=(left, top), objective=objective,
                                      validate=validate_all,
                                      progress=replan_progress)
        boards.extend(preserved)
    tail_quantities = [0 if i in isolated else count for i, count in enumerate(quantities)]
    if append_boards:
        boards, tail_quantities = append_to_fixed_boards(
            srcs, bank, quantities, append_boards, args, (left, top), allow_base_mixing, validate_all,
            lambda index, count: progress.emit("search", f"正在搜索原板余隙 {index + 1}/{count}", index, count, 25))
    if srcs and template_repack is None:
        initial_threshold = request.get('initialTailThresholdPercent')
        # Keep global source indexes and a single native MaskBank. A zero QT
        # removes the other class from every baseline, tail repair and template
        # recombination without rebuilding masks or expanding QT into sources.
        completed = total - sum(tail_quantities)
        for line_only in ((False,) if allow_base_mixing else (False, True)):
            group_quantities = [quantity if allow_base_mixing or source["line_only"] == line_only else 0
                                for source, quantity in zip(srcs, tail_quantities)]
            group_total = sum(group_quantities)
            label = "底座与其他图片混排" if allow_base_mixing else ("纯线条 SVG 独立板材" if line_only else "其他图片板材")
            group_job = dict(srcs=srcs, bank=bank, quantities=group_quantities)

            def group_progress(detail, done, count):
                fraction = max(0., min(1., done / max(1, count)))
                progress.emit("search", _search_detail(label + "：" + detail, bank),
                              completed + int(group_total * fraction), total,
                              25 + 65 * (completed + group_total * fraction) / max(1, total))

            progress.emit("search", f"{label}：{group_total} 张；共用唯一轮廓缓存",
                          completed, total, 25 + 65 * completed / max(1, total), True)
            group_key = _baseline_key(args, srcs, group_quantities, allow_base_mixing, line_only)
            validate_group = validate_all
            dense, finished = None, False
            if sum(n > 0 for n in group_quantities) >= 2 and not append_boards and not isolated:
                dense_key = hashlib.sha256(json.dumps(
                    [group_key, initial_threshold, left, top]).encode()).hexdigest()[:24]
                dense, finished = _dense_candidate(cache, dense_key, group_job, args, validate_group)
                if dense:
                    # These baselines include tail finishing. Don't mix them
                    # with raw baselines for other thresholds or fixed boards.
                    group_key = dense_key
                    group_job['denseRun'] = True
                    group_progress('复用已校验的密排版式' if finished else '高数量款式已排满，核对剩余版式',
                                   group_total if strategy == "uniform" else 0, group_total)
                if finished:
                    prof.meta["baselineReused"].append("dense")
            if not group_total:
                group_boards = []
            elif strategy == "combined":
                precomputed = {}
                reused_core = None
                for base_name in ("uniform", "material"):
                    cached_boards, cached_core = _load_baseline_cache(cache, group_key, base_name)
                    if cached_boards is not None:
                        precomputed[base_name] = cached_boards
                        reused_core = reused_core or cached_core
                        prof.meta["baselineReused"].append(base_name)
                if dense:
                    precomputed.setdefault("uniform", dense)
                    if "material" not in precomputed:
                        precomputed["material"] = pack_material_boards(
                            srcs, bank, group_quantities, args, max_sheets=len(dense) - 1) or dense
                group_boards = pack_combined_boards(
                    group_job, args, group_progress, origin=(left, top),
                    validate=validate_group, precomputed=precomputed or None)
                if reused_core is not None and isinstance(bank, MaskBank) and not hasattr(bank, "_native_status"):
                    bank._native_status = dict(reused_core)
                combined_diagnostics["mixed" if allow_base_mixing else ("lineOnly" if line_only else "other")] = group_job.get("combinedDiagnostics", {})
            elif strategy == "uniform":
                def uniform_progress(template, repeat, count, remaining):
                    group_progress(f"方案 {template + 1}：尝试复用 {repeat} 块，单板已放 {count} 张；尚余 {remaining} 张",
                                   group_total - remaining, group_total)
                group_boards = dense
                if not group_boards:
                    group_boards, _, _ = pack_uniform_boards(group_job, args, uniform_progress)
                    validate_group(group_boards)
                    group_boards = tighten_strategy_baseline(group_job, args, group_boards, strategy, validate_group, (left, top))
                    _save_baseline_cache(cache, group_key, "uniform", group_boards, core_status(bank))
            else:
                def material_progress(board, attempt, count, remaining):
                    group_progress(f"第 {board + 1} 块板材，第 {attempt} 次试排：当前放入 {count} 张；尚余 {remaining} 张",
                                   group_total - remaining - count, group_total)
                group_boards = pack_material_boards(srcs, bank, group_quantities, args, progress=material_progress,
                                                    max_sheets=len(dense) - 1 if dense else None)
                if group_boards:
                    validate_group(group_boards)
                    group_boards = tighten_strategy_baseline(group_job, args, group_boards, strategy, validate_group, (left, top))
                    if not dense:
                        _save_baseline_cache(cache, group_key, "material", group_boards, core_status(bank))
                else:
                    group_boards = dense
            using_dense = dense is not None and group_boards == dense
            reuse_finished = using_dense and finished
            if initial_threshold is not None and not append_boards and not reuse_finished:
                group_progress('回溯合并尾板', group_total, group_total)
                group_boards = backtrack_initial_tail(
                    group_job, args, group_boards, validate_group,
                    max(0., min(100., initial_threshold)) / 100,
                )
            if group_boards and not reuse_finished:
                group_progress('按顺序压紧轮廓，优先补满前板', group_total, group_total)
                group_boards = fill_in_order(group_job, args, group_boards, validate_group, (left, top))
                if not append_boards:
                    group_progress('按实际刀线挪动相邻图案，补排前板并收拢尾板', group_total, group_total)
                    with profile_stage('search.tighten_contours'):
                        group_boards = tighten_contours(group_job, args, group_boards, validate_group, (left, top))
                if using_dense:
                    _validate_complete(srcs, group_quantities, group_boards, validate_group)
                    _save_baseline_cache(cache, group_key, "dense", group_boards, core_status(bank))
            if group_boards and dense and strategy == "material":
                _save_baseline_cache(cache, group_key, strategy, group_boards, core_status(bank))
            if group_boards and strategy == "combined":
                group_job['combinedDiagnostics']['final'] = CuttingScore(srcs, (left, top)).metrics(group_boards)
            boards.extend(group_boards)
            placed = Counter(p['i'] for board in group_boards for p in board)
            for source, qty in zip(srcs, quantities):
                if not allow_base_mixing and source['line_only'] != line_only:
                    continue
                i = source['i']
                remaining = (qty if i in isolated else group_quantities[i]) - placed[i]
                if remaining > 0:
                    placement = isolated.get(i) or _single_sheet_placement(source, width, height)
                    if placement is None:
                        raise ValueError(f'图片 {source["id"]} 未通过独立开板校验')
                    boards.extend([[placement]] * remaining)
            completed += group_total
    progress.emit("validation", "验证真实轮廓间距、完整图片边界和 QT 数量", total, total, 93, True)
    validate_all(boards)
    counts, placements, frame_origins = Counter(), [], {}
    for sheet_index, board in enumerate(boards):
        for p in board:
            source = srcs[p["i"]]
            ident = source["id"]
            frame_key = (source["digest"], p["angle"])
            if frame_key not in frame_origins:
                frame = affinity.rotate(source.get("render_frame", source["frame"]), p["angle"], origin=(0, 0))
                frame_origins[frame_key] = frame.bounds[:2]
            min_x, min_y = frame_origins[frame_key]
            placements.append(dict(id=_qt_id(ident, counts[ident]), sheetIndex=sheet_index,
                                   xMm=left + p["tx"] + min_x, yMm=top + p["ty"] + min_y,
                                   widthMm=source["width"], heightMm=source["height"], rotationDeg=p["angle"]))
            counts[ident] += 1
    for source in srcs:
        if counts[source["id"]] != source["quantity"]:
            raise ValueError(f'图片 {source["id"]} 的 QT 数量校验失败')
    unplaced = [_qt_id(ident, ordinal) for ident, qty in requested for ordinal in range(counts[ident], qty)]
    area = sum(source["area"] * counts[source["id"]] for source in srcs)
    search_core = core_status(bank)
    if search_core.get("reason"):
        warnings.append("搜索核心回退说明：" + str(search_core["reason"]))
    if search_core.get("backend") == "rust":
        core_label = f"Rust 位图 · {search_core.get('threads', 1)} 线程"
    elif search_core.get("backend") == "mixed":
        core_label = "Rust / Python 回退"
    else:
        core_label = "Python 搜索"
    progress.emit("completed", f"计算完成：{len(placements)} 张，{len(boards)} 块板材；{core_label}", len(placements), len(placements) + len(unplaced), 100, True)
    distinct_templates = len({tuple(sorted((p["i"], p["angle"], round(p["tx"], 5), round(p["ty"], 5)) for p in b)) for b in boards})
    prof.meta.update(
        sheetsUsed=len(boards),
        templates=distinct_templates,
        placed=len(placements),
        unplaced=len(unplaced),
        utilization=f"{(area / (len(boards) * width * height) * 100.0) if boards else 0.0:.1f}%",
        coreLabel=core_label,
    )
    result = dict(placements=placements, unplaced=unplaced, sheetsUsed=len(boards),
                utilization=area / (len(boards) * width * height) if boards else 0,
                algorithm="tools/" + ("template-repack（整款数量迁移，固定落点与余隙补排）" if template_repack is not None else ("combined（综合最少，先减少板数，再减少切割方案 · 余隙补排与版式重组）" if strategy == "combined" else ("uniform（切割方案优先，重复统一版式）" if strategy == "uniform" else "material（节省板材，单板尽量多放）"))) + " · " + core_label,
                excludedItems=excluded, warnings=warnings, searchCore=search_core)
    if combined_diagnostics:
        result['combinedDiagnostics'] = (next(iter(combined_diagnostics.values()))
                                         if len(combined_diagnostics) == 1 else dict(groups=combined_diagnostics))
    return result


def solve(request, *, cache_dir=None, progress=None):
    progress = progress or Progress()
    try:
        return _solve(request, cache_dir=cache_dir, progress=progress)
    except MemoryError:
        # Leave the handler before retrying: its active exception traceback
        # retains _solve's original mask bank and native search buffers.
        pass
    import gc
    gc.collect()
    detail = "0.5 mm 轮廓缓存内存不足，按 tools 原有策略改用 1 mm 栅格重新计算；旋转步进和图片间距不变"
    progress.emit("geometry", detail, force=True)
    result = _solve(request, cache_dir=cache_dir, progress=progress, resolution=1.)
    result["warnings"].append(detail)
    return result


def main():
    try:
        envelope = json.load(sys.stdin)
        # Third-party progress and CLI prints must never corrupt stdout JSON.
        with contextlib.redirect_stdout(sys.stderr):
            result = solve(envelope.get("request", envelope))
        json.dump(result, sys.stdout, ensure_ascii=True)
        return 0
    except (Exception, SystemExit) as exc:
        json.dump(dict(ok=False, error=dict(engine="local-tools", message=str(exc))), sys.stdout, ensure_ascii=True)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
