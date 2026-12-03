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
from nesting_rust import MASK_EXTRA_PAD, MaskBank, dispatch, collision_grid, validated_occupancy, filter_variants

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
            with cache.open('rb') as f:
                return MaskBank(pickle.load(f))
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
    all_masks = {}
    guard_radius = _guard_buffer_radius(gap, res)
    padding = gap / 2 + MASK_EXTRA_PAD
    for s in srcs:
        items = []
        for angle_index, a in enumerate(angles):
            rp = affinity.rotate(s['poly'], a, origin=(0, 0))
            cp = rp.buffer(padding, quad_segs=16)
            bx, by, bx1, by1 = cp.bounds
            frame_size = {}
            # The app carries the full SVG/image frame separately from its
            # cutting contour. Reserve that frame at sheet edges without
            # turning its transparent corners into collision obstacles.
            if s.get('frame') is not None:
                frame = affinity.rotate(s['frame'], a, origin=(0, 0))
                fx, fy, fx1, fy1 = frame.bounds
                bx, by, bx1, by1 = fx - padding, fy - padding, fx1 + padding, fy1 + padding
                frame_size = dict(frame_width=fx1 - fx, frame_height=fy1 - fy)
            width, height = math.ceil((bx1 - bx) / res), math.ceil((by1 - by) / res)
            local_rp = affinity.translate(rp, -bx, -by)
            guard = local_rp.buffer(guard_radius, quad_segs=16)
            mask = _rasterize_guard(guard, width, height, res)
            items.append(dict(angle=a, bx=bx, by=by, w=width, h=height, mask=mask, **frame_size))
            if progress:
                progress(s['i'], angle_index + 1, len(angles))
        all_masks[s['i']] = items
    with cache.open('wb') as f:
        pickle.dump(all_masks, f, protocol=pickle.HIGHEST_PROTOCOL)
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
            return fast
    origin, cols, rows = collision_grid(srcs, board_w, board_h, gap, margin, res)
    occ = np.zeros((rows, cols), dtype=np.uint8)
    guard_radius = _guard_buffer_radius(gap, res)
    rotated_guards = {}
    for p in placed:
        i = p['i']
        ang = round(float(p['angle']) % 360.0, 6)
        key = (i, ang)
        if key not in rotated_guards:
            rotated = affinity.rotate(srcs[i]['poly'], p['angle'], origin=(0, 0))
            rotated_guards[key] = rotated.buffer(guard_radius, quad_segs=16)
        poly = affinity.translate(rotated_guards[key], p['tx'], p['ty'])
        min_x, min_y, max_x, max_y = poly.bounds
        x0 = max(0, math.floor((min_x - origin) / res))
        y0 = max(0, math.floor((min_y - origin) / res))
        x1 = min(cols, math.ceil((max_x - origin) / res))
        y1 = min(rows, math.ceil((max_y - origin) / res))
        if x0 >= x1 or y0 >= y1:
            continue
        local = affinity.translate(poly, -(origin + x0 * res), -(origin + y0 * res))
        occ[y0:y1, x0:x1] |= _rasterize_guard(local, x1 - x0, y1 - y0, res)
    return occ


def _board_geometry_valid(srcs, board, board_w, board_h, gap, margin):
    """Exact Shapely contour, frame, and pairwise spacing validation for a single board."""
    if not board:
        return True
    if any('poly' not in srcs[p['i']] for p in board):
        return False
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
    n = len(placed)
    if n < 2 or any('poly' not in srcs[p['i']] for p in placed):
        return placed, 0.0
    target_gap = gap + 0.015
    min_x_lim = margin + 1e-4
    min_y_lim = margin + 1e-4
    rot_cache = {}
    items = [dict(p) for p in placed]
    polys = []
    pbboxes = []
    fbounds = []
    for p in items:
        src = srcs[p['i']]
        key = (p['i'], round(float(p['angle']) % 360.0, 6))
        if key not in rot_cache:
            rpoly = affinity.rotate(src['poly'], p['angle'], origin=(0, 0))
            rbound = (affinity.rotate(src['frame'], p['angle'], origin=(0, 0)).bounds
                      if src.get('frame') is not None else rpoly.bounds)
            rot_cache[key] = (rpoly, rbound)
        rpoly, rbound = rot_cache[key]
        poly = affinity.translate(rpoly, p['tx'], p['ty'])
        polys.append(poly)
        pbboxes.append(poly.bounds)
        fbounds.append((rbound[0] + p['tx'], rbound[1] + p['ty'],
                        rbound[2] + p['tx'], rbound[3] + p['ty']))

    inv_s2 = 1.0 / math.sqrt(2.0)
    directions = ((0.0, -1.0), (-1.0, 0.0), (-inv_s2, -inv_s2))
    total_moved = 0.0

    for _ in range(passes):
        pass_moved = 0.0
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
                    polys[j] for j in range(n)
                    if j != idx
                    and pbboxes[j][2] >= sx0 and pbboxes[j][0] <= sx1
                    and pbboxes[j][3] >= sy0 and pbboxes[j][1] <= sy1
                ]
                poly = polys[idx]

                def is_clear(dist):
                    cand = affinity.translate(poly, ux * dist, uy * dist)
                    if gap > 0.0:
                        for other in nearby:
                            if cand.distance(other) < target_gap:
                                return False
                    else:
                        for other in nearby:
                            if cand.intersection(other).area > 1e-7 or cand.distance(other) < target_gap:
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
                    pbboxes[idx] = new_poly.bounds
                    fbounds[idx] = (fb[0] + dx, fb[1] + dy, fb[2] + dx, fb[3] + dy)
                    pass_moved += lo
        total_moved += pass_moved
        if pass_moved < 0.5:
            break
    if total_moved < 0.1:
        return placed, 0.0
    return items, total_moved


def compact_and_refill(srcs, bank, placed, remaining, board_w, board_h, gap, margin, res, seed,
                       order_mode='large', lookahead=1, progress=None):
    """Compact a board at continuous spacing and pack extra demand into freed space.

    Only commits when at least one extra piece is added and passes exact
    Shapely validation; otherwise leaves ``placed`` and ``remaining`` untouched.
    """
    if len(placed) < 2 or not any(remaining) or any('poly' not in srcs[p['i']] for p in placed):
        return placed
    compacted, moved = compact_board(srcs, placed, board_w, board_h, gap, margin, passes=2)
    if moved < 0.4:
        return placed
    try:
        occ = rasterize_placements(srcs, compacted, board_w, board_h, gap, margin, res)
        rem_trial = list(remaining)
        extra = pack_one(srcs, bank, rem_trial, board_w, board_h, gap, margin, res,
                         seed, 'low', order_mode, max(1, lookahead), progress,
                         initial_occupancy=occ)
        if not extra and order_mode != 'small':
            rem_trial = list(remaining)
            extra = pack_one(srcs, bank, rem_trial, board_w, board_h, gap, margin, res,
                             seed + 17, 'top', 'small', 1, progress,
                             initial_occupancy=occ)
        if not extra:
            return placed
        merged = compacted + extra
        if not _board_geometry_valid(srcs, merged, board_w, board_h, gap, margin):
            return placed
        remaining[:] = rem_trial
        return merged
    except MemoryError:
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


def pack_material_boards(srcs, bank, quantities, args, seed_offset=0, progress=None, *, max_sheets=None):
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

    first_schedule = [('top', 'large'), ('low', 'large'), ('bl', 'mixed'),
                      ('bl', 'balanced'), ('top', 'small'), ('bl', 'random')]
    active_first = sum(q > 0 for q in remaining)
    use_lookahead_first = 1 < active_first <= MAX_LOOKAHEAD_TYPES
    first_trials = []
    if _has_angle_variants(srcs, bank, remaining):
        rem = remaining.copy()
        placed = pack_one(srcs, bank, rem, args.board_width, args.board_height, args.gap, args.margin,
                          args.resolution, args.seed + seed_offset, 'top',
                          'large' if active_first > 1 else 'small', args.lookahead,
                          allowed_angles=ORTHO_ALL)
        if placed:
            first_trials.append((placed, rem))
    # If clean orthogonal large-first already fits the entire job on one board, stop immediately.
    if first_trials and not any(first_trials[0][1]):
        best = first_trials[0]
    else:
        for run in range(args.runs):
            rem = remaining.copy()
            mode, order = first_schedule[run % len(first_schedule)]
            lookahead = max(args.lookahead, 2) if use_lookahead_first and order in ('large', 'balanced', 'mixed') else args.lookahead
            placed = pack_one(srcs, bank, rem, args.board_width, args.board_height, args.gap, args.margin,
                              args.resolution, args.seed + seed_offset + run, mode, order, lookahead,
                              (lambda count, left: progress(0, run + 1, count, left)) if progress else None)
            first_trials.append((placed, rem))
        best = select_best_board(first_trials, srcs_by_id)
    if any(best[1]) and active_first <= 4:
        ortho_order = 'large' if active_first > 1 else 'small'
        for placed, rem in _ortho_row_trials(
                srcs, bank, remaining, args.board_width, args.board_height, args.gap, args.margin,
                args.resolution, args.seed + seed_offset, ortho_order, args.lookahead):
            best = select_best_board([best, (placed, rem)], srcs_by_id)
    if any(best[1]):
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
    if any(best[1]):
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
        trials = []
        active_now = sum(q > 0 for q in remaining)
        use_lookahead_now = 1 < active_now <= MAX_LOOKAHEAD_TYPES
        if _has_angle_variants(srcs, bank, remaining):
            rem = remaining.copy()
            ortho_placed = pack_one(
                srcs, bank, rem, args.board_width, args.board_height, args.gap, args.margin,
                args.resolution, args.seed + seed_offset + 100 + len(result) * 7,
                'top', 'large' if active_now > 1 else 'small', args.lookahead,
                allowed_angles=ORTHO_ALL)
            if ortho_placed:
                trials.append((ortho_placed, rem))
        if trials and not any(trials[0][1]):
            placed, next_remaining = trials[0]
        else:
            for j, (mode, order) in enumerate([('top', 'large'), ('low', 'large'), ('bl', 'mixed')]):
                rem = remaining.copy()
                lookahead = max(args.lookahead, 2) if use_lookahead_now and order in ('large', 'balanced', 'mixed') else args.lookahead
                placed = pack_one(srcs, bank, rem, args.board_width, args.board_height, args.gap, args.margin,
                                  args.resolution, args.seed + seed_offset + 100 + len(result) * 7 + j,
                                  mode, order, lookahead,
                                  (lambda count, left: progress(len(result), j + 1, count, left)) if progress else None)
                trials.append((placed, rem))
            placed, next_remaining = select_best_board(trials, srcs_by_id)
        if any(next_remaining) and active_now <= 4:
            ortho_order = 'large' if active_now > 1 else 'small'
            for cand, rem in _ortho_row_trials(
                    srcs, bank, remaining, args.board_width, args.board_height, args.gap, args.margin,
                    args.resolution, args.seed + seed_offset + 100 + len(result) * 7,
                    ortho_order, args.lookahead):
                placed, next_remaining = select_best_board([(placed, next_remaining), (cand, rem)], srcs_by_id)
        if any(next_remaining):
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
        if any(next_remaining):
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
    return result
