"""Shared contour masks and single-board search for local nesting.

The production adapter supplies millimetre polygons. SVG parsing and legacy
standalone GUI/CLI export are deliberately outside the runtime search core.
"""
from collections import Counter
from pathlib import Path
import hashlib
import math
import os
import pickle
import random

# Apply before importing NumPy. Native pools would add per-thread buffers
# while Rust already limits its own parallel angle searches.
for _thread_env in ('OPENBLAS_NUM_THREADS', 'OMP_NUM_THREADS', 'MKL_NUM_THREADS'):
    os.environ[_thread_env] = '1'

import cv2
import numpy as np
import shapely
from shapely import affinity
from shapely.geometry import box as shapely_box
from shapely.strtree import STRtree
from nesting_rust import (
    MASK_EXTRA_PAD,
    MaskBank,
    collision_grid,
    dispatch,
    dispatch_batch,
    filter_variants,
    native_compact_board,
    native_validate_board,
    validated_occupancy,
)
from nesting_profile import profile_inc, profile_measure, profile_stage

ORTHO_HORIZONTAL = (0.0, 180.0)
ORTHO_VERTICAL = (90.0, 270.0)
ORTHO_ALL = (0.0, 90.0, 180.0, 270.0)
ORTHO_PAIRS = (ORTHO_VERTICAL, ORTHO_HORIZONTAL)
MAX_LOOKAHEAD_TYPES = 6


def is_orthogonal_angle(angle):
    rem = float(angle) % 90.0
    return rem < 1e-4 or abs(rem - 90.0) < 1e-4


def non_orthogonal_count(board):
    return sum(0 if is_orthogonal_angle(p['angle']) else 1 for p in board)


def board_quality_key(board, srcs_by_id):
    """Maximize board utilization (contour area), then piece count, then orthogonal neatness."""
    non_ortho = non_orthogonal_count(board)
    distinct_angles = len({round(float(p['angle']) % 360.0, 2) for p in board})
    area = sum(srcs_by_id[p['i']]['area'] for p in board)
    return round(area, 4), len(board), -non_ortho, -distinct_angles


def select_best_board(candidates, srcs_by_id, ortho_area_tolerance=0.015):
    """Pick the densest board, preferring orthogonal layouts when area is within tolerance.

    Each candidate is a ``(placed, ...)`` tuple whose first item is the board.
    """
    best = max(candidates, key=lambda item: board_quality_key(item[0], srcs_by_id))
    if non_orthogonal_count(best[0]) == 0:
        return best
    best_area = sum(srcs_by_id[p['i']]['area'] for p in best[0])
    ortho = [item for item in candidates if item[0] and non_orthogonal_count(item[0]) == 0]
    if not ortho:
        return best
    best_ortho = max(ortho, key=lambda item: board_quality_key(item[0], srcs_by_id))
    ortho_area = sum(srcs_by_id[p['i']]['area'] for p in best_ortho[0])
    if ortho_area >= best_area * (1.0 - ortho_area_tolerance) - 1e-7:
        return best_ortho
    return best

# Keep the Python reference/fallback single-threaded.
cv2.setNumThreads(1)
cv2.ocl.setUseOpenCL(False)


def _rasterize_guard(guard, width, height, res):
    """Conservatively rasterize a buffered Shapely polygon via OpenCV fillPoly.

    Coordinates map cell center ((x + 0.5) * res, (y + 0.5) * res) to pixel
    (x, y) with 1/16-pixel subpixel precision (shift=4) plus a 1-pixel border
    outline so every covered cell center stays marked. Final true-polygon
    validation still runs in Shapely at continuous millimetre precision.
    """
    mask = np.zeros((height, width), dtype=np.uint8)
    geoms = list(guard.geoms) if hasattr(guard, 'geoms') else [guard]
    scale = 16.0
    contours = []
    for geom in geoms:
        if geom.is_empty or not hasattr(geom, 'exterior'):
            continue
        coords = np.asarray(geom.exterior.coords, dtype=np.float64)
        if len(coords) < 3:
            continue
        pts = np.round((coords[:, :2] / res - 0.5) * scale).astype(np.int32)
        contours.append(pts.reshape(-1, 1, 2))
    if contours:
        cv2.fillPoly(mask, contours, 1, lineType=cv2.LINE_8, shift=4)
    return mask


def _guard_buffer_radius(gap, res):
    """Minimum mathematically safe per-side raster guard radius.

    By the triangle inequality on a square grid of spacing ``res``, any two
    polygons whose ``gap/2 + res*sqrt(2)/2`` guards share no cell center are
    separated by at least ``gap``. Add exact upper bounds for quad_segs=16
    arc-chord sagitta and 1/16-pixel OpenCV fillPoly quantization.
    """
    half_diag = res * math.sqrt(2) / 2
    sagitta = (gap / 2 + half_diag) * 0.005
    subpixel = res * 0.045
    return gap / 2 + half_diag + max(MASK_EXTRA_PAD, sagitta + subpixel) + 1e-6


def make_masks(srcs, out, res, angles, gap, progress=None):
    digest = hashlib.sha1('|'.join(f"{s['name']}:{Path(s['file']).stat().st_size}" for s in srcs).encode()).hexdigest()[:12]
    # Version the format: p3 uses tightened MASK_EXTRA_PAD and single-step guard.
    frame_version = 'frame_v2_' if any(s.get('frame') is not None for s in srcs) else ''
    cache = out / f'masks_u8_p3_{frame_version}{res}_{len(angles)}_g{gap}_{digest}.pkl'
    if cache.exists():
        # Load through a file handle so Python does not keep both the raw
        # pickle bytes and the unpickled object in memory at the same time.
        try:
            with profile_measure("make_masks_cache_load"):
                with cache.open('rb') as f:
                    loaded = MaskBank(pickle.load(f))
            profile_inc("mask_cache_hit")
            return loaded
        except (MemoryError, EOFError, pickle.UnpicklingError, ValueError, OSError) as exc:
            print(f'WARNING: mask cache {cache.name} cannot be loaded ({type(exc).__name__}); rebuilding.', flush=True)
            try:
                cache.unlink()
            except OSError:
                pass
            # Let the adapter select a coarser grid when this cache is too
            # large for the current Python process.
            if isinstance(exc, MemoryError):
                raise
    profile_inc("mask_cache_miss")
    masks = build_masks(srcs, res, angles, gap, _guard_buffer_radius(gap, res), progress)
    with cache.open('wb') as f:
        pickle.dump(dict(masks), f, protocol=pickle.HIGHEST_PROTOCOL)
    return masks


def build_masks(srcs, res, angles, gap, guard_radius, progress=None):
    """Build in memory so trial-only guards never enter the production mask cache."""
    all_masks = {}
    padding = gap / 2 + MASK_EXTRA_PAD
    with profile_measure("make_masks_build"):
        for s in srcs:
            poly = s['poly']
            frame_geom = s.get('frame')
            items = []
            for angle_index, a in enumerate(angles):
                rp = affinity.rotate(poly, a, origin=(0, 0))
                if frame_geom is not None:
                    frame = affinity.rotate(frame_geom, a, origin=(0, 0))
                    fx, fy, fx1, fy1 = frame.bounds
                    bx, by, bx1, by1 = fx - padding, fy - padding, fx1 + padding, fy1 + padding
                    frame_size = dict(frame_width=fx1 - fx, frame_height=fy1 - fy)
                else:
                    # Exact original bounds: buffered arc extremes need not hit the axes.
                    bx, by, bx1, by1 = rp.buffer(padding, quad_segs=16).bounds
                    frame_size = {}
                width, height = math.ceil((bx1 - bx) / res), math.ceil((by1 - by) / res)
                local_rp = affinity.translate(rp, -bx, -by)
                guard = local_rp.buffer(guard_radius, quad_segs=16)
                mask = _rasterize_guard(guard, width, height, res)
                items.append(dict(angle=a, bx=bx, by=by, w=width, h=height, mask=mask, **frame_size))
                if progress:
                    progress(s['i'], angle_index + 1, len(angles))
            all_masks[s['i']] = items
    return MaskBank(all_masks)


def _first_legal_position(occ, mask, start_origin=None):
    """Search top-to-bottom, retrying smaller strips on OpenCV allocation failure."""
    h, w = mask.shape
    result_rows = occ.shape[0] - h + 1
    result_cols = occ.shape[1] - w + 1
    first_x, first_y = start_origin or (0, 0)
    if first_x >= result_cols or first_y >= result_rows:
        return None
    if start_origin is not None and not np.any(np.logical_and(
            occ[first_y:first_y + h, first_x:first_x + w], mask)):
        return first_x, first_y
    # Bound each correlation result to about 256 KiB. Adjacent strips overlap
    # by h-1 input rows so every legal origin is tested exactly once.
    strip_rows = min(result_rows, max(1, 65536 // result_cols))
    start = first_y
    while start < result_rows:
        count = min(strip_rows, result_rows - start)
        try:
            corr = cv2.matchTemplate(occ[start:start + count + h - 1], mask, cv2.TM_CCORR)
        except cv2.error as exc:
            if exc.code != -4:
                raise
            if strip_rows == 1:
                # Last resort requires only one product-sized boolean array,
                # and tests precisely the same raster collision condition.
                for y in range(start, result_rows):
                    for x in range(first_x if y == first_y else 0, result_cols):
                        if not np.any(np.logical_and(occ[y:y + h, x:x + w], mask)):
                            return x, y
                return None
            strip_rows = max(1, strip_rows // 2)
            continue
        for row in range(count):
            row_x = first_x if start + row == first_y else 0
            xs = np.flatnonzero(corr[row, row_x:] < .5)
            if len(xs):
                return row_x + int(xs[0]), start + row
        del corr
        start += count
    return None


def first_spot(occ, item, res, weight, mode, max_origin=None, min_origin=None):
    h, w = item['h'], item['w']
    if max_origin is not None:
        max_x, max_y = max_origin
        if max_x < 0 or max_y < 0:
            return None
        # Padding exists outside the physical sheet solely for collision
        # masks. Restrict the origins using the exact rotated image frame.
        occ = occ[:max_y + h, :max_x + w]
    if h > occ.shape[0] or w > occ.shape[1]:
        return None
    position = _first_legal_position(occ, item['mask'], min_origin)
    if position is None:
        return None
    x, y = position
    if mode == 'bl':
        score = y + .65 * h + weight * x
    elif mode == 'top':
        score = y + h + weight * x
    else:
        score = y + .35 * h + weight * x
    return score, x, y


def _pack_one_python(srcs, bank, remaining, board_w, board_h, gap, margin, res, seed, mode='top', order_mode='small', lookahead=1, progress=None, initial_occupancy=None, allowed_angles=None):
    rng = random.Random(seed)
    grid_origin, cols, rows = collision_grid(srcs, board_w, board_h, gap, margin, res)
    seed_occupancy = validated_occupancy(initial_occupancy, rows, cols)
    occ = np.zeros((rows, cols), dtype=np.uint8) if seed_occupancy is None else np.array(seed_occupancy, dtype=np.uint8, order='C', copy=True)
    if order_mode == 'small':
        order = sorted(srcs, key=lambda s: s['area'])
    elif order_mode == 'large':
        order = sorted(srcs, key=lambda s: -s['area'])
    elif order_mode == 'random':
        order = list(srcs)
        rng.shuffle(order)
    elif order_mode == 'balanced':
        order = sorted(srcs, key=lambda s: -remaining[s['i']])
    elif order_mode == 'input':
        order = list(srcs)
    else:
        order = sorted(srcs, key=lambda s: s['area'] * (.7 + .6 * rng.random()))
    placed, failed = [], set()
    # Occupancy only grows on one sheet. Every origin preceding the last
    # legal one stays blocked; an orientation with no position stays blocked
    # too. Reset per sheet/trial and share only identical mask objects.
    first_origins = {}
    weight = .002 + rng.random() * .014
    while True:
        choices = []
        for s in order:
            i = s['i']
            if remaining[i] <= 0 or i in failed:
                continue
            options = []
            for it in filter_variants(bank[i], allowed_angles):
                mask_key = id(it)
                if mask_key in first_origins and first_origins[mask_key] is None:
                    continue
                max_origin = None
                if 'frame_width' in it:
                    max_origin = (math.floor((board_w - 2 * margin - it['frame_width'] + 1e-7) / res),
                                  math.floor((board_h - 2 * margin - it['frame_height'] + 1e-7) / res))
                loc = first_spot(occ, it, res, weight, mode, max_origin,
                                 first_origins.get(mask_key, (0, 0)))
                first_origins[mask_key] = (loc[1], loc[2]) if loc is not None else None
                if loc is not None:
                    options.append((loc, it))
            if options:
                loc, it = min(options, key=lambda p: p[0][0])
                choices.append((loc[0], s, loc, it))
                if len(choices) >= lookahead:
                    break
            else:
                failed.add(i)
        if not choices:
            break
        _, s, loc, it = min(choices, key=lambda p: p[0])
        _, x, y = loc
        occ[y:y + it['h'], x:x + it['w']] |= it['mask']
        tx = grid_origin + x * res - it['bx']
        ty = grid_origin + y * res - it['by']
        placed.append(dict(i=s['i'], angle=it['angle'], tx=tx, ty=ty))
        remaining[s['i']] -= 1
        if progress:
            progress(len(placed), sum(remaining))
    return placed


def pack_one(srcs, bank, remaining, board_w, board_h, gap, margin, res, seed, mode='top', order_mode='small', lookahead=1, progress=None, initial_occupancy=None, allowed_angles=None):
    """Both strategies share this seam; Python remains the reference solver."""
    extra = {} if allowed_angles is None else dict(allowed_angles=allowed_angles)
    return dispatch(_pack_one_python, srcs, bank, remaining, board_w, board_h,
                    gap, margin, res, seed, mode, order_mode, lookahead, progress, initial_occupancy, **extra)


def pack_batch(bank, specs):
    """Run multiple independent single-board searches in parallel in the Rust core."""
    return dispatch_batch(_pack_one_python, bank, specs)


def pack_one_columns(srcs, bank, remaining, board_w, board_h, gap, margin, res, seed,
                     mode='top', order_mode='small', lookahead=1, progress=None, allowed_angles=None):
    """Search an empty board down columns using the original immutable masks.

    Row scoring tends to choose short, wide orientations even when a full
    column layout holds more. Search the transposed board, then rigidly rotate
    the complete result back into the original board. This is not reflection:
    (x, y) becomes (board_w - y, x). Gap and symmetric margins are preserved.
    Seeded/manual occupancy is intentionally unsupported by this candidate.
    """
    trial_remaining = list(remaining)
    extra = {} if allowed_angles is None else dict(
        allowed_angles=tuple((float(angle) - 90.0) % 360.0 for angle in allowed_angles))
    placed = pack_one(srcs, bank, trial_remaining, board_h, board_w, gap, margin, res,
                      seed, mode, order_mode, lookahead, progress, **extra)
    columns = [dict(p, angle=(p['angle'] + 90) % 360,
                    tx=board_w - p['ty'], ty=p['tx']) for p in placed]
    # Commit the quantities only after the complete transform succeeds.
    remaining[:] = trial_remaining
    return columns


def _has_angle_variants(srcs, bank, remaining):
    return any(remaining[s['i']] > 0 and len(bank[s['i']]) > 2 for s in srcs)


def _mask_occupancy(srcs, bank, placed, board_w, board_h, gap, margin, res):
    """Build exact raster occupancy from grid-aligned placements using cached masks."""
    grid_origin, cols, rows = collision_grid(srcs, board_w, board_h, gap, margin, res)
    occ = np.zeros((rows, cols), dtype=np.uint8)
    by_angle = {}
    for p in placed:
        i = p['i']
        ang = round(float(p['angle']) % 360.0, 4)
        key = (i, ang)
        if key not in by_angle:
            by_angle[key] = next(
                (m for m in bank[i] if round(float(m['angle']) % 360.0, 4) == ang), None)
        item = by_angle[key]
        if item is None:
            return None
        fx = (p['tx'] + item['bx'] - grid_origin) / res
        fy = (p['ty'] + item['by'] - grid_origin) / res
        x = int(round(fx))
        y = int(round(fy))
        if abs(fx - x) > 1e-4 or abs(fy - y) > 1e-4:
            return None
        h, w = item['h'], item['w']
        if x < 0 or y < 0 or x + w > cols or y + h > rows:
            return None
        occ[y:y + h, x:x + w] |= item['mask']
    return occ


def rasterize_placements(srcs, placed, board_w, board_h, gap, margin, res, bank=None):
    """Build conservative raster occupancy for both grid-aligned and continuous placements."""
    if bank is not None:
        fast = _mask_occupancy(srcs, bank, placed, board_w, board_h, gap, margin, res)
        if fast is not None:
            profile_inc("rasterize_fast")
            return fast
    profile_inc("rasterize_slow")
    with profile_measure("rasterize_placements_slow"):
        origin, cols, rows = collision_grid(srcs, board_w, board_h, gap, margin, res)
        occ = np.zeros((rows, cols), dtype=np.uint8)
        guard_radius = _guard_buffer_radius(gap, res)
        gr_key = round(float(guard_radius), 6)
        inv_res = 1.0 / res
        for p in placed:
            i = p['i']
            src = srcs[i]
            ang = round(float(p['angle']) % 360.0, 6)
            gcache = src.get('_raster_guards')
            if gcache is None:
                gcache = {}
                src['_raster_guards'] = gcache
            gkey = (ang, gr_key)
            cached = gcache.get(gkey)
            if cached is None:
                rotated = affinity.rotate(src['poly'], p['angle'], origin=(0, 0))
                guard_poly = rotated.buffer(guard_radius, quad_segs=16)
                geoms = list(guard_poly.geoms) if hasattr(guard_poly, 'geoms') else [guard_poly]
                rings = []
                for geom in geoms:
                    if geom.is_empty or not hasattr(geom, 'exterior'):
                        continue
                    coords = np.asarray(geom.exterior.coords, dtype=np.float64)
                    if len(coords) >= 3:
                        rings.append(coords[:, :2].copy())
                cached = (guard_poly.bounds, tuple(rings))
                gcache[gkey] = cached
            (b0, b1, b2, b3), rings = cached
            tx = p['tx']
            ty = p['ty']
            x0 = max(0, math.floor((b0 + tx - origin) * inv_res))
            y0 = max(0, math.floor((b1 + ty - origin) * inv_res))
            x1 = min(cols, math.ceil((b2 + tx - origin) * inv_res))
            y1 = min(rows, math.ceil((b3 + ty - origin) * inv_res))
            if x0 >= x1 or y0 >= y1 or not rings:
                continue
            dx = tx - (origin + x0 * res)
            dy = ty - (origin + y0 * res)
            sub = occ[y0:y1, x0:x1]
            for ring in rings:
                pts = np.round(((ring + (dx, dy)) * inv_res - 0.5) * 16.0).astype(np.int32).reshape(-1, 1, 2)
                cv2.fillPoly(sub, [pts], 1, lineType=cv2.LINE_8, shift=4)
        return occ


def _board_geometry_valid(srcs, board, board_w, board_h, gap, margin):
    """Exact contour, frame, and pairwise spacing validation for a single board."""
    with profile_measure("validate_board_geometry"):
        if not board:
            return True
        if any('poly' not in srcs[p['i']] for p in board):
            return False
        native_ok = native_validate_board(srcs, board, board_w, board_h, gap, margin)
        if native_ok is not None:
            return native_ok
        region = shapely_box(margin, margin, board_w - margin, board_h - margin).buffer(1e-7)
        polys = []
        for p in board:
            src = srcs[p['i']]
            poly = affinity.translate(affinity.rotate(src['poly'], p['angle'], origin=(0, 0)), p['tx'], p['ty'])
            if not region.covers(poly):
                return False
            if src.get('frame') is not None:
                frame = affinity.translate(affinity.rotate(src['frame'], p['angle'], origin=(0, 0)), p['tx'], p['ty'])
                if not region.covers(frame):
                    return False
            polys.append(poly)
        tree = STRtree(polys)
        for idx, poly in enumerate(polys):
            for other_idx in tree.query(poly.buffer(gap + 1e-7)):
                if other_idx > idx:
                    other = polys[other_idx]
                    if poly.intersection(other).area > 1e-7 or poly.distance(other) < gap - 1e-6:
                        return False
        return True


def compact_board(srcs, placed, board_w, board_h, gap, margin=0.0, *, passes=2):
    """Slide placed pieces toward top-left at continuous true-polygon precision.

    Eliminates the ~0.7-1.1 mm raster guard slack per gap while strictly
    preserving ``distance >= gap + 0.015`` and full frame bounds. Returns
    ``(compacted_placements, total_moved_mm)``.
    """
    with profile_measure("compact_board"):
        native = native_compact_board(srcs, placed, board_w, board_h, gap, margin, passes)
        if native is not None:
            return native
        return _compact_board_impl(srcs, placed, board_w, board_h, gap, margin, passes=passes)


def _compact_board_impl(srcs, placed, board_w, board_h, gap, margin=0.0, *, passes=2):
    n = len(placed)
    if n < 2 or any('poly' not in srcs[p['i']] for p in placed):
        return placed, 0.0
    target_gap = gap + 0.015
    target_gap_sq = target_gap * target_gap
    simp_tol = 0.10
    simp_margin = 2.0 * simp_tol + 0.02
    simp_clear = target_gap + simp_margin
    simp_block = target_gap - simp_margin if gap > 0.0 else -1.0
    min_x_lim = margin + 1e-4
    min_y_lim = margin + 1e-4
    rot_cache = {}
    items = [dict(p) for p in placed]
    polys = []
    spolys = []
    pbboxes = []
    fbounds = []
    for p in items:
        src = srcs[p['i']]
        key = (p['i'], round(float(p['angle']) % 360.0, 6))
        if key not in rot_cache:
            base_simp = src.get('_compact_simp')
            if base_simp is None:
                base_simp = src['poly'].simplify(simp_tol, preserve_topology=True)
                src['_compact_simp'] = base_simp
            rpoly = affinity.rotate(src['poly'], p['angle'], origin=(0, 0))
            rsimp = affinity.rotate(base_simp, p['angle'], origin=(0, 0))
            rbound = (affinity.rotate(src['frame'], p['angle'], origin=(0, 0)).bounds
                      if src.get('frame') is not None else rpoly.bounds)
            rot_cache[key] = (rpoly, rsimp, rbound)
        rpoly, rsimp, rbound = rot_cache[key]
        tx, ty = p['tx'], p['ty']
        poly = affinity.translate(rpoly, tx, ty)
        spoly = affinity.translate(rsimp, tx, ty)
        polys.append(poly)
        spolys.append(spoly)
        pbboxes.append(poly.bounds)
        fbounds.append((rbound[0] + tx, rbound[1] + ty,
                        rbound[2] + tx, rbound[3] + ty))

    inv_s2 = 1.0 / math.sqrt(2.0)
    # Slide purely upward across all items first so horizontal compaction cannot
    # wedge cards by sub-millimetre chamfer friction before they settle upward.
    phase_directions = (((0.0, -1.0),), ((0.0, -1.0), (-1.0, 0.0), (-inv_s2, -inv_s2)))
    total_moved = 0.0

    for p_idx in range(passes):
        pass_moved = 0.0
        directions = phase_directions[0] if p_idx == 0 and passes > 1 else phase_directions[1]
        order = sorted(range(n), key=lambda idx: (pbboxes[idx][1], pbboxes[idx][0]))
        for idx in order:
            for ux, uy in directions:
                fb = fbounds[idx]
                max_d = float('inf')
                if ux < 0.0:
                    max_d = min(max_d, (fb[0] - min_x_lim) / (-ux))
                if uy < 0.0:
                    max_d = min(max_d, (fb[1] - min_y_lim) / (-uy))
                if max_d < 0.12:
                    continue
                bx0, by0, bx1, by1 = pbboxes[idx]
                # Swept bounding box inflated by target_gap filters candidates in O(n) floats.
                sx0 = bx0 + ux * max_d - target_gap - 1e-4
                sy0 = by0 + uy * max_d - target_gap - 1e-4
                sx1 = bx1 + target_gap + 1e-4
                sy1 = by1 + target_gap + 1e-4
                nearby = [
                    (j, polys[j], spolys[j], pbboxes[j]) for j in range(n)
                    if j != idx
                    and pbboxes[j][2] >= sx0 and pbboxes[j][0] <= sx1
                    and pbboxes[j][3] >= sy0 and pbboxes[j][1] <= sy1
                ]
                poly = polys[idx]
                spoly = spolys[idx]
                if not nearby:
                    lo = max_d
                else:
                    # Closest neighbors in the slide direction fail collisions first.
                    cx_ref = 0.5 * (bx0 + bx1)
                    cy_ref = 0.5 * (by0 + by1)
                    nearby.sort(key=lambda entry: -(entry[3][2] * (-ux) + entry[3][3] * (-uy)
                                                    if (ux != 0.0 or uy != 0.0)
                                                    else abs(0.5 * (entry[3][0] + entry[3][2]) - cx_ref)
                                                         + abs(0.5 * (entry[3][1] + entry[3][3]) - cy_ref)))

                    def is_clear(dist):
                        dx_p = ux * dist
                        dy_p = uy * dist
                        cx0 = bx0 + dx_p
                        cy0 = by0 + dy_p
                        cx1 = bx1 + dx_p
                        cy1 = by1 + dy_p
                        cand_simp = None
                        cand_exact = None
                        for _, other_exact, other_simp, ob in nearby:
                            gx = ob[0] - cx1 if ob[0] > cx1 else (cx0 - ob[2] if cx0 > ob[2] else 0.0)
                            gy = ob[1] - cy1 if ob[1] > cy1 else (cy0 - ob[3] if cy0 > ob[3] else 0.0)
                            if gx * gx + gy * gy >= target_gap_sq:
                                continue
                            if cand_simp is None:
                                cand_simp = affinity.translate(spoly, dx_p, dy_p)
                            sd = cand_simp.distance(other_simp)
                            if sd >= simp_clear:
                                continue
                            if sd < simp_block:
                                return False
                            if cand_exact is None:
                                cand_exact = affinity.translate(poly, dx_p, dy_p)
                            if gap > 0.0:
                                if cand_exact.distance(other_exact) < target_gap:
                                    return False
                            else:
                                if cand_exact.intersection(other_exact).area > 1e-7 or cand_exact.distance(other_exact) < target_gap:
                                    return False
                        return True

                    probe = min(max_d, 0.15)
                    if not is_clear(probe):
                        continue
                    lo = probe
                    hi = max_d
                    if hi > lo + 0.05:
                        step = min(max_d, probe * 2.0)
                        while step < max_d and is_clear(step):
                            lo = step
                            step = min(max_d, step * 2.0)
                        if step == max_d and is_clear(max_d):
                            lo = max_d
                            hi = max_d
                        else:
                            hi = step
                        for _ in range(6):
                            if hi - lo <= 0.05:
                                break
                            mid = 0.5 * (lo + hi)
                            if is_clear(mid):
                                lo = mid
                            else:
                                hi = mid
                if lo >= 0.10:
                    dx, dy = ux * lo, uy * lo
                    items[idx]['tx'] += dx
                    items[idx]['ty'] += dy
                    new_poly = affinity.translate(poly, dx, dy)
                    polys[idx] = new_poly
                    spolys[idx] = affinity.translate(spoly, dx, dy)
                    pbboxes[idx] = new_poly.bounds
                    fbounds[idx] = (fb[0] + dx, fb[1] + dy, fb[2] + dx, fb[3] + dy)
                    pass_moved += lo
        total_moved += pass_moved
        if pass_moved < 0.5:
            break
    if total_moved < 0.1:
        return placed, 0.0
    return items, total_moved


def _exact_pocket_fill_one(srcs, bank, placed, remaining, board_w, board_h, gap, margin, order_mode='large'):
    """Try placing one extra piece using exact gap/2 raster clearance (no extra grid guard)."""
    active_ids = [i for i, q in enumerate(remaining) if q > 0]
    if not active_ids or any('poly' not in srcs[p['i']] for p in placed):
        return None
    eff_w = board_w - 2.0 * margin
    eff_h = board_h - 2.0 * margin
    if eff_w <= 0.0 or eff_h <= 0.0:
        return None
    board_area = eff_w * eff_h
    placed_area = sum(srcs[p['i']]['area'] for p in placed)
    cols = int(math.floor(eff_w)) + 1
    rows = int(math.floor(eff_h)) + 1
    occ = np.zeros((rows, cols), dtype=np.uint8)
    half_gap = gap * 0.5 + 0.02
    for p in placed:
        rpoly = affinity.rotate(srcs[p['i']]['poly'], p['angle'], origin=(0, 0))
        gpoly = affinity.translate(rpoly, p['tx'], p['ty']).buffer(half_gap, quad_segs=6)
        geoms = list(gpoly.geoms) if hasattr(gpoly, 'geoms') else [gpoly]
        contours = []
        for geom in geoms:
            if geom.is_empty or not hasattr(geom, 'exterior'):
                continue
            pts = np.asarray(geom.exterior.coords, dtype=np.float64)
            if len(pts) >= 3:
                scaled = np.round((pts[:, :2] - margin) * 16.0).astype(np.int32)
                contours.append(scaled)
        if contours:
            cv2.fillPoly(occ, contours, 1, lineType=cv2.LINE_8, shift=4)
    occ_f32 = occ.astype(np.float32)

    active_ids.sort(key=lambda i: (-srcs[i]['area'], i) if order_mode == 'large' else (srcs[i]['area'], i))
    for i in active_ids:
        src = srcs[i]
        if placed_area + src['area'] > board_area + 1e-6:
            continue
        angles = [0.0, 90.0, 180.0, 270.0]
        if bank and i < len(bank):
            for m in bank[i]:
                ang = round(float(m['angle']) % 360.0, 4)
                if all(abs(ang - a) > 1e-3 for a in angles):
                    angles.append(ang)
                if len(angles) >= 8:
                    break
        for ang in angles:
            rpoly = affinity.rotate(src['poly'], ang, origin=(0, 0))
            fpoly = affinity.rotate(src['frame'], ang, origin=(0, 0)) if src.get('frame') is not None else rpoly
            fx0, fy0, fx1, fy1 = fpoly.bounds
            fw, fh = fx1 - fx0, fy1 - fy0
            if fw > eff_w + 1e-6 or fh > eff_h + 1e-6:
                continue
            gpoly = rpoly.buffer(half_gap, quad_segs=6)
            gx0, gy0, gx1, gy1 = gpoly.bounds
            cw = int(math.ceil(gx1 - gx0)) + 1
            ch = int(math.ceil(gy1 - gy0)) + 1
            if cw > cols or ch > rows:
                continue
            cand_mask = np.zeros((ch, cw), dtype=np.uint8)
            geoms = list(gpoly.geoms) if hasattr(gpoly, 'geoms') else [gpoly]
            contours = []
            for geom in geoms:
                if geom.is_empty or not hasattr(geom, 'exterior'):
                    continue
                pts = np.asarray(geom.exterior.coords, dtype=np.float64)
                if len(pts) >= 3:
                    scaled = np.round(np.column_stack((pts[:, 0] - gx0, pts[:, 1] - gy0)) * 16.0).astype(np.int32)
                    contours.append(scaled)
            if not contours:
                continue
            cv2.fillPoly(cand_mask, contours, 1, lineType=cv2.LINE_8, shift=4)
            corr = cv2.matchTemplate(occ_f32, cand_mask.astype(np.float32), cv2.TM_CCORR)
            ys, xs = np.where(corr < 0.5)
            if len(ys) == 0:
                continue
            # Sample top-leftmost and bottom-rightmost pockets within board bounds.
            indices = list(range(min(6, len(ys))))
            if len(ys) > 6:
                tail_start = max(6, len(ys) - 6)
                indices.extend(range(tail_start, len(ys)))
            for idx in indices:
                x, y = float(xs[idx]), float(ys[idx])
                tx = margin + x - gx0
                ty = margin + y - gy0
                # Clamp to exact board margins in case rasterization rounds by < 1 mm.
                tx = max(margin - fx0 + 1e-4, min(board_w - margin - fx1 - 1e-4, tx))
                ty = max(margin - fy0 + 1e-4, min(board_h - margin - fy1 - 1e-4, ty))
                cand = {'i': i, 'tx': tx, 'ty': ty, 'angle': ang}
                if _board_geometry_valid(srcs, placed + [cand], board_w, board_h, gap, margin):
                    return cand
    return None


def _repack_tail_with_extra(srcs, bank, placed, remaining, board_w, board_h, gap, margin, res, seed):
    """Freeze top items and repack bottom items + 1 extra item to unlock local rearrangements."""
    n = len(placed)
    active_ids = [i for i, q in enumerate(remaining) if q > 0]
    if n < 4 or not active_ids or any('poly' not in srcs[p['i']] for p in placed):
        return None, None
    board_area = (board_w - 2.0 * margin) * (board_h - 2.0 * margin)
    placed_area = sum(srcs[p['i']]['area'] for p in placed)
    # Sort by actual bounding-box top so the upper prefix stays fixed and lower items can rearrange.
    ordered = sorted(
        placed,
        key=lambda p: affinity.translate(
            affinity.rotate(
                srcs[p['i']]['frame'] if srcs[p['i']].get('frame') is not None else srcs[p['i']]['poly'],
                p['angle'], origin=(0, 0)),
            p['tx'], p['ty']).bounds[:2])
    active_ids.sort(key=lambda i: (srcs[i]['area'], i))
    for keep_frac in (0.65, 0.45, 0.0):
        if keep_frac == 0.0:
            prefix, suffix, occ = [], ordered, None
        else:
            split_idx = max(1, min(n - 2, int(round(n * keep_frac))))
            prefix = ordered[:split_idx]
            suffix = ordered[split_idx:]
            occ = rasterize_placements(srcs, prefix, board_w, board_h, gap, margin, res)
        base_counts = Counter(p['i'] for p in suffix)
        for extra_i in active_ids[:4]:
            if board_area > 0 and placed_area + srcs[extra_i]['area'] > board_area + 1e-6:
                continue
            target_vec = [0] * len(srcs)
            for idx, cnt in base_counts.items():
                target_vec[idx] = cnt
            target_vec[extra_i] += 1
            for mode, order, angs in (
                ('low', 'large', None),
                ('top', 'large', None),
                ('low', 'small', ORTHO_ALL),
                ('top', 'small', ORTHO_ALL),
            ):
                if angs is not None and not _has_angle_variants(srcs, bank, target_vec):
                    continue
                rem_trial = list(target_vec)
                repacked = pack_one(
                    srcs, bank, rem_trial, board_w, board_h, gap, margin, res,
                    seed + 19, mode, order, 1, initial_occupancy=occ, allowed_angles=angs)
                if not any(rem_trial) and len(repacked) == sum(target_vec):
                    merged = prefix + repacked
                    if _board_geometry_valid(srcs, merged, board_w, board_h, gap, margin):
                        return merged, extra_i
    return None, None


def compact_and_refill(srcs, bank, placed, remaining, board_w, board_h, gap, margin, res, seed,
                       order_mode='large', lookahead=1, progress=None):
    """Compact a board at continuous spacing and pack extra demand into freed space.

    Repeats up to 3 rounds while extra pieces fit, then compacts the newly
    added pieces so the bottom remains tight. Only commits when at least one
    extra piece is added and passes exact Shapely validation; otherwise leaves
    ``placed`` and ``remaining`` untouched.
    """
    if len(placed) < 2 or not any(remaining) or any('poly' not in srcs[p['i']] for p in placed):
        return placed
    board_area = (board_w - 2 * margin) * (board_h - 2 * margin)
    current = placed
    rem_cur = list(remaining)
    added_any = False
    try:
        for round_idx in range(3):
            if not any(rem_cur):
                break
            placed_area = sum(srcs[p['i']]['area'] for p in current)
            min_rem_area = min((srcs[i]['area'] for i, q in enumerate(rem_cur) if q > 0), default=float('inf'))
            if board_area > 0 and placed_area + min_rem_area > board_area + 1e-6:
                break
            profile_inc("compact_refill_calls")
            compacted, moved = compact_board(srcs, current, board_w, board_h, gap, margin, passes=4)
            if round_idx > 0 and moved < 0.4:
                break
            occ = rasterize_placements(srcs, compacted, board_w, board_h, gap, margin, res)
            round_seed = seed + round_idx * 31
            with profile_stage("compact_refill"):
                extra, rem_trial = [], list(rem_cur)
                extra_ortho, rem_ortho = [], list(rem_cur)
                if _has_angle_variants(srcs, bank, rem_cur):
                    extra_ortho = pack_one(
                        srcs, bank, rem_ortho, board_w, board_h, gap, margin, res,
                        round_seed, 'low', order_mode, max(1, lookahead), progress,
                        initial_occupancy=occ, allowed_angles=ORTHO_ALL)
                    if not extra_ortho:
                        rem_ortho = list(rem_cur)
                        extra_ortho = pack_one(
                            srcs, bank, rem_ortho, board_w, board_h, gap, margin, res,
                            round_seed + 17, 'top', 'small', 1, progress,
                            initial_occupancy=occ, allowed_angles=ORTHO_ALL)
                if extra_ortho and not any(rem_ortho):
                    extra, rem_trial = extra_ortho, rem_ortho
                else:
                    extra = pack_one(srcs, bank, rem_trial, board_w, board_h, gap, margin, res,
                                     round_seed, 'low', order_mode, max(1, lookahead), progress,
                                     initial_occupancy=occ)
                    if not extra:
                        rem_trial = list(rem_cur)
                        extra = pack_one(srcs, bank, rem_trial, board_w, board_h, gap, margin, res,
                                         round_seed + 17, 'top', 'small', 1, progress,
                                         initial_occupancy=occ)
                    if extra_ortho:
                        ortho_area = sum(srcs[p['i']]['area'] for p in extra_ortho)
                        all_area = sum(srcs[p['i']]['area'] for p in extra)
                        if ortho_area >= all_area - 1e-6 and len(extra_ortho) >= len(extra):
                            extra, rem_trial = extra_ortho, rem_ortho
            if not extra:
                pocket_cand = _exact_pocket_fill_one(
                    srcs, bank, compacted, rem_cur, board_w, board_h, gap, margin, order_mode)
                if pocket_cand is not None:
                    extra = [pocket_cand]
                    rem_trial = list(rem_cur)
                    rem_trial[pocket_cand['i']] -= 1
                else:
                    repacked_board, added_i = _repack_tail_with_extra(
                        srcs, bank, compacted, rem_cur, board_w, board_h, gap, margin, res, round_seed)
                    if repacked_board is not None:
                        current = repacked_board
                        rem_cur[added_i] -= 1
                        added_any = True
                        profile_inc("compact_refill_added")
                        continue
                    break
            merged = compacted + extra
            if not _board_geometry_valid(srcs, merged, board_w, board_h, gap, margin):
                break
            current = merged
            rem_cur = rem_trial
            added_any = True
            profile_inc("compact_refill_added")
        if not added_any:
            return placed
        final_compacted, _ = compact_board(srcs, current, board_w, board_h, gap, margin, passes=4)
        if _board_geometry_valid(srcs, final_compacted, board_w, board_h, gap, margin):
            current = final_compacted
        remaining[:] = rem_cur
        return current
    except MemoryError:
        if added_any:
            remaining[:] = rem_cur
            return current
        return placed


def fill_ortho_pockets(srcs, bank, placed, remaining, board_w, board_h, gap, margin, res, seed,
                       order_mode='small', lookahead=1, progress=None):
    """After a same-axis orthogonal pass, fill any leftover edge pockets with 0/90/180/270."""
    if not placed or not any(remaining):
        return placed
    try:
        occ = _mask_occupancy(srcs, bank, placed, board_w, board_h, gap, margin, res)
        if occ is None:
            return placed
        extra = pack_one(srcs, bank, remaining, board_w, board_h, gap, margin, res,
                         seed, 'top', order_mode, lookahead, progress,
                         initial_occupancy=occ, allowed_angles=ORTHO_ALL)
        if extra:
            return placed + extra
    except MemoryError:
        pass
    return placed


def _ortho_row_trials(srcs, bank, remaining, board_w, board_h, gap, margin, res, seed,
                      order_mode='small', lookahead=1, progress=None):
    """Fast 2-angle same-axis interlocking candidates plus orthogonal edge-pocket fill."""
    if not _has_angle_variants(srcs, bank, remaining):
        return []
    trials = []
    for pair in ORTHO_PAIRS:
        rem = list(remaining)
        try:
            placed = pack_one(srcs, bank, rem, board_w, board_h, gap, margin, res,
                              seed, 'top', order_mode, lookahead, progress,
                              allowed_angles=pair)
            if placed:
                if any(rem):
                    placed = fill_ortho_pockets(
                        srcs, bank, placed, rem, board_w, board_h, gap, margin, res,
                        seed, order_mode, lookahead, progress)
                trials.append((placed, rem))
        except MemoryError:
            pass
    return trials


def pack_material_boards(srcs, bank, quantities, args, seed_offset=0, progress=None, *, max_sheets=None, allow_compact=True):
    with profile_stage("material"):
        return _pack_material_boards_impl(
            srcs, bank, quantities, args,
            seed_offset=seed_offset, progress=progress,
            max_sheets=max_sheets, allow_compact=allow_compact)


def _lattice_trials(srcs, bank, remaining, board_w, board_h, gap, margin, cache):
    """Generate continuous interlocking lattice candidates for high-demand sources
    (including groups of identical-footprint sources like multi-design cards)."""
    board_area = (board_w - 2.0 * margin) * (board_h - 2.0 * margin)
    active = [i for i, q in enumerate(remaining) if q > 0]
    if not active:
        return []
    out = []
    if len(active) == 1:
        i = active[0]
        key = ('single', i, remaining[i])
        if key not in cache:
            lat_rem = remaining.copy()
            lat_placed = pack_single_source_lattice(srcs, bank, lat_rem, board_w, board_h, gap, margin)
            cache[key] = (lat_placed, lat_rem) if lat_placed else None
        if cache[key] is not None:
            out.append((list(cache[key][0]), list(cache[key][1])))
        return out

    # Single-source high-demand lattices (source alone covers >= 50% of board area).
    candidates = [
        i for i in active
        if remaining[i] >= 2 and board_area > 0 and srcs[i]['area'] * remaining[i] >= 0.50 * board_area
    ]
    candidates.sort(key=lambda i: (-srcs[i]['area'] * remaining[i], -srcs[i]['area'], i))
    for i in candidates[:4]:
        key = ('max', i)
        if key not in cache:
            probe_rem = [0] * len(srcs)
            probe_rem[i] = max(remaining[i], 200)
            cache[key] = pack_single_source_lattice(srcs, bank, probe_rem, board_w, board_h, gap, margin)
        template = cache[key]
        if not template:
            continue
        take = min(len(template), remaining[i])
        if take < 2:
            continue
        placed = template[:take]
        lat_rem = list(remaining)
        lat_rem[i] -= take
        out.append((placed, lat_rem))

    # Same-footprint groups (e.g. multiple card designs within 1 mm width/height tolerance).
    groups = []
    for i in active:
        if 'poly' not in srcs[i]:
            continue
        bx0, by0, bx1, by1 = srcs[i]['poly'].bounds
        w, h = bx1 - bx0, by1 - by0
        s_min, s_max = min(w, h), max(w, h)
        placed_in_group = False
        for g_min, g_max, members in groups:
            if abs(s_min - g_min) <= 1.0 and abs(s_max - g_max) <= 1.0:
                members.append(i)
                placed_in_group = True
                break
        if not placed_in_group:
            groups.append((s_min, s_max, [i]))
    for _, _, members in groups:
        if len(members) < 2:
            continue
        total_qty = sum(remaining[i] for i in members)
        group_area = sum(srcs[i]['area'] * remaining[i] for i in members)
        if total_qty < 4 or (board_area > 0 and group_area < 0.50 * board_area):
            continue
        # Pick the member with the largest bounding-box footprint and pad gap by any
        # tiny cross-member dimension difference so all designs clear exact `gap`.
        dim_list = [
            (srcs[i]['poly'].bounds[2] - srcs[i]['poly'].bounds[0],
             srcs[i]['poly'].bounds[3] - srcs[i]['poly'].bounds[1])
            for i in members
        ]
        max_w = max(w for w, _ in dim_list)
        max_h = max(h for _, h in dim_list)
        rep = max(members, key=lambda i: (
            (srcs[i]['poly'].bounds[2] - srcs[i]['poly'].bounds[0])
            * (srcs[i]['poly'].bounds[3] - srcs[i]['poly'].bounds[1]),
            srcs[i]['area'],
        ))
        rep_w = srcs[rep]['poly'].bounds[2] - srcs[rep]['poly'].bounds[0]
        rep_h = srcs[rep]['poly'].bounds[3] - srcs[rep]['poly'].bounds[1]
        pad = max(0.0, max_w - rep_w, max_h - rep_h) + 0.20
        key = ('group_max', rep, round(pad, 3))
        if key not in cache:
            probe_rem = [0] * len(srcs)
            probe_rem[rep] = max(total_qty, 200)
            cache[key] = pack_single_source_lattice(srcs, bank, probe_rem, board_w, board_h, gap + pad, margin)
        template = cache[key]
        if not template or len(template) < 4:
            continue
        # Assign slots across members (consuming members in order) and verify exact geometry.
        assigned = []
        lat_rem = list(remaining)
        for slot in template:
            pick = next((m for m in members if lat_rem[m] > 0), None)
            if pick is None:
                break
            if pick == rep:
                assigned.append(dict(slot))
            else:
                # Match polygon centers, then clamp within board frame margins.
                r_rep = affinity.rotate(srcs[rep]['poly'], slot['angle'], origin=(0, 0)).bounds
                r_pick = affinity.rotate(srcs[pick]['poly'], slot['angle'], origin=(0, 0)).bounds
                dx = ((r_rep[0] + r_rep[2]) - (r_pick[0] + r_pick[2])) * 0.5
                dy = ((r_rep[1] + r_rep[3]) - (r_pick[1] + r_pick[3])) * 0.5
                tx = slot['tx'] + dx
                ty = slot['ty'] + dy
                f_pick = (affinity.rotate(srcs[pick]['frame'], slot['angle'], origin=(0, 0)).bounds
                          if srcs[pick].get('frame') is not None else r_pick)
                tx = max(margin - f_pick[0] + 1e-4, min(board_w - margin - f_pick[2] - 1e-4, tx))
                ty = max(margin - f_pick[1] + 1e-4, min(board_h - margin - f_pick[3] - 1e-4, ty))
                assigned.append({'i': pick, 'tx': tx, 'ty': ty, 'angle': slot['angle']})
            lat_rem[pick] -= 1
        if len(assigned) >= 4:
            if not _board_geometry_valid(srcs, assigned, board_w, board_h, gap, margin):
                assigned, _ = compact_board(srcs, assigned, board_w, board_h, gap, margin, passes=2)
            if _board_geometry_valid(srcs, assigned, board_w, board_h, gap, margin):
                out.append((assigned, lat_rem))
    return out


def _pack_material_boards_impl(srcs, bank, quantities, args, seed_offset=0, progress=None, *, max_sheets=None, allow_compact=True):
    """Pack a quantity vector using the board-saving heuristic.

    This is a reusable low-level packing utility. The material strategy uses
    it directly; the uniform strategy uses it only for quantities left over
    after its repeated common template has been generated. ``max_sheets`` is
    an optional bound on this particular greedy candidate, not on the order:
    return None when its fixed prefix fills the bound with demand still left.
    Appending more boards cannot make that prefix shorter. The input quantity
    vector stays untouched and unbounded callers retain the complete search.
    """
    remaining = list(quantities)
    if max_sheets is not None:
        if not isinstance(max_sheets, int) or max_sheets < 0:
            raise ValueError('max_sheets must be a nonnegative integer or None')
        if not any(remaining):
            return []
        if max_sheets == 0:
            return None
    srcs_by_id = {source['i']: source for source in srcs}
    def density(board):
        return board_quality_key(board, srcs_by_id)
    def commit_board(placed, next_remaining):
        """Commit one board plus any exact full repeats available in remaining."""
        result.append(placed)
        remaining[:] = next_remaining
        counts = Counter(p['i'] for p in placed)
        extra = min((remaining[i] // count for i, count in counts.items()), default=0)
        if extra <= 0:
            return True
        if max_sheets is not None:
            allowed = max(0, max_sheets - len(result))
            take = min(extra, allowed)
            if take > 0:
                for i, count in counts.items():
                    remaining[i] -= count * take
                result.extend([placed] * take)
            if len(result) >= max_sheets and any(remaining):
                return False
            return True
        for i, count in counts.items():
            remaining[i] -= count * extra
        result.extend([placed] * extra)
        return True

    board_area = (args.board_width - 2 * args.margin) * (args.board_height - 2 * args.margin)
    lattice_cache = {}
    first_schedule = [('top', 'large'), ('low', 'large'), ('bl', 'mixed'),
                      ('bl', 'balanced'), ('top', 'small'), ('bl', 'random')]
    active_first = sum(q > 0 for q in remaining)
    use_lookahead_first = 1 < active_first <= MAX_LOOKAHEAD_TYPES
    first_trials = _lattice_trials(
        srcs, bank, remaining, args.board_width, args.board_height, args.gap, args.margin, lattice_cache)
    if _has_angle_variants(srcs, bank, remaining):
        rem = remaining.copy()
        placed = pack_one(srcs, bank, rem, args.board_width, args.board_height, args.gap, args.margin,
                          args.resolution, args.seed + seed_offset, 'top',
                          'large' if active_first > 1 else 'small', args.lookahead,
                          allowed_angles=ORTHO_ALL)
        if placed:
            first_trials.append((placed, rem))
    columns_first_done = False
    # If clean orthogonal large-first already fits the entire job on one board, stop immediately.
    if first_trials and not any(first_trials[0][1]):
        best = first_trials[0]
    else:
        batch_specs = []
        for run in range(args.runs):
            mode, order = first_schedule[run % len(first_schedule)]
            lookahead = max(args.lookahead, 2) if use_lookahead_first and (mode, order) != ('top', 'large') and order in ('large', 'balanced', 'mixed') else args.lookahead
            batch_specs.append(dict(
                srcs=srcs, remaining=remaining, board_w=args.board_width, board_h=args.board_height,
                gap=args.gap, margin=args.margin, res=args.resolution,
                seed=args.seed + seed_offset + run, mode=mode, order_mode=order, lookahead=lookahead,
            ))
        rem_area_first = sum(srcs[i]['area'] * q for i, q in enumerate(remaining) if q > 0)
        include_cols_first = board_area > 0 and rem_area_first > board_area + 1e-6
        if include_cols_first:
            batch_specs.append(dict(
                srcs=srcs, remaining=remaining, board_w=args.board_width, board_h=args.board_height,
                gap=args.gap, margin=args.margin, res=args.resolution,
                seed=args.seed + seed_offset, mode='top',
                order_mode='large' if active_first > 1 else 'small',
                lookahead=args.lookahead, columns=True,
            ))
        batch_out = pack_batch(bank, batch_specs)
        for run in range(args.runs):
            placed, rem = batch_out[run]
            first_trials.append((placed, rem))
            if progress:
                progress(0, run + 1, len(placed), sum(rem))
        best = select_best_board(first_trials, srcs_by_id)
        if include_cols_first:
            columns_first_done = True
            col_placed, col_rem = batch_out[args.runs]
            if progress:
                progress(0, args.runs + 1, len(col_placed), sum(col_rem))
            if any(best[1]):
                best = select_best_board([best, (col_placed, col_rem)], srcs_by_id)
    if any(best[1]) and active_first <= 4:
        ortho_order = 'large' if active_first > 1 else 'small'
        for placed, rem in _ortho_row_trials(
                srcs, bank, remaining, args.board_width, args.board_height, args.gap, args.margin,
                args.resolution, args.seed + seed_offset, ortho_order, args.lookahead):
            best = select_best_board([best, (placed, rem)], srcs_by_id)
    if any(best[1]) and not columns_first_done:
        rem = remaining.copy()
        try:
            columns = pack_one_columns(
                srcs, bank, rem, args.board_width, args.board_height, args.gap, args.margin,
                args.resolution, args.seed + seed_offset, 'top',
                'large' if active_first > 1 else 'small',
                args.lookahead,
                (lambda count, left: progress(0, args.runs + 1, count, left)) if progress else None)
            best = select_best_board([best, (columns, rem)], srcs_by_id)
        except MemoryError:
            pass  # Optional orientation search never discards a complete row candidate.
    if allow_compact and any(best[1]):
        rem = list(best[1])
        refilled = compact_and_refill(
            srcs, bank, best[0], rem, args.board_width, args.board_height, args.gap, args.margin,
            args.resolution, args.seed + seed_offset + 53,
            'large' if active_first > 1 else 'small', args.lookahead)
        if density(refilled) > density(best[0]):
            best = (refilled, rem)
    result = []
    if not best[0]:
        raise SystemExit('No remaining item fits; try a smaller gap or finer resolution')
    if not commit_board(best[0], list(best[1])):
        return None
    while sum(remaining):
        if max_sheets is not None and len(result) >= max_sheets:
            return None
        active_now = sum(q > 0 for q in remaining)
        use_lookahead_now = 1 < active_now <= MAX_LOOKAHEAD_TYPES
        trials = _lattice_trials(
            srcs, bank, remaining, args.board_width, args.board_height, args.gap, args.margin, lattice_cache)
        if not (trials and not any(trials[0][1])) and _has_angle_variants(srcs, bank, remaining):
            rem = remaining.copy()
            ortho_placed = pack_one(
                srcs, bank, rem, args.board_width, args.board_height, args.gap, args.margin,
                args.resolution, args.seed + seed_offset + 100 + len(result) * 7,
                'top', 'large' if active_now > 1 else 'small', args.lookahead,
                allowed_angles=ORTHO_ALL)
            if ortho_placed:
                trials.append((ortho_placed, rem))
        columns_done = False
        if trials and not any(trials[0][1]):
            placed, next_remaining = trials[0]
        else:
            base_seed = args.seed + seed_offset + 100 + len(result) * 7
            batch_specs = []
            for j, (mode, order) in enumerate([('top', 'large'), ('low', 'large'), ('bl', 'mixed')]):
                lookahead = max(args.lookahead, 2) if use_lookahead_now and (mode, order) != ('top', 'large') and order in ('large', 'balanced', 'mixed') else args.lookahead
                batch_specs.append(dict(
                    srcs=srcs, remaining=remaining, board_w=args.board_width, board_h=args.board_height,
                    gap=args.gap, margin=args.margin, res=args.resolution,
                    seed=base_seed + j, mode=mode, order_mode=order, lookahead=lookahead,
                ))
            rem_area_now = sum(srcs[i]['area'] * q for i, q in enumerate(remaining) if q > 0)
            include_cols = board_area > 0 and rem_area_now > board_area + 1e-6
            if include_cols:
                batch_specs.append(dict(
                    srcs=srcs, remaining=remaining, board_w=args.board_width, board_h=args.board_height,
                    gap=args.gap, margin=args.margin, res=args.resolution,
                    seed=base_seed, mode='top',
                    order_mode='large' if active_now > 1 else 'small',
                    lookahead=args.lookahead, columns=True,
                ))
            batch_out = pack_batch(bank, batch_specs)
            for j in range(3):
                cand, rem = batch_out[j]
                trials.append((cand, rem))
                if progress:
                    progress(len(result), j + 1, len(cand), sum(rem))
            placed, next_remaining = select_best_board(trials, srcs_by_id)
            if include_cols:
                columns_done = True
                col_placed, col_rem = batch_out[3]
                if progress:
                    progress(len(result), len(trials) + 1, len(col_placed), sum(col_rem))
                if any(next_remaining):
                    placed, next_remaining = select_best_board([(placed, next_remaining), (col_placed, col_rem)], srcs_by_id)
        if any(next_remaining) and active_now <= 4:
            ortho_order = 'large' if active_now > 1 else 'small'
            for cand, rem in _ortho_row_trials(
                    srcs, bank, remaining, args.board_width, args.board_height, args.gap, args.margin,
                    args.resolution, args.seed + seed_offset + 100 + len(result) * 7,
                    ortho_order, args.lookahead):
                placed, next_remaining = select_best_board([(placed, next_remaining), (cand, rem)], srcs_by_id)
        if any(next_remaining) and not columns_done:
            rem = remaining.copy()
            try:
                columns = pack_one_columns(
                    srcs, bank, rem, args.board_width, args.board_height, args.gap, args.margin,
                    args.resolution, args.seed + seed_offset + 100 + len(result) * 7,
                    'top', 'large' if active_now > 1 else 'small', args.lookahead,
                    (lambda count, left: progress(len(result), len(trials) + 1, count, left)) if progress else None)
                placed, next_remaining = select_best_board([(placed, next_remaining), (columns, rem)], srcs_by_id)
            except MemoryError:
                pass
        if allow_compact and any(next_remaining):
            rem = list(next_remaining)
            refilled = compact_and_refill(
                srcs, bank, placed, rem, args.board_width, args.board_height, args.gap, args.margin,
                args.resolution, args.seed + seed_offset + 150 + len(result) * 7,
                'large' if active_now > 1 else 'small', args.lookahead)
            if density(refilled) > density(placed):
                placed, next_remaining = refilled, rem
        if not placed:
            raise SystemExit('No remaining item fits; try a smaller gap or finer resolution')
        if not commit_board(placed, next_remaining):
            return None
    return orthogonalize_boards(
        srcs, bank, result, args.board_width, args.board_height, args.gap, args.margin,
        args.resolution, args.seed + seed_offset + 900)


def _board_max_y(srcs, board):
    if not board:
        return 0.0
    max_y = 0.0
    for p in board:
        src = srcs[p['i']]
        geom = src['frame'] if src.get('frame') is not None else src.get('poly')
        if geom is None:
            max_y = max(max_y, float(p['ty']))
        else:
            b = affinity.translate(affinity.rotate(geom, p['angle'], origin=(0, 0)), p['tx'], p['ty']).bounds
            if b[3] > max_y:
                max_y = b[3]
    return max_y


def orthogonalize_boards(srcs, bank, boards, board_w, board_h, gap, margin, res, seed, validate=None):
    """Replace any board template with a cleaner/shorter orthogonal layout when the
    exact same piece counts fit orthogonally without changing sheet or layout counts."""
    if not boards:
        return boards
    groups = {}
    for index, board in enumerate(boards):
        key = tuple(sorted(
            (p['i'], round(float(p['angle']) % 360.0, 4), round(float(p['tx']), 7), round(float(p['ty']), 7))
            for p in board
        ))
        groups.setdefault(key, []).append(index)
    updated = list(boards)
    changed = False
    for group_idx, indices in enumerate(groups.values()):
        sample = updated[indices[0]]
        target_counts = [0] * len(srcs)
        for p in sample:
            target_counts[p['i']] += 1
        active_srcs = [s for s in srcs if target_counts[s['i']] > 0]
        if len(active_srcs) == 1:
            lat_rem = list(target_counts)
            lat_cand = pack_single_source_lattice(
                srcs, bank, lat_rem, board_w, board_h, gap, margin)
            if lat_cand and not any(lat_rem):
                sample_non_o = non_orthogonal_count(sample)
                sample_angles = {round(float(p['angle']) % 360.0, 2) for p in sample}
                lat_angles = {round(float(p['angle']) % 360.0, 2) for p in lat_cand}
                sample_max_y = _board_max_y(srcs, sample)
                lat_max_y = _board_max_y(srcs, lat_cand)
                if (sample_non_o > 0
                        or len(lat_angles) < len(sample_angles)
                        or (len(lat_angles) == len(sample_angles) and lat_max_y + 1.0 < sample_max_y)):
                    valid_lat = True
                    if validate is not None:
                        try:
                            validate([lat_cand])
                        except (Exception, SystemExit):
                            valid_lat = False
                    if valid_lat:
                        for idx in indices:
                            updated[idx] = lat_cand
                        changed = True
                        continue
        sample_non_o = non_orthogonal_count(sample)
        sample_comp, sample_moved = compact_board(srcs, sample, board_w, board_h, gap, margin, passes=4)
        if sample_moved >= 0.4 and _board_geometry_valid(srcs, sample_comp, board_w, board_h, gap, margin):
            valid_comp = True
            if validate is not None:
                try:
                    validate([sample_comp])
                except (Exception, SystemExit):
                    valid_comp = False
            if valid_comp:
                sample = sample_comp
                for idx in indices:
                    updated[idx] = sample
                changed = True
        if not _has_angle_variants(srcs, bank, target_counts):
            continue
        sample_max_y = _board_max_y(srcs, sample)
        sample_distinct = len({round(float(p['angle']) % 360.0, 2) for p in sample})
        # Try clean horizontal, vertical, and mixed orthogonal layouts with both
        # small-first (tight card blocks at top) and large-first orderings, picking
        # the valid layout that minimizes occupied height `max_y`.
        trials = [
            ('top', 'small', False, ORTHO_HORIZONTAL),
            ('top', 'small', False, ORTHO_VERTICAL),
            ('top', 'small', False, ORTHO_ALL),
            ('top', 'large', False, ORTHO_HORIZONTAL),
            ('top', 'large', False, ORTHO_VERTICAL),
            ('top', 'large', False, ORTHO_ALL),
            ('low', 'large', False, ORTHO_ALL),
        ]
        if sample_non_o > 0:
            trials.append(('top', 'large' if len(active_srcs) > 1 else 'small', True, ORTHO_ALL))
            trials.append(('bl', 'mixed', False, ORTHO_ALL))
        best_cand = None
        best_key = None
        for t_idx, (mode, t_order, use_cols, angles_filter) in enumerate(trials):
            rem = list(target_counts)
            t_seed = seed + group_idx * 31 + t_idx
            try:
                if use_cols:
                    cand = pack_one_columns(
                        srcs, bank, rem, board_w, board_h, gap, margin, res,
                        t_seed, mode, t_order, 1, allowed_angles=angles_filter)
                else:
                    cand = pack_one(
                        srcs, bank, rem, board_w, board_h, gap, margin, res,
                        t_seed, mode, t_order, 1, allowed_angles=angles_filter)
            except (Exception, SystemExit):
                continue
            if not cand or any(rem):
                continue
            compacted, moved = compact_board(srcs, cand, board_w, board_h, gap, margin, passes=4)
            if moved >= 0.4 and _board_geometry_valid(srcs, compacted, board_w, board_h, gap, margin):
                cand = compacted
            if not _board_geometry_valid(srcs, cand, board_w, board_h, gap, margin):
                continue
            if validate is not None:
                try:
                    validate([cand])
                except (Exception, SystemExit):
                    continue
            cand_max_y = _board_max_y(srcs, cand)
            cand_distinct = len({round(float(p['angle']) % 360.0, 2) for p in cand})
            cand_key = (round(cand_max_y, 2), cand_distinct)
            if best_key is None or cand_key < best_key:
                best_cand, best_key = cand, cand_key
        if best_cand is not None:
            best_max_y, best_distinct = best_key
            should_replace = (
                sample_non_o > 0
                or best_max_y + 2.0 < sample_max_y
                or (best_distinct < sample_distinct and best_max_y <= sample_max_y + 1.0)
            )
            if should_replace:
                for idx in indices:
                    updated[idx] = best_cand
                changed = True
    return updated if changed else boards


def _lattice_min_shift(p_fixed, p_move, ux, uy, target_gap, lo, hi, iters):
    if p_fixed.distance(affinity.translate(p_move, ux * hi, uy * hi)) < target_gap:
        return None
    for _ in range(iters):
        mid = 0.5 * (lo + hi)
        if p_fixed.distance(affinity.translate(p_move, ux * mid, uy * mid)) >= target_gap:
            hi = mid
        else:
            lo = mid
    return hi


def _lattice_min_shift_group(fixed_list, move_list, ux, uy, target_gap, lo, hi, iters):
    for _ in range(iters):
        mid = 0.5 * (lo + hi)
        ok = True
        for pm in move_list:
            pmt = affinity.translate(pm, ux * mid, uy * mid)
            for pf in fixed_list:
                if pf.distance(pmt) < target_gap:
                    ok = False
                    break
            if not ok:
                break
        if ok:
            hi = mid
        else:
            lo = mid
    return hi


def _eval_lattice_candidate(src_idx, poly, frame, eff_w, eff_h, margin, target_gap, a1, a2, mode, frac, iters):
    p1 = affinity.rotate(poly, a1, origin=(0, 0))
    f1b = affinity.rotate(frame, a1, origin=(0, 0)).bounds
    p1_n = affinity.translate(p1, -f1b[0], -f1b[1])
    w1, h1 = f1b[2] - f1b[0], f1b[3] - f1b[1]
    if w1 > eff_w - 1e-4 or h1 > eff_h - 1e-4:
        return None

    p2 = affinity.rotate(poly, a2, origin=(0, 0))
    f2b = affinity.rotate(frame, a2, origin=(0, 0)).bounds
    p2_n = affinity.translate(p2, -f2b[0], -f2b[1])
    w2, h2 = f2b[2] - f2b[0], f2b[3] - f2b[1]
    if w2 > eff_w - 1e-4 or h2 > eff_h - 1e-4:
        return None

    eps = 1e-4
    placed = []
    max_y = 0.0
    if mode == 'row':
        px_same1 = _lattice_min_shift(p1_n, p1_n, 1.0, 0.0, target_gap, w1 * 0.5, w1 + target_gap + 2.0, iters)
        if px_same1 is None:
            return None
        px_same2 = px_same1 if a1 == a2 else _lattice_min_shift(p2_n, p2_n, 1.0, 0.0, target_gap, w2 * 0.5, w2 + target_gap + 2.0, iters)
        if px_same2 is None:
            return None
        dy = frac * h1
        p2_y = affinity.translate(p2_n, 0.0, dy)
        dx = _lattice_min_shift(p1_n, p2_y, 1.0, 0.0, target_gap, 0.0, w1 + target_gap + 2.0, iters)
        if dx is None:
            return None
        p2_p = affinity.translate(p2_y, dx, 0.0)
        px_cross = _lattice_min_shift(p2_p, p1_n, 1.0, 0.0, target_gap, dx, dx + w2 + target_gap + 2.0, iters)
        if px_cross is None:
            return None
        px = max(px_same1, px_same2, px_cross)
        y_off = -min(0.0, dy)
        row_items, row_polys = [], []
        x = eps
        while x + w1 <= eff_w - eps or (x + dx >= eps and x + dx + w2 <= eff_w - eps):
            if x + w1 <= eff_w - eps:
                row_items.append((a1, x, y_off, w1, h1, f1b[0], f1b[1]))
                row_polys.append(affinity.translate(p1_n, x, y_off))
            if x + dx >= eps and x + dx + w2 <= eff_w - eps:
                row_items.append((a2, x + dx, dy + y_off, w2, h2, f2b[0], f2b[1]))
                row_polys.append(affinity.translate(p2_n, x + dx, dy + y_off))
            x += px
        if not row_polys:
            return None
        py = _lattice_min_shift_group(
            row_polys[:3], row_polys[:3], 0.0, 1.0, target_gap,
            0.0, max(h1, h2) + abs(dy) + target_gap + 2.0, iters)
        if py <= 1e-4:
            return None
        y = eps
        while True:
            added = 0
            for ang, rx, ry, rw, rh, fx0, fy0 in row_items:
                if y + ry >= eps and y + ry + rh <= eff_h - eps:
                    placed.append((y + ry, rx, dict(i=src_idx, angle=ang, tx=margin + rx - fx0, ty=margin + y + ry - fy0)))
                    if y + ry + rh > max_y:
                        max_y = y + ry + rh
                    added += 1
            if added == 0:
                break
            y += py
    else:
        py_same1 = _lattice_min_shift(p1_n, p1_n, 0.0, 1.0, target_gap, h1 * 0.5, h1 + target_gap + 2.0, iters)
        if py_same1 is None:
            return None
        py_same2 = py_same1 if a1 == a2 else _lattice_min_shift(p2_n, p2_n, 0.0, 1.0, target_gap, h2 * 0.5, h2 + target_gap + 2.0, iters)
        if py_same2 is None:
            return None
        dx = frac * w1
        p2_x = affinity.translate(p2_n, dx, 0.0)
        dy = _lattice_min_shift(p1_n, p2_x, 0.0, 1.0, target_gap, 0.0, h1 + target_gap + 2.0, iters)
        if dy is None:
            return None
        p2_p = affinity.translate(p2_x, 0.0, dy)
        py_cross = _lattice_min_shift(p2_p, p1_n, 0.0, 1.0, target_gap, dy, dy + h2 + target_gap + 2.0, iters)
        if py_cross is None:
            return None
        py = max(py_same1, py_same2, py_cross)
        x_off = -min(0.0, dx)
        col_items, col_polys = [], []
        y = eps
        while y + h1 <= eff_h - eps or (y + dy >= eps and y + dy + h2 <= eff_h - eps):
            if y + h1 <= eff_h - eps:
                col_items.append((a1, x_off, y, w1, h1, f1b[0], f1b[1]))
                col_polys.append(affinity.translate(p1_n, x_off, y))
            if y + dy >= eps and y + dy + h2 <= eff_h - eps:
                col_items.append((a2, dx + x_off, y + dy, w2, h2, f2b[0], f2b[1]))
                col_polys.append(affinity.translate(p2_n, dx + x_off, y + dy))
            y += py
        if not col_polys:
            return None
        px = _lattice_min_shift_group(
            col_polys[:3], col_polys[:3], 1.0, 0.0, target_gap,
            0.0, max(w1, w2) + abs(dx) + target_gap + 2.0, iters)
        if px <= 1e-4:
            return None
        x = eps
        while True:
            added = 0
            for ang, cx, cy, cw, ch, fx0, fy0 in col_items:
                if x + cx >= eps and x + cx + cw <= eff_w - eps:
                    placed.append((cy, x + cx, dict(i=src_idx, angle=ang, tx=margin + x + cx - fx0, ty=margin + cy - fy0)))
                    if cy + ch > max_y:
                        max_y = cy + ch
                    added += 1
            if added == 0:
                break
            x += px
    if not placed:
        return None
    placed.sort(key=lambda item: (round(item[0], 3), round(item[1], 3)))
    return [item[2] for item in placed], max_y


def pack_single_source_lattice(srcs, bank, remaining, board_w, board_h, gap, margin=0.0, allowed_angles=None):
    """Build a continuous true-polygon orthogonal interlocking lattice for a single-SKU board.

    Eliminates 0.5 mm raster bloat and top-to-bottom row drift by tiling exact
    minimum-clearance (0/180 or 90/270) interlocking pairs, strictly verified
    against true-polygon spacing and frame bounds. Results are cached on the
    source so repeated queries across baselines and quotas cost < 1 ms.
    """
    active = [s for s in srcs if remaining[s['i']] > 0]
    if len(active) != 1:
        return []
    src = active[0]
    poly = src.get('poly')
    if poly is None or poly.is_empty:
        return []
    eff_w = board_w - 2.0 * margin
    eff_h = board_h - 2.0 * margin
    if eff_w <= 0.0 or eff_h <= 0.0:
        return []
    available = {round(float(m['angle']) % 360.0, 2) for m in bank[src['i']]}
    if allowed_angles is not None:
        allowed_set = {round(float(a) % 360.0, 2) for a in allowed_angles}
        available = available & allowed_set
    usable_ortho = tuple(a for a in (0.0, 90.0, 180.0, 270.0) if a in available)
    if not usable_ortho:
        return []

    cache = src.setdefault('_lattice_cache', {})
    cache_key = (round(board_w, 4), round(board_h, 4), round(gap, 4), round(margin, 4), usable_ortho)
    if cache_key not in cache:
        frame = src.get('frame')
        if frame is None:
            frame = poly.envelope
        spoly = poly.simplify(0.08, preserve_topology=True)
        if spoly.is_empty:
            spoly = poly
        pairs = [
            (a1, a2) for a1, a2 in ((0.0, 180.0), (90.0, 270.0), (0.0, 0.0), (90.0, 90.0))
            if a1 in usable_ortho and a2 in usable_ortho
        ]
        fracs = (-0.75, -0.6, -0.5, -0.35, -0.2, 0.0, 0.2, 0.35, 0.5, 0.6, 0.75)
        coarse_hits = []
        tgap_coarse = gap + 0.02
        for a1, a2 in pairs:
            distinct = 1 if a1 == a2 else 2
            for mode in ('row', 'col'):
                for frac in fracs:
                    if a1 == a2 and frac < 0.0:
                        continue
                    res = _eval_lattice_candidate(
                        src['i'], spoly, frame, eff_w, eff_h, margin,
                        tgap_coarse, a1, a2, mode, frac, iters=10)
                    if res is not None:
                        cand, max_y = res
                        coarse_hits.append((len(cand), -distinct, -max_y, a1, a2, mode, frac))
        coarse_hits.sort(reverse=True)
        # Keep top seeds per (a1, a2, mode) so no single orientation crowds out
        # a tighter interlocking pair during exact-polygon refinement.
        per_group = {}
        selected_hits = []
        for hit in coarse_hits:
            group_key = (hit[3], hit[4], hit[5])
            count_in_group = per_group.get(group_key, 0)
            if count_in_group < 2:
                per_group[group_key] = count_in_group + 1
                selected_hits.append(hit)
        refine_specs = []
        seen_specs = set()
        for _, _, _, a1, a2, mode, frac in selected_hits[:8]:
            for delta in (0.0, -0.05, 0.05):
                f_val = round(frac + delta, 3)
                if a1 == a2 and f_val < 0.0:
                    continue
                if abs(f_val) > 0.85:
                    continue
                spec = (a1, a2, mode, f_val)
                if spec not in seen_specs:
                    seen_specs.add(spec)
                    refine_specs.append(spec)
        best_board = []
        best_key = (0, 0, 0.0)
        tgap_exact = gap + 0.02
        for a1, a2, mode, frac in refine_specs:
            res = _eval_lattice_candidate(
                src['i'], poly, frame, eff_w, eff_h, margin,
                tgap_exact, a1, a2, mode, frac, iters=16)
            if res is None:
                continue
            cand, max_y = res
            key = (len(cand), -(1 if a1 == a2 else 2), -max_y)
            if key <= best_key:
                continue
            if _board_geometry_valid(srcs, cand, board_w, board_h, gap, margin):
                best_board = cand
                best_key = key
        cache[cache_key] = best_board

    full_board = cache[cache_key]
    if not full_board:
        return []
    take = min(remaining[src['i']], len(full_board))
    remaining[src['i']] -= take
    return [dict(p, i=src['i']) for p in full_board[:take]]
