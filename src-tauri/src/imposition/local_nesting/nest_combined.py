"""Sheet-first optimization with true-shape tail repair.

Both full baselines share one contour/mask bank. A bounded local improvement
then removes low-density sheets and really searches the occupied space on other
sheets. Candidate limits control additional work; no wall-clock limit cancels a
job or throws away its last validated complete result.
"""
from collections import Counter
import math
import random

from shapely import affinity

from nesting_common import (
    ORTHO_ALL,
    ORTHO_HORIZONTAL,
    ORTHO_VERTICAL,
    build_masks,
    compact_and_refill,
    compact_board,
    non_orthogonal_count,
    orthogonalize_boards,
    pack_material_boards,
    pack_batch,
    pack_one,
    pack_one_columns,
)
from nest_uniform import pack_uniform_boards
from nest_compact import GEOMETRY_ERRORS, eligible, exchange_neighbours, gather_tail, insertion_seeds, relax, squeeze
from nest_replan import occupied_grid
from nesting_profile import profile_stage
from nesting_rust import MaskBank, core_status

MAX_REPAIR_SEARCHES = 32
MAX_DONORS = 6
MAX_RECEIVERS = 8
MAX_REPAIR_ROUNDS = 2
MAX_TEMPLATE_SEARCHES = 96
MAX_TEMPLATE_NEIGHBORHOODS = 12
MAX_MIXED_TEMPLATES = 8
MAX_MIXED_TRIALS = 96
MAX_TAPER_TRIALS = 64
MAX_MIXED_MASK_BYTES = 64 * 1024 * 1024
# Keep the historical score in diagnostics for comparison with earlier runs.
SHEET_WEIGHT = 3
CUTTING_LAYOUT_WEIGHT = 2


def _round(value):
    """Match Math.round(value * 100) / 100, including negative coordinates."""
    return math.floor(float(value) * 100 + .5) / 100


MAX_DILUTED_PACKABLE_HEADROOM = 0.15


class CuttingScore:
    """The UI's cutting identity, separate from printed-artwork template identity."""
    def __init__(self, srcs, origin=(0., 0.), *, headroom_fn=None):
        self.srcs = srcs
        self.origin = origin
        self.headroom_fn = headroom_fn
        self.shape_ids = {}
        shapes = {}
        for source in srcs:
            # Keep the original point order. Shapely adds a closing vertex to
            # exterior.coords, so that representation is not the protocol key.
            points = source.get('polygon')
            if points is None:
                points = list(source['poly'].exterior.coords)[:-1]
            shape = (tuple((_round(x), _round(y)) for x, y in points),
                     _round(source['width']), _round(source['height']))
            if shape not in shapes:
                shapes[shape] = len(shapes)
            self.shape_ids[source['i']] = shapes[shape]
        self.frame_cache = {}
        self.board_cache = {}

    def board(self, board):
        ident = id(board)
        cached = self.board_cache.get(ident)
        if cached is not None and cached[0] is board:
            return cached[1:]
        entries = []
        left, top, right, bottom = math.inf, math.inf, -math.inf, -math.inf
        for placement in board:
            i, angle = placement['i'], placement['angle']
            source = self.srcs[i]
            frame_key = (i, angle)
            if frame_key not in self.frame_cache:
                self.frame_cache[frame_key] = affinity.rotate(source['frame'], angle, origin=(0, 0)).bounds
            min_x, min_y, max_x, max_y = self.frame_cache[frame_key]
            x, y = placement['tx'] + min_x, placement['ty'] + min_y
            entries.append((self.shape_ids[i], _round(x + self.origin[0]),
                            _round(y + self.origin[1]), _round(angle % 360)))
            left, top = min(left, x), min(top, y)
            right, bottom = max(right, placement['tx'] + max_x), max(bottom, placement['ty'] + max_y)
        key = tuple(sorted(entries))
        # Once sheet and cutting counts tie, a smaller occupied bounding area
        # leaves a larger contiguous edge remnant. It is only a tie-break proxy.
        footprint = max(0., right - left) * max(0., bottom - top) if board else 0.
        self.board_cache[ident] = (board, key, footprint)
        return key, footprint

    def score(self, boards):
        programs, footprint = set(), 0.
        for board in boards:
            key, area = self.board(board)
            programs.add(key)
            footprint += area
        sheets, layouts = len(boards), len(programs)
        return SHEET_WEIGHT * sheets + CUTTING_LAYOUT_WEIGHT * layouts, sheets, layouts, round(footprint, 7)

    def _is_over_diluted(self, boards):
        if self.headroom_fn is None or len(boards) < 2:
            return False
        # Only inspect the fullest board: if even the fullest board can still
        # pack >15% additional demand by actual nesting, the plan diluted all
        # boards evenly instead of filling front boards and leaving a clean tail.
        fullest = max(boards, key=lambda b: (_area(b, self.srcs), len(b)))
        return self.headroom_fn(fullest) > MAX_DILUTED_PACKABLE_HEADROOM

    def rank(self, boards):
        """Never spend another sheet to save cutting programs."""
        _, sheets, layouts, footprint = self.score(boards)
        over_diluted = 1 if self._is_over_diluted(boards) else 0
        print_templates = len({_art_key(board) for board in boards})
        sheet_areas = [_area(board, self.srcs) for board in boards]
        min_area = round(min(sheet_areas), 3) if sheet_areas else 0.0
        max_area = round(max(sheet_areas), 3) if sheet_areas else 0.0
        concentration = round(sum(area * area for area in sheet_areas), 3)
        non_ortho = sum(non_orthogonal_count(board) for board in boards)
        return (sheets, over_diluted, layouts, print_templates,
                min_area, -max_area, -concentration, non_ortho, footprint)

    def metrics(self, boards):
        score = self.score(boards)
        return dict(score=score[0], sheets=score[1], cuttingLayouts=score[2], occupiedEnvelope=score[3])


def _validate_complete(srcs, quantities, boards, validate):
    if not boards or any(not board for board in boards):
        raise ValueError('综合最少候选包含空板或未生成版面')
    actual = Counter()
    for board in boards:
        for placement in board:
            i = placement.get('i')
            if isinstance(i, bool) or not isinstance(i, int) or not 0 <= i < len(srcs):
                raise ValueError('综合最少候选引用无效的图片轮廓')
            if any(not math.isfinite(float(placement[key])) for key in ('angle', 'tx', 'ty')):
                raise ValueError('综合最少候选包含无效位置')
            actual[i] += 1
    if any(actual[i] != quantity for i, quantity in enumerate(quantities)):
        raise ValueError('综合最少候选未满足每款图片的完整 QT')
    validate(boards)


def _art_key(board):
    # Never let identical silhouettes mix the source inventories while choosing
    # repair trials; cutting equivalence is used only for the objective score.
    return tuple(sorted((p['i'], p['angle'], p['tx'], p['ty']) for p in board))


def _area(board, srcs):
    return sum(srcs[p['i']]['area'] for p in board)


def _template_groups(boards, indices=None):
    groups = {}
    for index in range(len(boards)) if indices is None else indices:
        groups.setdefault(_art_key(boards[index]), []).append(index)
    return list(groups.values())


def _donor_sets(boards, srcs):
    selected, seen = [], set()
    order = sorted(range(len(boards)), key=lambda index: (_area(boards[index], srcs), len(boards[index]), -index))
    for index in order:
        key = _art_key(boards[index])
        if key in seen:
            continue
        seen.add(key)
        selected.append(index)
        if len(selected) == MAX_DONORS:
            break
    # A two-sheet donor can remove a second cutting layout and make a move
    # worthwhile even when a single tail would split a repeated program.
    trials = [(index,) for index in selected[:3]]
    if len(order) >= 2:
        trials.append(tuple(order[:2]))
    trials.extend((index,) for index in selected[3:])
    return trials


def _make_headroom_probe(job, args):
    """Measure extra packable capacity on a board by actual nesting (cached per layout)."""
    srcs, bank, quantities = job['srcs'], job['bank'], job['quantities']
    active_srcs = [s for s in srcs if quantities[s['i']] > 0]
    probe_cache = {}

    def headroom(board):
        if not board or not active_srcs:
            return 0.0
        key = _art_key(board)
        if key in probe_cache:
            return probe_cache[key]
        board_area = _area(board, srcs)
        if board_area <= 0:
            probe_cache[key] = 0.0
            return 0.0
        counts = Counter(p['i'] for p in board)
        rem = [max(0, quantities[i] - counts[i]) for i in range(len(srcs))]
        if not any(rem):
            probe_cache[key] = 0.0
            return 0.0
        try:
            occupancy = occupied_grid(srcs, board, args, bank=bank)
            extra = pack_one(
                active_srcs, bank, rem, args.board_width, args.board_height,
                args.gap, args.margin, args.resolution, args.seed + 901,
                'low' if len(active_srcs) > 1 else 'top',
                'large' if len(active_srcs) > 1 else 'small',
                1, initial_occupancy=occupancy)
            ratio = _area(extra, srcs) / board_area if extra else 0.0
        except (Exception, SystemExit):
            ratio = 0.0
        probe_cache[key] = ratio
        return ratio

    return headroom


def improve_occupied_boards(job, args, baseline, *, validate, origin=(0., 0.), progress=None,
                            max_searches=MAX_REPAIR_SEARCHES, diagnostics=None, headroom_fn=None):
    """Try bounded true-shape tail transfers, retaining a validated full baseline."""
    srcs, bank, quantities = job['srcs'], job['bank'], job['quantities']
    _validate_complete(srcs, quantities, baseline, validate)
    scorer = CuttingScore(srcs, origin, headroom_fn=headroom_fn or _make_headroom_probe(job, args))
    best = baseline
    best_rank = scorer.rank(best)
    best_score = scorer.score(best)
    active_total = sum(q > 0 for q in quantities)
    effective_max = min(max_searches, 12) if (max_searches == MAX_REPAIR_SEARCHES and active_total > 12) else max_searches
    board_area = (args.board_width - 2 * args.margin) * (args.board_height - 2 * args.margin)
    searches, accepted = 0, 0
    failures = []
    occ_cache = {}
    compact_cache = {}

    def _board_occ(board):
        key = _art_key(board)
        if key not in occ_cache:
            occ_cache[key] = occupied_grid(srcs, board, args, bank=bank)
        return occ_cache[key]

    def _board_compact_occ(board):
        key = _art_key(board)
        if key not in compact_cache:
            compacted, moved = compact_board(
                srcs, board, args.board_width, args.board_height,
                args.gap, args.margin, passes=2)
            if moved >= 0.4:
                compact_cache[key] = (compacted, occupied_grid(srcs, compacted, args))
            else:
                compact_cache[key] = None
        return compact_cache[key]

    for round_index in range(MAX_REPAIR_ROUNDS):
        improved = False
        if len(best) < 2:
            break
        for donors in _donor_sets(best, srcs):
            if searches >= effective_max:
                break
            donor_set = set(donors)
            donor_area = sum(_area(best[index], srcs) for index in donors)
            receiver_order = sorted(_template_groups(best, (index for index in range(len(best)) if index not in donor_set)),
                                    key=lambda indices: (_area(best[indices[0]], srcs), len(best[indices[0]]), indices[0]))[:MAX_RECEIVERS]
            if not receiver_order:
                continue
            receiver_caps = [
                max(0.0, 0.96 * board_area - _area(best[indices[0]], srcs)) * len(indices)
                for indices in receiver_order
            ]
            if board_area > 0 and donor_area > sum(receiver_caps) + 1e-6:
                continue
            allow_compact = board_area > 0 and donor_area <= 0.30 * board_area
            for mode_idx, (mode, order_mode) in enumerate([('low', 'large'), ('top', 'small')]):
                if searches >= effective_max:
                    break
                remaining = [0] * len(srcs)
                for index in donors:
                    for placement in best[index]:
                        remaining[placement['i']] += 1
                candidate = list(best)
                failed = False
                for r_pos, indices in enumerate(receiver_order):
                    if not any(remaining) or searches >= effective_max:
                        break
                    rem_area = sum(srcs[i]['area'] * q for i, q in enumerate(remaining) if q > 0)
                    if board_area > 0 and rem_area > sum(receiver_caps[r_pos:]) + 1e-6:
                        break
                    index = indices[0]
                    fixed = candidate[index]
                    before = list(remaining)
                    active_donor_srcs = [s for s in srcs if remaining[s['i']] > 0]
                    searches += 1
                    if progress:
                        progress(f'综合优化第 {round_index + 1} 轮：将 {len(donors)} 块尾板的余量补入已有版式空隙（搜索 {searches}/{effective_max}）',
                                 searches, effective_max)
                    try:
                        occupancy = _board_occ(fixed)
                        additions = pack_one(active_donor_srcs, bank, remaining, args.board_width, args.board_height,
                                             args.gap, args.margin, args.resolution, args.seed + searches,
                                             mode, order_mode, max(1, args.lookahead),
                                             initial_occupancy=occupancy)
                        base_board = fixed
                        # Only compact the receiver board for genuine sparse tails (<=30% board area)
                        # so full/dense donors never pay double search + compaction cost.
                        if allow_compact and any(remaining) and len(fixed) >= 2:
                            cached_compact = _board_compact_occ(fixed)
                            if cached_compact is not None:
                                compacted, occ_compact = cached_compact
                                rem_compact = list(before)
                                add_compact = pack_one(
                                    active_donor_srcs, bank, rem_compact, args.board_width, args.board_height,
                                    args.gap, args.margin, args.resolution, args.seed + searches + 313,
                                    mode, order_mode, max(1, args.lookahead),
                                    initial_occupancy=occ_compact)
                                if add_compact and sum(rem_compact) < sum(remaining):
                                    base_board = compacted
                                    additions = add_compact
                                    remaining[:] = rem_compact
                        if additions:
                            touched = base_board + additions
                            validate([touched])
                            counts = Counter(p['i'] for p in additions)
                            repeat = min(len(indices), min(before[i] // count for i, count in counts.items()))
                            for i, count in counts.items():
                                remaining[i] -= count * (repeat - 1)
                            for receiving_index in indices[:repeat]:
                                candidate[receiving_index] = touched
                    except (Exception, SystemExit) as exc:
                        failures.append(str(exc))
                        remaining[:] = before
                        failed = True
                        break
                if failed or any(remaining):
                    # On high-SKU jobs, if the first pass could not absorb even half of donor area,
                    # the alternate ordering will not suddenly fit the entire donor board either.
                    if not failed and mode_idx == 0 and active_total > 12 and donor_area > 0:
                        leftover_area = sum(srcs[i]['area'] * q for i, q in enumerate(remaining) if q > 0)
                        if leftover_area > 0.5 * donor_area:
                            break
                    continue
                candidate = [board for index, board in enumerate(candidate) if index not in donor_set]
                try:
                    _validate_complete(srcs, quantities, candidate, validate)
                except (Exception, SystemExit) as exc:
                    failures.append(str(exc))
                    continue
                candidate_rank = scorer.rank(candidate)
                if candidate_rank < best_rank:
                    best, best_rank, best_score = candidate, candidate_rank, scorer.score(candidate)
                    improved = True
                    accepted += 1
                    if progress:
                        progress(f'已改进：{best_score[1]} 块板材 + {best_score[2]} 套切割布局，综合评分 {best_score[0]}', searches, effective_max)
                    break
            if improved:
                break
        if not improved or searches >= effective_max:
            break
    if diagnostics is not None:
        diagnostics.update(seededSearches=searches, acceptedRepairs=accepted, rejectedCandidates=len(failures), final=scorer.metrics(best))
    return best


def _template_neighborhoods(boards, srcs, board_area):
    """Destroy small subsets, including copies drawn from repeated templates.

    A scarce/one-off tail is combined with one to three copies of a repeatable
    layout. The rest of every repeated template remains untouched. This lets a
    few new programs absorb remainder products without fragmenting all copies.
    """
    groups = _template_groups(boards)
    tails = sorted(groups, key=lambda group: (len(group) > 1, _area(boards[group[0]], srcs), len(group)))[:4]
    repeats = sorted((group for group in groups if len(group) > 1), key=lambda group: -len(group))[:3]
    candidates = set()
    for left in range(len(tails)):
        for right in range(left + 1, len(tails)):
            candidates.add(tuple(sorted((tails[left][0], tails[right][0]))))
    for tail in tails:
        for group in repeats:
            if tail is group:
                continue
            for count in (1, 2, 3):
                if count <= len(group):
                    candidates.add(tuple(sorted([tail[0], *group[:count]])))
    for left in range(min(3, len(tails))):
        for right in range(left + 1, min(3, len(tails))):
            for group in repeats:
                indices = set([tails[left][0], tails[right][0], *group[:2]])
                if len(indices) > 2:
                    candidates.add(tuple(sorted(indices)))
            if len(repeats) >= 2:
                candidates.add(tuple(sorted({tails[left][0], tails[right][0], repeats[0][0], repeats[1][0]})))
    # Consolidate two smaller repeated templates (e.g. 2+2 -> 4) into one template.
    for left in range(len(repeats)):
        for right in range(left + 1, len(repeats)):
            if len(repeats[left]) + len(repeats[right]) <= 5:
                candidates.add(tuple(sorted([*repeats[left], *repeats[right]])))
    if len(tails) >= 3:
        three_tails = {group[0] for group in tails[:3]}
        candidates.add(tuple(sorted(three_tails)))
        for group in repeats:
            for count in (1, 2, 3):
                candidates.add(tuple(sorted(three_tails | set(group[:count]))))
    def measures(indices):
        area = sum(_area(boards[i], srcs) for i in indices)
        removed_programs = sum(all(i in indices for i in group) for group in groups)
        distinct_programs = len({_art_key(boards[i]) for i in indices})
        density = area / max(1, len(indices) - 1) / board_area
        same_sheet_density = area / len(indices) / board_area
        return density, removed_programs, distinct_programs, same_sheet_density
    # Favor both plausible physical density and few new programs. Also retain
    # multi-program neighborhoods that can consolidate layouts at the same
    # sheet count even when removing a sheet is physically impossible.
    measured = {indices: measures(indices) for indices in candidates if len(indices) > 1}
    eligible = [indices for indices, (density, _, distinct, same_d) in measured.items()
                if density <= 1 + 1e-7 or (distinct >= 2 and same_d <= 1 + 1e-7)]
    queues = [
        sorted(eligible, key=lambda p: (measured[p][0], len(p), p)),
        sorted(eligible, key=lambda p: (len(p) - measured[p][1], measured[p][0], p)),
        sorted(eligible, key=lambda p: (-measured[p][1], -measured[p][2], measured[p][3], p)),
    ]
    selected = []
    while any(queues) and len(selected) < MAX_TEMPLATE_NEIGHBORHOODS:
        for queue in queues:
            while queue and queue[0] in selected:
                queue.pop(0)
            if queue and len(selected) < MAX_TEMPLATE_NEIGHBORHOODS:
                selected.append(queue.pop(0))
    return selected


def improve_template_boards(job, args, baseline, *, validate, origin=(0., 0.), progress=None,
                            max_searches=MAX_TEMPLATE_SEARCHES, diagnostics=None, headroom_fn=None):
    """Release positions in a template neighborhood, repack, and commit atomically."""
    srcs, bank, quantities = job['srcs'], job['bank'], job['quantities']
    _validate_complete(srcs, quantities, baseline, validate)
    scorer = CuttingScore(srcs, origin, headroom_fn=headroom_fn or _make_headroom_probe(job, args))
    best, best_rank, best_score = baseline, scorer.rank(baseline), scorer.score(baseline)
    active_total = sum(q > 0 for q in quantities)
    effective_max = min(max_searches, 32) if (max_searches == MAX_TEMPLATE_SEARCHES and active_total > 12) else max_searches
    board_area = (args.board_width - 2 * args.margin) * (args.board_height - 2 * args.margin)
    searches = accepted = rejected = complete_rejected = 0
    complete_scores = []
    improvements = []
    failed_trials = set()
    # (mode, order, lookahead, first_repeat, use_columns, allowed_angles)
    la = 2 if active_total <= 6 else 1
    variants = [
        ('top', 'large', la, 1, False, ORTHO_ALL),
        ('top', 'large', la, 1, False, None),
        ('low', 'large', la, 1, False, None),
        ('top', 'large', la, 1, True, None),
        ('bl', 'mixed', la, 1, False, None),
        ('top', 'large', la, 2, False, ORTHO_ALL),
        ('top', 'large', la, 2, False, None),
        ('low', 'large', la, 2, False, None),
        ('top', 'large', la, 4, False, ORTHO_ALL),
        ('top', 'large', la, 2, True, None),
        ('top', 'large', la, 2, False, ORTHO_VERTICAL),
    ]
    while searches < effective_max and len(best) > 1:
        neighborhoods = _template_neighborhoods(best, srcs, args.board_width * args.board_height)
        improved = False
        for variant, (mode, order, lookahead, first_repeat, use_columns, allowed_angles) in enumerate(variants):
            for indices in neighborhoods:
                if searches >= effective_max:
                    break
                distinct_released = len({_art_key(best[index]) for index in indices})
                if first_repeat >= 2 and len(indices) < first_repeat:
                    continue
                if first_repeat >= 2 and len(indices) == 2 and distinct_released < 2:
                    continue
                remaining = [0] * len(srcs)
                for index in indices:
                    for placement in best[index]:
                        remaining[placement['i']] += 1
                trial_sig = (tuple(remaining), mode, order, lookahead, first_repeat, use_columns, allowed_angles)
                if trial_sig in failed_trials:
                    continue
                active_sources = [source for source in srcs if remaining[source['i']]]
                # Allow same-sheet-count consolidation when multiple distinct
                # layouts are released; otherwise require removing at least one sheet.
                max_replacement = len(indices) if (distinct_released >= 2 and first_repeat >= 2) else len(indices) - 1
                replacement = []
                failed = False
                while any(remaining) and len(replacement) < max_replacement and searches < effective_max:
                    searches += 1
                    if progress:
                        progress(f'模板重组：释放 {len(indices)} 块板材的位置，第 {variant + 1} 种排列；尚余 {sum(remaining)} QT（搜索 {searches}/{effective_max}）', searches, effective_max)
                    before = list(remaining)
                    try:
                        trial = [quantity // first_repeat for quantity in remaining] if not replacement and first_repeat > 1 else list(remaining)
                        if not any(trial):
                            trial = list(remaining)
                        if use_columns:
                            transposed_angles = None if allowed_angles is None else tuple(
                                (float(angle) - 90.0) % 360.0 for angle in allowed_angles)
                            raw = pack_one(
                                active_sources, bank, trial, args.board_height, args.board_width,
                                args.gap, args.margin, args.resolution, args.seed + 1009 * variant,
                                mode, order, lookahead, allowed_angles=transposed_angles)
                            placed = [dict(p, angle=(p['angle'] + 90) % 360,
                                           tx=args.board_width - p['ty'], ty=p['tx']) for p in raw]
                        else:
                            placed = pack_one(
                                active_sources, bank, trial, args.board_width, args.board_height,
                                args.gap, args.margin, args.resolution, args.seed + 1009 * variant,
                                mode, order, lookahead, allowed_angles=allowed_angles)
                        if not placed:
                            failed = True
                            break
                        validate([placed])
                        counts = Counter(p['i'] for p in placed)
                        repeat = min(max_replacement - len(replacement), min(before[i] // count for i, count in counts.items()))
                        for i, count in counts.items():
                            remaining[i] -= count * repeat
                        # On the last allowed replacement sheet, try continuous compaction
                        # to swallow a small leftover tail and complete the sheet reduction.
                        if (any(remaining) and repeat == 1
                                and len(replacement) + 1 == max_replacement):
                            rem_area = sum(srcs[i]['area'] * q for i, q in enumerate(remaining) if q > 0)
                            if rem_area <= 0.22 * board_area:
                                rem_rescue = list(remaining)
                                rescued = compact_and_refill(
                                    srcs, bank, placed, rem_rescue, args.board_width, args.board_height,
                                    args.gap, args.margin, args.resolution, args.seed + 1009 * variant + 71,
                                    order, lookahead)
                                if len(rescued) > len(placed):
                                    validate([rescued])
                                    placed = rescued
                                    remaining[:] = rem_rescue
                        replacement.extend([placed] * repeat)
                    except (Exception, SystemExit):
                        rejected += 1
                        failed = True
                        break
                if failed or any(remaining):
                    failed_trials.add(trial_sig)
                    continue
                removed = set(indices)
                candidate = [board for i, board in enumerate(best) if i not in removed] + replacement
                try:
                    _validate_complete(srcs, quantities, candidate, validate)
                except (Exception, SystemExit):
                    rejected += 1
                    failed_trials.add(trial_sig)
                    continue
                candidate_rank = scorer.rank(candidate)
                candidate_score = scorer.score(candidate)
                summary = candidate_score[:3]
                if summary not in complete_scores:
                    complete_scores.append(summary)
                if candidate_rank < best_rank:
                    best, best_rank, best_score = candidate, candidate_rank, candidate_score
                    accepted += 1
                    improved = True
                    improvements.append(dict(search=searches, releasedSheets=len(indices), replacementSheets=len(replacement),
                                             sheets=best_score[1], cuttingLayouts=best_score[2], score=best_score[0]))
                    if progress:
                        progress(f'模板重组已改进：{best_score[1]} 块板材，{best_score[2]} 套切割布局，综合评分 {best_score[0]}', searches, effective_max)
                    break
                failed_trials.add(trial_sig)
                complete_rejected += 1
            if improved or searches >= effective_max:
                break
        if not improved:
            break
    if diagnostics is not None:
        diagnostics.update(templateSearches=searches, acceptedTemplateRepairs=accepted,
                           rejectedTemplateCandidates=rejected, completeRejectedByCost=complete_rejected,
                           completeTemplateScores=complete_scores, templateImprovements=improvements, final=scorer.metrics(best))
    return best


def _take_from_donors(boards, donors, needed, donor_groups=()):
    """Remove the exact transferred inventory, preserving repeated donor groups when possible."""
    for group in donor_groups:
        repeat_d = len(group)
        if repeat_d < 2 or not any(needed.values()):
            continue
        template_counts = Counter(p['i'] for p in boards[group[0]])
        shared_take = {}
        for i, count in list(needed.items()):
            if count >= repeat_d and template_counts.get(i, 0) > 0:
                each = min(template_counts[i], count // repeat_d)
                if each > 0:
                    shared_take[i] = each
        if shared_take:
            for index in group:
                rem = dict(shared_take)
                keep = []
                for p in boards[index]:
                    if rem.get(p['i'], 0) > 0:
                        rem[p['i']] -= 1
                    else:
                        keep.append(p)
                boards[index] = keep
            for i, each in shared_take.items():
                needed[i] -= each * repeat_d
    for index in donors:
        if not any(needed.values()):
            return
        keep = []
        for p in boards[index]:
            if needed[p['i']] > 0:
                needed[p['i']] -= 1
            else:
                keep.append(p)
        boards[index] = keep
    if any(needed.values()):
        raise ValueError("补排数量超过后续板材的可用数量")


def tighten_repeated_from_later_boards(job, args, boards, validate, *, rank):
    """Pool demand from later templates, then fill every copy of a receiver equally."""
    if len(boards) < 3:
        return boards
    srcs, bank, quantities = job['srcs'], job['bank'], job['quantities']
    best, best_rank = boards, None
    searches = 0
    for _ in range(4):
        groups = _template_groups(best)
        later_counts = Counter(dict(enumerate(quantities)))
        improved = False
        for group_index, receivers in enumerate(groups):
            later_counts.subtract(p['i'] for index in receivers for p in best[index])
            repeat = len(receivers)
            if repeat < 2:
                continue
            quota = [later_counts[i] // repeat for i in range(len(srcs))]
            if not any(quota):
                continue
            if searches >= MAX_REPAIR_SEARCHES:
                return best
            searches += 1
            receiver = best[receivers[0]]
            active = [source for source in srcs if quota[source['i']] > 0]
            order = 'large' if len(active) > 1 else 'small'
            try:
                occupancy = occupied_grid(srcs, receiver, args, bank=bank)
                rem_quota = list(quota)
                additions = pack_one(srcs, bank, rem_quota, args.board_width, args.board_height,
                                     args.gap, args.margin, args.resolution, args.seed + 733,
                                     'top', order, max(1, args.lookahead), initial_occupancy=occupancy)
                if not additions:
                    rem_quota = list(quota)
                    additions = pack_one(srcs, bank, rem_quota, args.board_width, args.board_height,
                                         args.gap, args.margin, args.resolution, args.seed + 751,
                                         'low', order, max(1, args.lookahead), initial_occupancy=occupancy)
                base_board = receiver + additions if additions else receiver
                refilled = compact_and_refill(
                    srcs, bank, base_board, rem_quota, args.board_width, args.board_height,
                    args.gap, args.margin, args.resolution, args.seed + 733, order, max(1, args.lookahead))
                added = Counter(p['i'] for p in refilled) - Counter(p['i'] for p in receiver)
                if not added or any(count > quota[i] for i, count in added.items()):
                    continue
                to_remove = Counter({i: count * repeat for i, count in added.items()})
                donors = sorted(
                    (index for group in groups[group_index + 1:] for index in group
                     if any(p['i'] in added for p in best[index])),
                    key=lambda index: (_area(best[index], srcs), index),
                )
                candidate = list(best)
                for index in receivers:
                    candidate[index] = refilled
                _take_from_donors(candidate, donors, to_remove, groups[group_index + 1:])
                candidate = [board for board in candidate if board]
                compacted_by_key = {}
                for d_idx in range(len(candidate)):
                    if d_idx < len(receivers):
                        continue
                    key = _art_key(candidate[d_idx])
                    if key not in compacted_by_key:
                        c_board, c_moved = compact_board(
                            srcs, candidate[d_idx], args.board_width, args.board_height,
                            args.gap, args.margin, passes=4)
                        compacted_by_key[key] = c_board if c_moved >= 0.4 else candidate[d_idx]
                    candidate[d_idx] = compacted_by_key[key]
                _validate_complete(srcs, quantities, candidate, validate)
                if best_rank is None:
                    best_rank = rank(best)
                candidate_rank = rank(candidate)
            except (ValueError, RuntimeError, MemoryError, SystemExit):
                continue
            # Fill earlier repeats when the primary objective ties. All of the
            # same artwork is removed from later sheets at its existing positions.
            if candidate_rank <= best_rank:
                best, best_rank = candidate, candidate_rank
                improved = True
                break
        if not improved:
            break
    return best


def _mixed_trials(active, quota, args, rng):
    """Alternate row and column searches with different artwork priorities."""
    specs = []
    for trial in range(MAX_MIXED_TRIALS):
        ordered = active.copy()
        if trial % 3 == 0:
            ordered.sort(key=lambda s: -s['area'] * (.7 + .6 * rng.random()))
        elif trial % 3 == 1:
            rng.shuffle(ordered)
        else:
            ordered.sort(key=lambda s: -s['width'] * s['height'] * (.6 + .8 * rng.random()))
        specs.append(dict(
            srcs=ordered, remaining=quota, board_w=args.board_width, board_h=args.board_height,
            gap=args.gap, margin=args.margin, res=args.resolution, seed=rng.randrange(100000),
            mode=('top', 'low', 'bl')[trial % 3], order_mode='input',
            lookahead=1 + (trial // 2) % 2, columns=trial % 2 == 0))
    return specs


def _search_run_tail(job, args, bank, demand, batches, order, validate):
    """Keep three distinct remaining inventories instead of committing to the first board."""
    srcs = job['srcs']
    weights = [s['area'] + args.gap / 2 * s['poly'].length
               + .6 * (s['poly'].convex_hull.area - s['area']) for s in srcs]
    average = sum(w * n for w, n in zip(weights, job['quantities'])) / sum(job['quantities'])
    frontier = [([], demand)]
    rng = random.Random(args.seed)
    for step, copies in enumerate(batches):
        options = []
        later = batches[step + 1:]
        divisor = math.gcd(*later) if later else 1
        for prefix, quantities in frontier:
            quota = [n // copies for n in quantities]
            active = [s for s in order if quota[s['i']]]
            if not active:
                continue
            trials = _mixed_trials(active, quota, args, rng)[:MAX_TAPER_TRIALS]
            for board, unused in pack_batch(bank, trials):
                if not board:
                    continue
                left = tuple(n - copies * (limit - rest)
                             for n, limit, rest in zip(quantities, quota, unused))
                if (not later and any(left)) or any(n % divisor for n in left):
                    continue
                # Penalize both leftover pieces and difficult, large outlines.
                cost = sum((w + average) * n for w, n in zip(weights, left))
                options.append((cost, prefix, board, left))
        options.sort(key=lambda entry: entry[0])
        frontier, seen = [], set()
        attempts = 0
        for _, prefix, board, left in options:
            if left in seen:
                continue
            attempts += 1
            if attempts > 9:
                break
            try:
                validate([board])
            except ValueError:
                # The trial grid is optimistic. Only accept original die lines
                # at the requested spacing and with every frame in bounds.
                # Limit the dense contact matrix, not valid board capacity.
                if len(board) > 48:
                    continue
                board = relax(srcs, board, args, args.board_height - 2 * args.margin,
                              spread=False, passes=30)
                if not board:
                    continue
                validate([board])
            candidate = prefix + [board] * copies
            if not any(left):
                return candidate
            seen.add(left)
            frontier.append((candidate, left))
            if len(frontier) == 3:
                break
        if not frontier:
            break
    return None


def _front_loaded_run(job, args, active, validate):
    """Search a full repeated run plus its exact remainder, including mixed sizes."""
    bank, quantities = job['bank'], job['quantities']
    width = args.board_width - 2 * args.margin
    height = args.board_height - 2 * args.margin
    area = width * height
    total = sum(s['area'] * quantities[s['i']] for s in active)
    if (not 2 <= total / area <= 12 or len(active) > 16
            or not any(s['poly'].convex_hull.area > 1.001 * s['area'] for s in active)
            or sum(m['mask'].nbytes for s in active for m in bank[s['i']]) > MAX_MIXED_MASK_BYTES):
        return None

    # Half-gap offsets cannot overlap. Only the sheet perimeter can extend
    # beyond the board, so start at the inflated-area lower bound.
    inflated = sum(s['poly'].buffer(args.gap / 2).area * quantities[s['i']] for s in active)
    minimum = math.ceil(inflated / ((width + args.gap) * (height + args.gap)) - 1e-9)
    maximum = min(minimum + 1, math.floor(total / (.64 * area)))
    if minimum > maximum or sum(quantities) > 48 * maximum:
        return None

    order = sorted(active, key=lambda s: (-quantities[s['i']], s['width'], s['digest']))
    pack_one(order, bank, quantities.copy(), args.board_width, args.board_height,
             args.gap, args.margin, args.resolution, args.seed)
    if core_status(bank).get('current_backend') != 'rust':
        return None
    with MaskBank() as trial:
        for source in order:
            i = source['i']
            angles = [mask['angle'] for mask in bank[i]]
            # Only search seeds use a reduced raster guard. Each resulting
            # pose is checked against the full cutline at the requested gap.
            guard = max(0., args.gap / 2 - .9 * args.resolution)
            trial[i] = build_masks([source], args.resolution, angles, args.gap, guard)[i]
        for sheets in range(minimum, maximum + 1):
            # Try to keep just one incomplete sheet. If all pieces divide
            # evenly, the first board alone may cover the whole order.
            schedules = [(sheets - 1, 1)]
            if all(n % sheets == 0 for n in quantities):
                schedules.insert(0, (sheets,))
            if sheets >= 5:
                schedules.append((sheets - 2, 2))
            for batches in schedules:
                if any(n % math.gcd(*batches) for n in quantities):
                    continue
                run = _search_run_tail(job, args, trial, quantities, batches, order, validate)
                if not run:
                    continue
                _validate_complete(job['srcs'], quantities, run, validate)
                bank._child_core_status = [*getattr(bank, '_child_core_status', []), core_status(trial)]
                return sorted(run, key=lambda b: -_area(b, job['srcs']))
    return None


def dense_run_baseline(job, args, validate):
    """Try a complete high-volume run before recursively splitting mixed lots.

    For similarly sized large cutouts, the density of the repeating head
    gives a sheet budget for the remaining designs. Fall back to the full
    search unless a complete, dense, low-template solution fits that budget.
    """
    srcs, bank, quantities = job['srcs'], job['bank'], job['quantities']
    active = [s for s in srcs if quantities[s['i']]]
    if (not 2 <= len(active) <= 32 or args.resolution > .5 or args.gap <= 0
            or not isinstance(bank, MaskBank) or any(s.get('line_only') for s in active)):
        return None
    try:
        run = _front_loaded_run(job, args, active, validate)
        if run:
            return run
    except GEOMETRY_ERRORS:
        pass
    if len(active) < 6 or any(s.get('excluded_black_ref') for s in active):
        return None
    peak = max(quantities)
    head = sorted((s for s in active if quantities[s['i']] == peak),
                  key=lambda s: (s['width'], s['height'], s['digest']))
    if (not 2 <= len(head) <= 4 or peak * len(head) < sum(quantities) / 3
            or len({n for n in quantities if n}) < 3):
        return None
    area = (args.board_width - 2 * args.margin) * (args.board_height - 2 * args.margin)
    if (min(s['area'] for s in active) < area / 50
            or max(s['area'] for s in active) > area / 8
            or not any(s['poly'].convex_hull.area > 1.001 * s['area'] for s in active)):
        return None
    head_area = sum(s['area'] for s in head)
    count = min(32 // len(head), int(area / head_area))
    # A common divisor lets the entire high-volume group finish on one layout.
    count = next((n for n in range(count, 0, -1) if peak % n == 0 and n * head_area <= .85 * area), 0)
    if count * head_area < .64 * area:
        return None
    repeat = peak // count
    demand = [0 if n == peak else n for n in quantities]
    slots = math.ceil(sum(demand) / (len(head) * count))
    total_area = sum(s['area'] * n for s, n in zip(srcs, quantities))
    if (not 9 <= slots <= 32 or total_area < .64 * area * (repeat + slots)
            or math.gcd(*quantities) >= repeat + slots
            or sum(m['mask'].nbytes for s in active for m in bank[s['i']]) > MAX_MIXED_MASK_BYTES):
        return None
    quota = [count if n == peak else 0 for n in quantities]
    try:
        # Probe one normal search first so a Python fallback never inherits
        # the native batch workload.
        first = pack_one(head, bank, quota.copy(), args.board_width, args.board_height,
                         args.gap, args.margin, args.resolution, args.seed)
        if core_status(bank).get('current_backend') != 'rust':
            return None
        if len(first) != sum(quota) or non_orthogonal_count(first):
            specs = _mixed_trials(head, quota, args, random.Random(args.seed))[:16]
            choices = [b for b, left in pack_batch(bank, specs) if not any(left)]
            if len(first) == sum(quota):
                choices.append(first)
            if not choices:
                return None
            first = min(choices, key=non_orthogonal_count)
        validate([first])
        bulk = slots - 1
        half = bulk // 2
        quarter = (bulk - half) // 2
        batches = (half, bulk - half - quarter, quarter, 1)
        tail = [s for s in active if demand[s['i']]]
        best = None
        with MaskBank() as trial:
            for source in tail:
                i = source['i']
                angles = [mask['angle'] for mask in bank[i]]
                trial[i] = build_masks([source], args.resolution, angles, args.gap,
                                       max(0., args.gap / 2 - 1.3 * args.resolution))[i]
            # Stable geometric order makes the trial sequence independent of
            # task IDs, filenames and the order in which images were selected.
            for key in (lambda s: (-s['width'] * s['height'], s['digest']),
                        lambda s: (s['width'], s['height'], s['digest'])):
                candidate = _search_run_tail(job, args, trial, demand, batches, sorted(tail, key=key), validate)
                if candidate and (best is None or (len(candidate), len(candidate[-1])) < (len(best), len(best[-1]))):
                    best = candidate
                if best and len(best[-1]) <= len(first) / 3:
                    break
            bank._child_core_status = [*getattr(bank, '_child_core_status', []), core_status(trial)]
        if best:
            pages = [first] * repeat + best
            _validate_complete(srcs, quantities, pages, validate)
            return pages
    except GEOMETRY_ERRORS:
        pass
    return None


def _mixed_repeat_plan(job, args, limit, trial_bank, validate, *, taper=False, batches=(), seed_offset=0):
    """Repartition the whole demand, including copies locked in earlier templates."""
    srcs = job['srcs']
    remaining = list(job['quantities'])
    # Split average demand between copies per template and copies per design.
    # Leave the last partial lot free to mix all outstanding quantities.
    types = sum(q > 0 for q in remaining)
    repeat = max(2, math.isqrt(sum(remaining) // types))
    if taper:
        repeat = math.ceil(math.sqrt(sum(remaining) / types))
    rng = random.Random(args.seed + seed_offset)
    # Reserve room for spacing and some of each concavity: selecting by area
    # alone leaves all the awkward, hard-to-interlock shapes for the tail.
    weight = [s['area'] + args.gap / 2 * s['poly'].length
              + .6 * (s['poly'].convex_hull.area - s['area']) for s in srcs]
    boards = []
    for step in range(MAX_MIXED_TEMPLATES):
        slots = limit - len(boards)
        if slots <= 0:
            return None
        # For a partially rebuilt run, decrease the batch size on each pass.
        # Reserve the last few sheets for the exact per-design remainders.
        if step < len(batches):
            repeat = batches[step]
        elif taper and slots <= repeat:
            repeat = 1
        quota = [q // repeat for q in remaining] if slots >= repeat else remaining
        if not any(quota):
            quota = remaining
            if taper:
                repeat = 1
        active = [s for s in srcs if quota[s['i']]]
        specs = _mixed_trials(active, quota, args, rng)
        trials = pack_batch(trial_bank, specs[:MAX_TAPER_TRIALS] if taper else specs)
        trials.sort(key=lambda pair: sum(weight[p['i']] for p in pair[0]), reverse=True)
        for board, _unused in trials:
            if not board:
                continue
            try:
                validate([board])
            except ValueError:
                continue
            counts = Counter(p['i'] for p in board)
            available = min(remaining[i] // n for i, n in counts.items())
            copies = repeat if taper else available
            if not 1 <= copies <= min(slots, available):
                continue
            boards.extend([board] * copies)
            for i, count in counts.items():
                remaining[i] -= copies * count
            if taper:
                repeat = max(1, repeat - 1)
            break
        else:
            return None
        if not any(remaining):
            return boards
    return None


def _repack_after_dense_run(job, args, baseline, trial_bank, validate):
    """Keep the densest repeat intact, pooling all other templates into one demand."""
    srcs = job['srcs']
    groups = _template_groups(baseline)
    if len(groups) < 4:
        return None
    runs = [g for g in groups if len(g) > 1]
    if not runs:
        return None
    run = max(runs, key=lambda g: (_area(baseline[g[0]], srcs), len(g)))
    prefix = [baseline[i] for i in run]
    remaining = list(job['quantities'])
    for board in prefix:
        for p in board:
            remaining[p['i']] -= 1
    if sum(q > 0 for q in remaining) < 2:
        return None
    tail_job = dict(srcs=srcs, quantities=remaining)
    limit = len(baseline) - len(prefix) - 1
    best = _mixed_repeat_plan(tail_job, args, limit, trial_bank, validate, taper=True)
    # Reserve one sheet for odd quantities. Splitting the rest into a half
    # and two quarters lets the larger runs share multiples of the same lot.
    # Vary the source order before discarding a feasible repetition schedule.
    target = len(best) if best else limit
    if 9 <= target <= 32 and core_status(trial_bank).get('current_backend') == 'rust':
        bulk = target - 1
        half = bulk // 2
        quarter = (bulk - half) // 2
        batches = (half, bulk - half - quarter, quarter, 1)
        for seed_offset in range(3):
            alternative = _mixed_repeat_plan(tail_job, args, target, trial_bank, validate,
                                             taper=True, batches=batches, seed_offset=seed_offset)
            if alternative and (not best or (len(alternative), len(_template_groups(alternative)))
                                < (len(best), len(_template_groups(best)))):
                best = alternative
    return prefix + best if best else None


def improve_mixed_repeats(job, args, baseline, validate, rank):
    srcs, bank, quantities = job['srcs'], job['bank'], job['quantities']
    active = [s for s in srcs if quantities[s['i']]]
    if (len(baseline) < 4 or not 2 <= len(active) <= 48 or sum(quantities) < 2 * len(active)
            or sum(quantities) > 64 * len(baseline) or args.resolution > .5
            or core_status(bank).get('current_backend') != 'rust'):
        return baseline
    # Bound the extra memory and work. These masks use only a small raster
    # allowance beyond half the requested gap. Exact contour checks are mandatory.
    if sum(mask['mask'].nbytes for s in active for mask in bank[s['i']]) > MAX_MIXED_MASK_BYTES:
        return baseline
    try:
        with MaskBank() as trial_bank:
            for source in active:
                i = source['i']
                angles = [mask['angle'] for mask in bank[i]]
                trial_bank[i] = build_masks([source], args.resolution, angles, args.gap,
                                            args.gap / 2 + args.resolution / 10)[i]
            # Keep a validated improvement even if the other search runs out of memory.
            original = baseline
            for rebuild in (False, True):
                if rebuild:
                    plan = _repack_after_dense_run(job, args, original, trial_bank, validate)
                else:
                    plan = _mixed_repeat_plan(job, args, len(baseline) - 1, trial_bank, validate)
                if plan and rank(plan) < rank(baseline):
                    _validate_complete(srcs, quantities, plan, validate)
                    baseline = plan
            bank._child_core_status = [*getattr(bank, '_child_core_status', []), core_status(trial_bank)]
    except (ValueError, RuntimeError, MemoryError, SystemExit):
        pass
    return baseline


def tighten_strategy_baseline(job, args, boards, strategy, validate, origin):
    if len(boards) < 2:
        return boards
    scorer = CuttingScore(job['srcs'], origin)

    def rank(candidate):
        _, sheets, layouts, _ = scorer.score(candidate)
        return sheets, layouts

    best = tighten_repeated_from_later_boards(job, args, boards, validate, rank=rank)
    best = consolidate_sparse_boards(job, args, best, validate, rank)
    best = improve_mixed_repeats(job, args, best, validate, rank)
    return rebuild_repeat_tail(job, args, best, validate, rank)


def rebuild_repeat_tail(job, args, boards, validate, rank):
    """Rebuild the last repeated layout together with its single-copy remainder.

    One extra piece in every copy can empty an entire later sheet, even when
    none of those pieces fit into the fixed positions of the original layout.
    """
    groups = _template_groups(boards)
    last = next((j for j in reversed(range(len(groups))) if len(groups[j]) > 1), None)
    if last is None or not 1 <= len(groups) - last - 1 <= MAX_DONORS:
        return boards
    srcs, bank = job['srcs'], job['bank']
    receivers = groups[last]
    repeat = len(receivers)
    tail = [g[0] for g in groups[last + 1:]]
    current = boards[receivers[0]]
    demand = Counter(p['i'] for idx in receivers + tail for p in boards[idx])
    quota = [demand[i] // repeat for i in range(len(srcs))]
    if sum(quota) <= len(current):
        return boards
    active = [s for s in srcs if quota[s['i']]]
    if len(active) > 48 or len(current) > 64:
        return boards
    try:
        specs = _mixed_trials(active, quota, args, random.Random(args.seed))
        if core_status(bank).get('current_backend') != 'rust':
            specs = specs[:3]
        trials = pack_batch(bank, specs)
        trials.sort(key=lambda pair: (_area(pair[0], srcs), len(pair[0])), reverse=True)
        tried = set()
        for layout, _ in trials:
            if len(layout) <= len(current) or _area(layout, srcs) <= _area(current, srcs):
                continue
            counts = Counter(p['i'] for p in layout)
            remaining = tuple(demand[i] - repeat * counts[i] for i in range(len(srcs)))
            if min(remaining) < 0 or remaining in tried:
                continue
            if len(tried) >= 3:
                break
            tried.add(remaining)
            remainder = pack_material_boards(srcs, bank, remaining, args, max_sheets=len(tail) - 1)
            if remainder is None:
                continue
            candidate = list(boards)
            for idx in receivers:
                candidate[idx] = layout
            for offset, idx in enumerate(tail):
                candidate[idx] = remainder[offset] if offset < len(remainder) else []
            candidate = [board for board in candidate if board]
            _validate_complete(srcs, job['quantities'], candidate, validate)
            if rank(candidate) < rank(boards):
                return candidate
    except (ValueError, RuntimeError, MemoryError, SystemExit):
        pass
    return boards


def consolidate_sparse_boards(job, args, boards, validate, rank):
    """Repack several sparse physical boards under a one-sheet-lower cap."""
    srcs, bank = job['srcs'], job['bank']
    board_area = (args.board_width - 2 * args.margin) * (args.board_height - 2 * args.margin)
    if board_area <= 0:
        return boards
    best = boards
    for _ in range(2):
        singles = [indices[0] for indices in _template_groups(best) if len(indices) == 1]
        if len(singles) < 2:
            break
        areas = {index: _area(best[index], srcs) for index in singles}
        sparse = sorted(singles, key=lambda index: (areas[index], index))[:6]
        best_candidate = best
        best_rank = rank(best)
        neighborhoods = [sparse[:count] for count in range(len(sparse), 1, -1)]
        primary_searches = len(neighborhoods)
        # The emptiest pair can have incompatible contours even when another
        # sparse board has enough room after the artwork is reoriented.
        neighborhoods.extend([sparse[0], partner] for partner in sparse[2:])
        for attempt, neighborhood in enumerate(neighborhoods):
            if attempt >= primary_searches and best_candidate is not best:
                break
            indices = sorted(neighborhood)
            count = len(indices)
            if sum(areas[index] for index in indices) > (count - 1) * board_area + 1e-6:
                continue
            demand = Counter(p['i'] for index in indices for p in best[index])
            quantities = [demand[i] for i in range(len(srcs))]
            try:
                replacement = pack_material_boards(srcs, bank, quantities, args, max_sheets=count - 1)
                if not replacement or len(replacement) >= count:
                    continue
                _validate_complete(srcs, quantities, replacement, validate)
                candidate = list(best)
                for offset, index in enumerate(indices):
                    candidate[index] = replacement[offset] if offset < len(replacement) else []
                candidate = [board for board in candidate if board]
                candidate_rank = rank(candidate)
                if candidate_rank < best_rank:
                    best_candidate, best_rank = candidate, candidate_rank
            except (ValueError, RuntimeError, MemoryError, SystemExit):
                continue
        if best_candidate is best:
            break
        best = best_candidate
    return best


def fill_in_order(job, args, boards, validate, origin):
    """Close raster gaps and move later pieces forward, even for a partial transfer."""
    srcs, bank = job['srcs'], job['bank']
    scorer = CuttingScore(srcs, origin)
    result = list(boards)
    groups = _template_groups(boards)
    # Never punch holes in a repeated program. A receiver repeated N times
    # may take a slot only if there are N copies available on later singles.
    singles = [g[0] for g in groups if len(g) == 1]
    for group in groups[:MAX_REPAIR_SEARCHES]:
        board = result[group[0]]
        if not board:
            continue
        donors = [idx for idx in reversed(singles) if idx > group[-1] and result[idx]]
        counts = Counter(p['i'] for idx in donors for p in result[idx])
        quota = [counts[i] // len(group) for i in range(len(srcs))]
        try:
            packed, moved = compact_board(srcs, board, args.board_width, args.board_height,
                                          args.gap, args.margin, passes=4)
            if moved < .1:
                packed = board
            additions = []
            if any(quota):
                additions = pack_one(srcs, bank, quota, args.board_width, args.board_height,
                                     args.gap, args.margin, args.resolution, args.seed,
                                     'top', 'large', args.lookahead,
                                     initial_occupancy=occupied_grid(srcs, packed, args, bank))
            if not additions and packed is board:
                continue
            candidate = list(result)
            updated = packed + additions
            for idx in group:
                candidate[idx] = updated
            if additions:
                added = Counter(p['i'] for p in additions)
                needed = Counter({i: count * len(group) for i, count in added.items()})
                _take_from_donors(candidate, donors, needed)
            pages = [b for b in candidate if b]
            if scorer.score(pages)[2] > scorer.score([b for b in result if b])[2]:
                continue
            _validate_complete(srcs, job['quantities'], pages, validate)
            result = candidate
        except (ValueError, RuntimeError, MemoryError, SystemExit):
            continue
    return [b for b in result if b]


def _slot_donors(boards, later, repeat):
    """Take matching positions from all copies or none. Always reduce a single."""
    singles = [g[0] for g in reversed(later) if len(g) == 1][:MAX_DONORS]
    available = dict.fromkeys(p['i'] for idx in singles for p in boards[idx])
    for i in available:
        remaining = repeat
        donors = {}
        for idx in singles:
            count = min(remaining, sum(p['i'] == i for p in boards[idx]))
            if count:
                donors[idx] = count
                remaining -= count
        for group in reversed(later):
            if not remaining:
                break
            if len(group) == 1 or len(group) > remaining:
                continue
            count = min(remaining // len(group), sum(p['i'] == i for p in boards[group[0]]))
            if count:
                donors.update(dict.fromkeys(group, count))
                remaining -= count * len(group)
        if not remaining:
            yield i, donors


def _open_slot(job, args, boards, group, later, budget, validate, scorer):
    srcs = job['srcs']
    receiver = boards[group[0]]
    candidates = sorted(_slot_donors(boards, later, len(group)), key=lambda pair: -srcs[pair[0]]['area'])
    for i, donors in candidates[:3]:
        if srcs[i].get('line_only') or srcs[i].get('excluded_black_ref'):
            continue
        for seed in insertion_seeds(srcs, receiver, srcs[i], args):
            if not budget:
                return boards
            budget.pop()
            packed = relax(srcs, receiver + [seed], args, args.board_height - 2 * args.margin, spread=False)
            if packed is None:
                continue
            candidate = list(boards)
            for index in group:
                candidate[index] = packed
            for index, count in donors.items():
                _take_from_donors(candidate, [index], Counter({i: count}))
            pages = [b for b in candidate if b]
            if scorer.score(pages)[2] > scorer.score([b for b in boards if b])[2]:
                continue
            _validate_complete(srcs, job['quantities'], pages, validate)
            return candidate
    return boards


def tighten_contours(job, args, boards, validate, origin):
    """Fit extra copies by shifting neighbours, then gather the tail at the top."""
    srcs = job['srcs']
    groups = _template_groups(boards)
    scorer = CuttingScore(srcs, origin)
    result = boards
    budget = list(range(24))
    for offset, group in enumerate(groups[:MAX_RECEIVERS]):
        index = group[0]
        if not eligible(srcs, result[index], args):
            continue
        try:
            for _ in range(2):
                if not budget or len(result[index]) >= 32:
                    break
                updated = _open_slot(job, args, result, group, groups[offset + 1:], budget, validate, scorer)
                if updated is result:
                    break
                result = updated
        except GEOMETRY_ERRORS:
            continue

    targets = groups[:MAX_RECEIVERS]
    exchanges_left = 2
    if len(groups) > MAX_RECEIVERS:
        targets.append(groups[-1])
    for group in targets:
        index = group[0]
        board = result[index]
        if not board:
            continue
        try:
            packed = board
            last_single = (job.get('denseRun') and len(group) == 1 and index == len(result) - 1
                           and _area(board, srcs) < .50 * args.board_width * args.board_height)
            if ((len(board) < len(boards[index]) or last_single) and len(board) <= 32
                    and not any(srcs[p['i']].get('line_only') or srcs[p['i']].get('excluded_black_ref')
                                for p in board)):
                counts = Counter(p['i'] for p in board)
                remaining = [counts[i] for i in range(len(srcs))]
                active = [s for s in srcs if counts[s['i']]]
                if job.get('denseRun'):
                    active.sort(key=lambda s: (s['width'], s['height'], s['digest']))
                specs = _mixed_trials(active, remaining, args, random.Random(args.seed))
                limit = 16 if core_status(job['bank']).get('current_backend') == 'rust' else 2
                packed = gather_tail(srcs, job['bank'], board, args, specs[:limit], validate)
            elif eligible(srcs, packed, args) and non_orthogonal_count(packed) > len(packed) / 10:
                packed = squeeze(srcs, packed, args, validate)
                if exchanges_left and len(board) > len(boards[index]):
                    exchanges_left -= 1
                    packed = exchange_neighbours(srcs, packed, args, validate)
            if packed is board:
                continue
            candidate = list(result)
            for idx in group:
                candidate[idx] = packed
            pages = [b for b in candidate if b]
            if scorer.score(pages)[2] <= scorer.score([b for b in result if b])[2]:
                _validate_complete(srcs, job['quantities'], pages, validate)
                result = candidate
        except GEOMETRY_ERRORS:
            continue
    return [b for b in result if b]


def backtrack_initial_tail(job, args, boards, validate, threshold):
    if len(boards) < 2:
        return boards
    srcs, bank = job['srcs'], job['bank']
    area = (args.board_width - 2 * args.margin) * (args.board_height - 2 * args.margin)
    if area <= 0:
        return boards
    utilization = [_area(board, srcs) / area for board in boards]
    tail_index = len(boards) - 1
    tail = boards[tail_index]
    if (utilization[-1] >= threshold and len(tail) > 2) or any(not bank[p['i']] for p in tail):
        return boards

    preceding = [i for i in range(tail_index - 1, -1, -1)
                 if utilization[i] < threshold and all(bank[p['i']] for p in boards[i])][:2]
    if not preceding:
        return boards
    # Compare in production order. Maximizing minimum utilization used to
    # take pieces off a nearly full sheet just to even out two partial sheets.
    scorer = CuttingScore(srcs)

    def score(pages):
        return (len(pages), scorer.score(pages)[2],
                tuple(-round(_area(board, srcs), 5) for board in pages))

    best, best_score = boards, score(boards)
    trials = [[i] for i in preceding]
    if len(preceding) == 2:
        trials.append(preceding)
    for receivers in trials:
        indices = sorted([*receivers, tail_index])
        demand = Counter(p['i'] for index in indices for p in boards[index])
        quantities = [demand[i] for i in range(len(srcs))]
        try:
            replacement = pack_material_boards(srcs, bank, quantities, args, seed_offset=1013,
                                               max_sheets=len(indices))
            if not replacement:
                continue
            _validate_complete(srcs, quantities, replacement, validate)
            pages = dict(zip(indices, replacement))
            candidate = [pages.get(i, board) for i, board in enumerate(boards)
                         if i not in indices or i in pages]
            candidate_score = score(candidate)
            if candidate_score < best_score:
                best, best_score = candidate, candidate_score
        except (ValueError, RuntimeError, MemoryError, SystemExit):
            continue
    return best


def pack_combined_boards(job, args, progress=None, *, validate, origin=(0., 0.), precomputed=None):
    """Compare validated baselines by sheet count, then improve the chosen plan."""
    srcs, bank, quantities = job['srcs'], job['bank'], job['quantities']
    if not any(quantities):
        return []
    headroom_fn = _make_headroom_probe(job, args)
    scorer = CuttingScore(srcs, origin, headroom_fn=headroom_fn)
    diagnostics = job.setdefault('combinedDiagnostics', {})
    diagnostics['weights'] = dict(sheets=SHEET_WEIGHT, cuttingLayouts=CUTTING_LAYOUT_WEIGHT)
    diagnostics['baselines'] = {}
    failures = []
    memory_pressure = False
    best, best_rank, best_score = None, None, None
    total = sum(quantities)
    progress_done = 0

    def emit(detail, done):
        nonlocal progress_done
        # Trial quotas and alternative orders can revisit larger remaining
        # counts. Report the high-water mark within fixed search phases, not
        # an ETA or a count of final accepted production pieces.
        progress_done = max(progress_done, min(1000, int(done)))
        if progress:
            progress('搜索进度 · ' + detail, progress_done, 1000)

    reused_baselines = []
    for phase, strategy in enumerate(('uniform', 'material')):
        phase_start, phase_end = phase * 400, (phase + 1) * 400
        name = '切割方案优先基线' if strategy == 'uniform' else '节省板材基线'
        cached_candidate = precomputed.get(strategy) if isinstance(precomputed, dict) else None
        if cached_candidate is not None:
            try:
                _validate_complete(srcs, quantities, cached_candidate, validate)
                candidate_rank = scorer.rank(cached_candidate)
                candidate_score = scorer.score(cached_candidate)
                diagnostics['baselines'][strategy] = scorer.metrics(cached_candidate)
                if best_rank is None or candidate_rank < best_rank:
                    best, best_rank, best_score = cached_candidate, candidate_rank, candidate_score
                reused_baselines.append(strategy)
                emit(f'{name}已直接复用并校验：{candidate_score[1]} 块板材，{candidate_score[2]} 套切割布局', phase_end)
                continue
            except (Exception, SystemExit):
                pass
        emit(f'{name}：{total} QT 待排，复用同一份轮廓缓存', phase_start)

        def report(board_or_template, repeat_or_attempt, count, remaining):
            if progress:
                if strategy == 'uniform':
                    detail = (f'{name}：第 {board_or_template + 1} 套方案，尝试复用 {repeat_or_attempt} 块；'
                              f'单板放入 {count} 张，尚余 {remaining} QT')
                else:
                    detail = (f'{name}：第 {board_or_template + 1} 块板材，第 {repeat_or_attempt} 次试排；'
                              f'本板放入 {count} 张，本轮尚余 {remaining} QT')
                examined = total - remaining
                if strategy == 'uniform':
                    # Uniform's in-search callback reports committed remaining
                    # demand, not the trial's decreasing quota. Give a trial
                    # partial credit so a large repeated first template moves
                    # the search indicator before that template is committed.
                    examined += .5 * min(remaining, count * repeat_or_attempt)
                fraction = max(0., min(1., examined / total))
                # Leave the last tick for validation of this complete baseline.
                emit(detail, phase_start + 399 * fraction)
        try:
            with profile_stage(f"combined.baseline_{strategy}"):
                if strategy == 'uniform':
                    candidate, _, _ = pack_uniform_boards(job, args, report)
                else:
                    candidate = pack_material_boards(srcs, bank, quantities, args, progress=report)
                candidate = tighten_strategy_baseline(job, args, candidate, strategy, validate, origin)
            _validate_complete(srcs, quantities, candidate, validate)
            candidate_rank = scorer.rank(candidate)
            candidate_score = scorer.score(candidate)
            diagnostics['baselines'][strategy] = scorer.metrics(candidate)
            if best_rank is None or candidate_rank < best_rank:
                best, best_rank, best_score = candidate, candidate_rank, candidate_score
            emit(f'{name}已完成并校验：{candidate_score[1]} 块板材，{candidate_score[2]} 套切割布局，尚余 0 QT', phase_end)
        except (Exception, SystemExit) as exc:
            failures.append(strategy + ': ' + str(exc))
            # Remember only the error kind. Retaining an exception/traceback
            # here would also retain its large mask and search-buffer frames.
            memory_pressure = memory_pressure or isinstance(exc, MemoryError)
            next_step = '继续计算节省板材基线' if phase == 0 else ('继续使用已验证的可行基线' if best is not None else '未找到可用基线')
            emit(f'{name}未形成合法结果；{next_step}', phase_end)
    if best is None:
        if memory_pressure:
            # The adapter retries the entire demand with a 1 mm shared bank.
            # Do not turn recoverable memory pressure into a permanent error.
            raise MemoryError('综合最少基线搜索内存不足：' + '; '.join(failures))
        raise ValueError('综合最少未得到完整合法基线：' + '; '.join(failures))
    if failures:
        diagnostics['baselineFailures'] = failures
    emit(f'尾板补排：从 {best_score[1]} 块板材、{best_score[2]} 套切割布局开始，所有 {total} QT 已有合法位置', 800)

    def repair_report(detail, done, count):
        emit(detail, 800 + 79 * done / max(1, count))

    with profile_stage("combined.improve_occupied"):
        best = improve_occupied_boards(job, args, best, validate=validate, origin=origin,
                                       progress=repair_report if progress else None, diagnostics=diagnostics,
                                       headroom_fn=headroom_fn)
    emit('模板重组：释放少量尾板与重复模板的位置，再比较完整方案', 880)
    with profile_stage("combined.improve_template"):
        best = improve_template_boards(job, args, best, validate=validate, origin=origin,
                                      progress=(lambda detail, done, count: emit(detail, 880 + 119 * done / max(1, count))) if progress else None,
                                      diagnostics=diagnostics, headroom_fn=headroom_fn)
    best = tighten_repeated_from_later_boards(job, args, best, validate, rank=lambda boards: scorer.rank(boards)[:4])
    best = consolidate_sparse_boards(job, args, best, validate, scorer.rank)
    best = orthogonalize_boards(
        srcs, bank, best, args.board_width, args.board_height, args.gap, args.margin,
        args.resolution, args.seed + 900, validate=validate)
    compacted_cache = {}
    compacted_best = []
    for board in best:
        key = _art_key(board)
        if key not in compacted_cache:
            c_board, c_moved = compact_board(
                srcs, board, args.board_width, args.board_height, args.gap, args.margin, passes=4)
            compacted_cache[key] = c_board if c_moved >= 0.4 else board
        compacted_best.append(compacted_cache[key])
    try:
        _validate_complete(srcs, quantities, compacted_best, validate)
        best = compacted_best
    except (ValueError, RuntimeError, SystemExit):
        _validate_complete(srcs, quantities, best, validate)
    final_score = scorer.score(best)
    emit(f'综合搜索完成：{final_score[1]} 块板材，{final_score[2]} 套切割布局，尚余 0 QT，已通过间距与数量校验', 1000)
    return best
