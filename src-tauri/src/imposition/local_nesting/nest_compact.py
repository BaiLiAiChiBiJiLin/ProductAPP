"""Jointly move and rotate large cutouts after the discrete template search.

Each pose is the frame centre and angle (in radians times the frame radius).
Only the four sheet edges constrain the frame. Between parts the constraints
come from closest points on their actual polygons, including concavities.
"""
from collections import deque
from itertools import combinations

from nesting_common import compact_board, pack_batch
import cv2
import numpy as np
import shapely
from shapely import affinity
from shapely.errors import GEOSException


GEOMETRY_ERRORS = (cv2.error, GEOSException, ValueError, RuntimeError, MemoryError)

# Scale angular motion down relative to sliding, to avoid large rotations
# from a single contact. Remember recent contacts across changes of vertex.
_MOTION = np.array([1., 1., .55])


def _rotate(angles):
    c, s = np.cos(angles), np.sin(angles)
    return np.array([[c, -s], [s, c]]).transpose(2, 0, 1)


def _apply(matrices, points):
    return np.einsum('ijk,ik->ij', matrices, points)


def _void_pull(polygons, centres, radii, size, gap):
    """Pull each outline towards its share of the large, empty regions."""
    scale = max(2., max(size) / 300)
    labels = np.zeros(tuple(np.maximum(1, (size[::-1] / scale).astype(int))), np.uint8)
    for i, poly in enumerate(polygons):
        pts = np.rint(shapely.get_coordinates(poly) / scale).astype(np.int32)
        cv2.fillPoly(labels, [pts], i + 1)
    py, px = np.nonzero(labels)
    if not len(py):
        return np.zeros((len(radii), 3))
    distance, nearest = cv2.distanceTransformWithLabels(
        (labels == 0).astype(np.uint8), cv2.DIST_L2, 5, labelType=cv2.DIST_LABEL_PIXEL)
    y, x = np.nonzero(distance * scale > gap + scale)
    lookup = np.zeros(len(py) + 1, int)
    lookup[nearest[py, px]] = np.arange(len(py))
    pixels = lookup[nearest[y, x]]
    iy, ix = py[pixels], px[pixels]
    owner = labels[iy, ix] - 1
    dx, dy = x - ix, y - iy
    torque = (dy * (ix * scale - centres[owner, 0]) - dx * (iy * scale - centres[owner, 1])) / radii[owner]
    pull = np.column_stack([np.bincount(owner, weights=w, minlength=len(radii)) for w in (dx, dy, torque)])
    return pull / max(1., np.abs(pull).max() / 4.)


def _constraints(centres, radii, rotations, half, bounds, i, j, lines, distances, clearance):
    """Linearize pair separation and each rotated frame's edge clearances."""
    n = len(centres)
    a, b = shapely.get_coordinates(lines).reshape(-1, 2, 2).transpose(1, 0, 2)
    normal = b - a
    # During an attempted move two outlines can temporarily intersect.
    touching = distances < 1e-7
    normal[touching] = centres[j[touching]] - centres[i[touching]]
    normal /= np.maximum(1e-9, np.linalg.norm(normal, axis=1))[:, None]

    def spin(point, index):
        arm = point - centres[index]
        return (arm[:, 0] * normal[:, 1] - arm[:, 1] * normal[:, 0]) / radii[index]

    gradient = np.zeros((len(i) + 4 * n, n, 3))
    rows = np.arange(len(i))
    gradient[rows, i, :2] = -normal
    gradient[rows, j, :2] = normal
    gradient[rows, i, 2] = -spin(a, i)
    gradient[rows, j, 2] = spin(b, j)

    derivative = np.stack([-rotations[:, 1], rotations[:, 0]], axis=1)
    extent_change = _apply(np.sign(rotations) * derivative, half) / radii[:, None]
    parts = np.arange(n)
    for side in range(2):
        for axis in range(2):
            rows = len(i) + parts * 2 + axis + side * 2 * n
            gradient[rows, parts, axis] = 1 - 2 * side
            gradient[rows, parts, 2] = -extent_change[:, axis]
    error = np.r_[clearance - distances, .06 - bounds.ravel()]
    return (gradient * _MOTION).reshape(len(gradient), -1), error


def _project(history, pose, pull, gradient, error):
    """Project the desired motion onto recent contact planes via dual FISTA."""
    current = (pose / _MOTION).ravel()
    history.append((gradient, error + gradient @ current))
    matrix = np.vstack([g for g, _ in history])
    residual = np.concatenate([b for _, b in history]) - matrix @ (current + pull.ravel())
    dual = previous = np.zeros(len(residual))
    for step in range(40):
        diff = residual - matrix @ (matrix.T @ dual)
        updated = np.maximum(0., dual + (.23 / len(history)) * diff)
        dual = updated + (step / (step + 3)) * (updated - previous)
        previous = updated
    return ((matrix.T @ previous).reshape(-1, 3) + pull) * _MOTION


def relax(srcs, board, args, height, *, spread=True, passes=60):
    """Try a height or an extra slot. The caller must validate every result."""
    size = np.array([args.board_width - 2 * args.margin, height])
    parts = [srcs[p['i']] for p in board]
    frame_bounds = np.array([s['frame'].bounds for s in parts])
    half = (frame_bounds[:, 2:] - frame_bounds[:, :2]) / 2
    frame_centres = frame_bounds[:, :2] + half
    radii = np.linalg.norm(half, axis=1)
    angles = np.radians([p['angle'] for p in board])
    offsets = np.array([[p['tx'], p['ty']] for p in board]) - args.margin
    pose = np.column_stack((offsets + _apply(_rotate(angles), frame_centres), angles * radii))
    left, right = np.triu_indices(len(board), 1)
    originals = [s['poly'] for s in parts]
    history = deque(maxlen=4)
    exact_step = passes - 5
    pull_steps = passes // 2 if spread else 0
    for step in range(passes):
        # Use fewer vertices only for exploration. Finish on the original
        # polygons, even when the simplified constraints haven't settled.
        exact = step >= exact_step
        if step == 0 or step == exact_step:
            shapes = np.array(originals if exact else [p.simplify(.3) for p in originals])
            vertices, owners = shapely.get_coordinates(shapes, return_index=True)
            vertices -= frame_centres[owners]
        centres = pose[:, :2]
        angles = pose[:, 2] / radii
        rotations = _rotate(angles)
        coords = _apply(rotations[owners], vertices) + centres[owners]
        outlines = shapely.set_coordinates(shapes.copy(), coords)
        extents = _apply(np.abs(rotations), half)
        bounds = np.r_[centres - extents, size - centres - extents]
        clearance = args.gap + (.07 if exact else .16)
        nearby = np.linalg.norm(centres[left] - centres[right], axis=1) < (
            radii[left] + radii[right] + clearance + 5)
        i, j = left[nearby], right[nearby]
        lines = shapely.shortest_line(outlines[i], outlines[j])
        distances = shapely.length(lines)
        if step >= pull_steps and np.all(distances > clearance - .069) and bounds.min() >= -1e-8:
            if exact:
                origins = centres - _apply(rotations, frame_centres) + args.margin
                return [dict(p, tx=float(x), ty=float(y), angle=float(deg) % 360)
                        for p, (x, y), deg in zip(board, origins, np.degrees(angles))]
            exact_step = step + 1
            continue
        active = distances < clearance + 5
        planes = _constraints(centres, radii, rotations, half, bounds, i[active], j[active],
                              lines[active], distances[active], clearance)
        pull = (_void_pull(outlines, centres, radii, size, args.gap)
                if step < pull_steps else np.zeros_like(pose))
        shift = _project(history, pose, pull, *planes)
        largest = np.abs(shift).max()
        if not np.isfinite(largest) or largest < .0005:
            break
        pose += shift / max(1., largest / 4.5)
    return None


def eligible(srcs, board, args):
    """Bound the dense contact solve to templates with large irregular parts."""
    if not 4 <= len(board) <= 32 or args.gap <= 0:
        return False
    parts = [srcs[p['i']] for p in board]
    if any(s.get('line_only') or s.get('excluded_black_ref') for s in parts):
        return False
    return (sum(s['area'] for s in parts) >= .35 * args.board_width * args.board_height
            and any(s['poly'].convex_hull.area > 1.001 * s['area'] for s in parts))


def _waste(srcs, board, args):
    """Occupied height, squared void distance and largest empty disk."""
    scale = max(1., args.board_width / 600, args.board_height / 600)
    grid = np.ones((int(np.ceil(args.board_height / scale)), int(np.ceil(args.board_width / scale))), np.uint8)
    bottom = 0.
    for p in board:
        source = srcs[p['i']]
        frame = affinity.rotate(source['frame'], p['angle'], origin=(0, 0))
        bottom = max(bottom, frame.bounds[3] + p['ty'])
        poly = affinity.rotate(source['poly'], p['angle'], origin=(0, 0))
        points = shapely.get_coordinates(poly) + [p['tx'], p['ty']]
        cv2.fillPoly(grid, [np.rint(points / scale).astype(np.int32)], 0)
    start = int(args.margin / scale)
    cropped = grid[start:int(np.ceil(bottom / scale)), start:grid.shape[1] - start]
    distance = cv2.distanceTransform(cropped, cv2.DIST_L2, 5)
    cropped[[0, -1], :] = 0
    cropped[:, [0, -1]] = 0
    _, radius, _, (x, y) = cv2.minMaxLoc(cv2.distanceTransform(cropped, cv2.DIST_L2, 5))
    return (bottom - args.margin, float(np.sum(distance ** 2)), radius * scale,
            ((x + start) * scale, (y + start) * scale))


def exchange_neighbours(srcs, board, args, validate):
    """Try exchanging two of the three parts closest to the largest void."""
    height, waste, radius, point = _waste(srcs, board, args)
    original = board
    if radius < 3 * args.gap:
        return board
    half = np.array([[srcs[p['i']]['width'], srcs[p['i']]['height']] for p in board]) / 2
    angles = np.array([p['angle'] for p in board])
    origins = np.array([[p['tx'], p['ty']] for p in board])
    centres = origins + _apply(_rotate(np.radians(angles)), half)
    nearest = np.argsort(np.linalg.norm(centres - point, axis=1))[:3]
    for i, j in combinations(nearest, 2):
        if board[i]['i'] == board[j]['i']:
            continue
        for turn in (0, 90, 180, 270):
            trial = board.copy()
            for a, b in ((i, j), (j, i)):
                angle = float(angles[b] + turn) % 360
                offset = _rotate(np.radians([angle]))[0] @ half[a]
                x, y = centres[b] - offset
                trial[a] = dict(board[a], angle=angle, tx=x, ty=y)
            trial = relax(srcs, trial, args, height, spread=False, passes=26)
            if trial is None:
                continue
            for attempt in range(2):
                packed, _ = compact_board(srcs, trial, args.board_width, args.board_height,
                                          args.gap, args.margin, passes=4)
                new_height, score, hole, _ = _waste(srcs, packed, args)
                if new_height > height + 1e-6 or score >= waste or hole > radius:
                    break
                validate([packed])
                board, waste, radius = packed, score, hole
                if attempt == 1:
                    break
                trial = relax(srcs, packed, args, height)
                if trial is None:
                    break
            if board is not original:
                return board
    return board


def squeeze(srcs, board, args, validate):
    """Trade scattered gaps for an uninterrupted strip along the bottom."""
    best = trial = board
    height, waste, _, _ = _waste(srcs, board, args)
    usable = args.board_height - 2 * args.margin
    stride = usable / 40
    target = min(usable - stride, height - 1.)
    for attempt in range(4):
        if target <= 0:
            break
        # Crowded boards with a newly inserted piece sometimes have only
        # a few millimetres of headroom left.
        trial = relax(srcs, trial, args, target)
        if trial is None and attempt == 0 and stride > 4 and height > 2.:
            target = height - 2.
            trial = relax(srcs, board, args, target)
        if trial is None:
            break
        packed, _ = compact_board(srcs, trial, args.board_width, args.board_height,
                                  args.gap, args.margin, passes=4)
        new_height, new_waste, _, _ = _waste(srcs, packed, args)
        if new_height < height - 1. and new_waste < waste:
            validate([packed])
            best, height, waste = packed, new_height, new_waste
        target -= stride
    return best


def insertion_seeds(srcs, board, source, args):
    """Rank potential slots by depth of intrusion, not rectangular overlap.

    A seed can be infeasible. No seed goes into a layout until the group
    has moved apart and passed the full-resolution clearance check.
    """
    scale = max(2., args.board_width / 300, args.board_height / 300)
    shape = (round(args.board_height / scale), round(args.board_width / scale))
    if min(shape) < 2:
        return []
    free = np.ones(shape, np.uint8)
    for p in board:
        poly = affinity.rotate(srcs[p['i']]['poly'], p['angle'], origin=(0, 0))
        points = shapely.get_coordinates(poly) + [p['tx'], p['ty']]
        cv2.fillPoly(free, [np.rint(points / scale).astype(np.int32)], 0)
    inside = cv2.distanceTransform(1 - free, cv2.DIST_L2, 5)
    outside = cv2.distanceTransform(free, cv2.DIST_L2, 5)
    penalty = np.maximum(0., args.gap + inside * scale - outside * scale) ** 2
    choices = []
    for angle in range(0, 360, 15):
        x, y, right, bottom = affinity.rotate(source['frame'], angle, origin=(0, 0)).bounds
        rows, cols = np.ceil([(bottom - y) / scale, (right - x) / scale]).astype(int)
        if rows > shape[0] or cols > shape[1]:
            continue
        mask = np.zeros((rows, cols), np.float32)
        poly = affinity.rotate(source['poly'], angle, origin=(0, 0))
        points = shapely.get_coordinates(poly) - [x, y]
        cv2.fillPoly(mask, [np.rint(points / scale).astype(np.int32)], 1)
        scores = cv2.matchTemplate(penalty, mask, cv2.TM_CCORR)
        for _ in range(3):
            value, _, (u, v), _ = cv2.minMaxLoc(scores)
            # Deep overlaps take more than a local adjustment to resolve.
            if value * scale ** 2 > source['area'] * (args.gap + 4.) ** 2:
                break
            choices.append((value, angle, u * scale - x, v * scale - y))
            cv2.circle(scores, (u, v), max(1, round(30 / scale)), 1e10, -1)
    if not choices or min(choices)[0] * scale ** 2 > source['area'] * (args.gap + 2.) ** 2:
        return []
    return [dict(i=source['i'], angle=a, tx=x, ty=y) for _, a, x, y in sorted(choices)[:5]]


def gather_tail(srcs, bank, board, args, specs, validate):
    """Repack the reduced donor, preferring a full-width remnant."""
    best = board
    score = _waste(srcs, board, args)
    for trial, remaining in pack_batch(bank, specs):
        if any(remaining):
            continue
        value = _waste(srcs, trial, args)
        if value < score:
            best, score = trial, value
    packed, _ = compact_board(srcs, best, args.board_width, args.board_height,
                              args.gap, args.margin, passes=4)
    if 4 <= len(packed) <= 32:
        packed = squeeze(srcs, packed, args, validate)
    return packed
