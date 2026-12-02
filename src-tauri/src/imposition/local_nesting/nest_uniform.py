#!/usr/bin/env python
"""Dense repeated cutting templates with exact quantities and shared geometry.

The same single-board true-shape search underlies both strategies. This strategy
tries per-board quantity quotas, repeats dense templates, then nests remainders.
It never creates one-copy-per-product quantity layers.
"""
from collections import Counter
import math

from nesting_common import (
    ORTHO_PAIRS,
    board_quality_key,
    fill_ortho_pockets,
    non_orthogonal_count,
    pack_one,
    pack_one_columns,
)
from nest_order_search import valid_single_board
from nest_repeat_lots import improve_repeated_lots, template_key
from nest_repeat_portfolio import improve_repeat_portfolio
from nest_shape_groups import improve_shape_groups


def _counts(placement):
    return Counter(p['i'] for p in placement)


def _repeat_count(placement, remaining):
    counts = _counts(placement)
    return min((remaining[i] // count for i, count in counts.items()), default=0)


def _area(placement, srcs):
    return sum(srcs[p['i']]['area'] for p in placement)


def _repeat_candidates(remaining, srcs, baseline):
    """Bound search variants, not QT: use quantity quotient breakpoints.

    A candidate needs enough available contour area or pieces to compete with
    the unrestricted dense board. Large QT increases repetitions rather than
    the number of masks or searches.
    """
    base_count, base_area = len(baseline), _area(baseline, srcs)
    choices = {2}
    for quantity in remaining:
        for per_board in range(1, min(quantity, base_count) + 1):
            choices.add(quantity // per_board)
    eligible = []
    for repeat in sorted(choices):
        if repeat < 2:
            continue
        quota = [quantity // repeat for quantity in remaining]
        count = sum(quota)
        area = sum(srcs[i]['area'] * quantity for i, quantity in enumerate(quota))
        if count >= base_count or area >= base_area - 1e-7:
            eligible.append(repeat)
    if len(eligible) <= 3:
        return eligible
    return sorted({eligible[0], eligible[len(eligible) // 2], eligible[-1]})


def _dense_frontier(candidates, srcs):
    """Discard sparse layouts even when they could be repeated many times."""
    measured = [(placed, len(placed), _area(placed, srcs)) for placed in candidates if placed]
    return [placed for placed, count, area in measured if not any(
        other_count >= count and other_area >= area - 1e-7
        and (other_count > count or other_area > area + 1e-7)
        for _, other_count, other_area in measured)]


def _complete_repeat_template(job, args, sheet_limit, progress):
    """Try exact whole-job quotas without increasing the validated sheet count.

    Single-board density cannot score this tradeoff: 48 pieces repeated five
    times can beat greedy 58-piece boards followed by three different tails.
    Only common divisors of the demand can complete a job with one template.
    Bound extra trials, share the mask bank, and keep the dense plan on failure.
    """
    quantities, srcs = job['quantities'], job['srcs']
    divisor = math.gcd(*quantities)
    area = sum(source['area'] * quantities[source['i']] for source in srcs)
    board_area = (args.board_width - 2 * args.margin) * (args.board_height - 2 * args.margin)
    lower = max(1, math.ceil(area / board_area - 1e-9))
    choices = set()
    for factor in range(1, min(sheet_limit, math.isqrt(divisor)) + 1):
        if divisor % factor == 0:
            choices.update(r for r in (factor, divisor // factor) if lower <= r <= sheet_limit)
    choices = sorted(choices)
    # Include both dense and high-reuse ends when there are many divisors.
    if len(choices) > 8:
        choices = [choices[j * (len(choices) - 1) // 7] for j in range(8)]
    for repeat in choices:
        quota = [quantity // repeat for quantity in quantities]
        for mode, order in [('top', 'large'), ('top', 'small'), ('low', 'mixed'), ('bl', 'balanced')]:
            remaining = quota.copy()
            lookahead = max(2, args.lookahead) if sum(q > 0 for q in quota) > 1 and order in ('large', 'balanced') else max(1, args.lookahead)
            placed = pack_one(
                srcs, job['bank'], remaining, args.board_width, args.board_height,
                args.gap, args.margin, args.resolution, args.seed, mode, order,
                lookahead,
                (lambda count, unused: progress(0, repeat, count, (sum(quota) - count) * repeat))
                if progress else None)
            if not any(remaining) and _counts(placed) == Counter({i: q for i, q in enumerate(quota) if q}):
                return placed, repeat
        # Try fast same-axis orthogonal pairs before/alongside full-angle column
        # search so clean 90/270 or 0/180 interlocking is never missed.
        if any(quota[s['i']] > 0 and len(job['bank'][s['i']]) > 2 for s in srcs):
            for pair in ORTHO_PAIRS:
                for use_columns in (False, True):
                    try:
                        remaining = quota.copy()
                        if use_columns:
                            placed = pack_one_columns(
                                srcs, job['bank'], remaining, args.board_width, args.board_height,
                                args.gap, args.margin, args.resolution, args.seed, 'top', 'small',
                                max(1, args.lookahead),
                                (lambda count, unused: progress(0, repeat, count, (sum(quota) - count) * repeat))
                                if progress else None,
                                allowed_angles=pair)
                        else:
                            placed = pack_one(
                                srcs, job['bank'], remaining, args.board_width, args.board_height,
                                args.gap, args.margin, args.resolution, args.seed, 'top', 'small',
                                max(1, args.lookahead),
                                (lambda count, unused: progress(0, repeat, count, (sum(quota) - count) * repeat))
                                if progress else None,
                                allowed_angles=pair)
                            if placed and any(remaining):
                                placed = fill_ortho_pockets(
                                    srcs, job['bank'], placed, remaining, args.board_width, args.board_height,
                                    args.gap, args.margin, args.resolution, args.seed, 'small',
                                    max(1, args.lookahead))
                        if not any(remaining) and valid_single_board(srcs, quota, placed, args):
                            return placed, repeat
                    except MemoryError:
                        pass
        # Row-first greedy scores prefer shorter individual placements. A
        # whole-board column-first trial can fit another column at a larger
        # spacing even when none of the ordinary ordering variants can.
        # Reuse the same masks and native context, then validate in the
        # original sheet coordinates before repeating this complete quota.
        try:
            remaining = quota.copy()
            placed = pack_one_columns(
                srcs, job['bank'], remaining, args.board_width, args.board_height,
                args.gap, args.margin, args.resolution, args.seed, 'top', 'small',
                max(1, args.lookahead),
                (lambda count, unused: progress(0, repeat, count, (sum(quota) - count) * repeat))
                if progress else None)
            if not any(remaining) and valid_single_board(srcs, quota, placed, args):
                return placed, repeat
        except MemoryError:
            # This is an optional candidate; keep the complete row-first plan.
            pass
    return None


def pack_uniform_boards(job, args, progress=None):
    """Fill boards, reuse dense layouts, then continue with exact remainders.

    Every physical board remains in the result. Repetitions share the same
    lightweight placement list; only the UI folds them into templates.
    """
    srcs, bank = job['srcs'], job['bank']
    remaining = list(job['quantities'])
    if not any(remaining):
        raise SystemExit('Uniform mode has no positive quantities to place')
    boards, summaries = [], []
    templates_by_key = {}
    template_no = 0
    srcs_by_id = {source['i']: source for source in srcs}
    multi_source = sum(q > 0 for q in remaining) > 1
    while any(remaining):
        left = sum(remaining)
        cache = {}
        has_variants = any(remaining[s['i']] > 0 and len(bank[s['i']]) > 2 for s in srcs)

        def search(quota, repeat, mode='top', order='small', *, columns=False, allowed_angles=None, lookahead=None):
            effective_lookahead = max(1, args.lookahead) if lookahead is None else max(1, lookahead)
            key = (tuple(quota), mode, order, columns, allowed_angles, effective_lookahead)
            if key not in cache:
                rem = list(quota)
                cb = (lambda count, unused: progress(template_no, repeat, count, left)) if progress else None
                try:
                    if columns:
                        cache[key] = pack_one_columns(
                            srcs, bank, rem, args.board_width, args.board_height,
                            args.gap, args.margin, args.resolution, args.seed + template_no * 101,
                            mode, order, effective_lookahead, cb, allowed_angles=allowed_angles)
                    else:
                        placed = pack_one(
                            srcs, bank, rem, args.board_width, args.board_height,
                            args.gap, args.margin, args.resolution, args.seed + template_no * 101,
                            mode, order, effective_lookahead, cb, allowed_angles=allowed_angles)
                        if allowed_angles is not None and placed and any(rem):
                            placed = fill_ortho_pockets(
                                srcs, bank, placed, rem, args.board_width, args.board_height,
                                args.gap, args.margin, args.resolution, args.seed + template_no * 101,
                                order, effective_lookahead)
                        cache[key] = placed
                except MemoryError:
                    if columns or allowed_angles is not None or lookahead is not None:
                        cache[key] = []
                    else:
                        raise
            return cache[key]

        # Compare row, column, large-first + lookahead (for mixed shapes/sizes),
        # and fast same-axis orthogonal candidates so neither row bias, single-SKU
        # monopolization, nor angle mixing traps the main uniform loop.
        active_now = sum(q > 0 for q in remaining) > 1
        mix_lookahead = max(2, args.lookahead) if active_now else max(1, args.lookahead)
        base_trials = [search(remaining, 1)]
        if active_now:
            base_trials.append(search(remaining, 1, 'top', 'large', lookahead=mix_lookahead))
            base_trials.append(search(remaining, 1, 'top', 'balanced', lookahead=mix_lookahead))
        if len(base_trials[0]) != left:
            if has_variants:
                for pair in ORTHO_PAIRS:
                    base_trials.append(search(remaining, 1, 'top', 'large' if active_now else 'small', allowed_angles=pair))
            base_trials.append(search(remaining, 1, 'top', 'large' if active_now else 'small', columns=True))
        base_trials = [trial for trial in base_trials if trial]
        if not base_trials:
            raise SystemExit('No remaining item fits; check its contour, size and gap')
        baseline = max(base_trials, key=lambda p: board_quality_key(p, srcs_by_id))
        candidates = list(base_trials)
        if len(baseline) != left:
            for repeat in _repeat_candidates(remaining, srcs, baseline):
                quota = [quantity // repeat for quantity in remaining]
                quota_multi = sum(q > 0 for q in quota) > 1
                row_cand = search(quota, repeat, 'top', 'large' if quota_multi else 'small',
                                  lookahead=max(2, args.lookahead) if quota_multi else None)
                candidates.append(row_cand)
                best_for_quota = len(row_cand)
                if quota_multi and best_for_quota < sum(quota):
                    small_cand = search(quota, repeat, 'top', 'small', lookahead=max(2, args.lookahead))
                    candidates.append(small_cand)
                    best_for_quota = max(best_for_quota, len(small_cand))
                if best_for_quota < sum(quota):
                    if has_variants:
                        for pair in ORTHO_PAIRS:
                            ortho_cand = search(quota, repeat, 'top', 'large' if quota_multi else 'small', allowed_angles=pair)
                            candidates.append(ortho_cand)
                            best_for_quota = max(best_for_quota, len(ortho_cand))
                    if best_for_quota < sum(quota):
                        candidates.append(search(quota, repeat, 'top', 'large' if quota_multi else 'small', columns=True))
            # Try a second direction/order with the same cached geometry.
            promising = max(_dense_frontier(candidates, srcs),
                            key=lambda p: (_repeat_count(p, remaining), round(_area(p, srcs), 4), len(p), -non_orthogonal_count(p)))
            repeat = _repeat_count(promising, remaining)
            quota = [q // repeat for q in remaining]
            candidates.append(search(quota, repeat, 'low', 'mixed', lookahead=mix_lookahead if active_now else None))
            if active_now:
                candidates.append(search(quota, repeat, 'top', 'large', lookahead=mix_lookahead))
        frontier = _dense_frontier(candidates, srcs)
        chosen = max(frontier, key=lambda p: (_repeat_count(p, remaining), round(_area(p, srcs), 4), len(p), -non_orthogonal_count(p)))
        repeat = _repeat_count(chosen, remaining)
        if repeat < 1:
            raise RuntimeError('Template quantities exceed the remaining demand')
        for i, count in _counts(chosen).items():
            remaining[i] -= count * repeat
        boards.extend([chosen] * repeat)
        key = tuple(sorted((p['i'], p['angle'], round(p['tx'], 7), round(p['ty'], 7)) for p in chosen))
        if key in templates_by_key:
            templates_by_key[key][1] += repeat
        else:
            templates_by_key[key] = [chosen, repeat]
        summaries.append(dict(template=template_no + 1, repeat=repeat,
                              pieces_per_board=len(chosen), remaining=sum(remaining)))
        if progress:
            progress(template_no, repeat, len(chosen), sum(remaining))
        template_no += 1
    if len(templates_by_key) > 1:
        complete = _complete_repeat_template(job, args, len(boards), progress)
        if complete is not None:
            placement, repeat = complete
            return ([placement] * repeat, [(placement, repeat)],
                    [dict(template=1, repeat=repeat, pieces_per_board=len(placement), remaining=0)])
    # Different templates may have different production repeat counts. Search
    # those inventories before whole-order lots, so their complete sheet bound
    # can prune the later all-artwork mixed trials. Neither search receives task
    # groups; the original all-artwork mixed plan remains a candidate.
    improved = improve_shape_groups(job, args, boards, progress)
    improved = improve_repeat_portfolio(job, args, improved, progress)
    improved = improve_repeated_lots(job, args, improved, progress)
    if improved is not boards:
        grouped = {}
        for board in improved:
            key = template_key(board)
            if key not in grouped:
                grouped[key] = [board, 0]
            grouped[key][1] += 1
        templates = list(grouped.values())
        return improved, templates, [dict(template=i + 1, repeat=repeat,
                                         pieces_per_board=len(board), remaining=0)
                                     for i, (board, repeat) in enumerate(templates)]
    return boards, [(placement, repeat) for placement, repeat in templates_by_key.values()], summaries
