#!/usr/bin/env python
"""Dense repeated cutting templates with exact quantities and shared geometry.

The same single-board true-shape search underlies both strategies. This strategy
tries per-board quantity quotas, repeats dense templates, then nests remainders.
It never creates one-copy-per-product quantity layers.
"""
from collections import Counter
import math

from nesting_common import (
    MAX_LOOKAHEAD_TYPES,
    ORTHO_ALL,
    ORTHO_PAIRS,
    _board_geometry_valid,
    board_quality_key,
    compact_and_refill,
    compact_board,
    fill_ortho_pockets,
    non_orthogonal_count,
    orthogonalize_boards,
    pack_batch,
    pack_one,
    pack_one_columns,
    pack_single_source_lattice,
    rasterize_placements,
    select_best_board,
)
from nest_order_search import valid_single_board
from nest_repeat_lots import improve_repeated_lots, template_key
from nest_repeat_portfolio import improve_repeat_portfolio
from nest_shape_groups import improve_shape_groups
from nesting_profile import profile_stage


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
    picked = {eligible[0], eligible[len(eligible) // 2], eligible[-1]}
    total_area = sum(srcs[i]['area'] * q for i, q in enumerate(remaining) if q > 0)
    if base_area > 1e-7:
        target = int(total_area // base_area)
        for cand in (target, target - 1):
            if cand in eligible:
                picked.add(cand)
    return sorted(picked)


def _dense_frontier(candidates, srcs, total_left=None, remaining=None):
    """Discard sparse layouts even when they could be repeated many times."""
    measured = [
        (placed, len(placed), _area(placed, srcs),
         _repeat_count(placed, remaining) if remaining is not None else 1)
        for placed in candidates if placed
    ]
    if not measured:
        return []
    max_area = max(area for _, _, area, _ in measured)
    area_floor = max_area * 0.88 - 1e-7
    return [placed for placed, count, area, rep in measured
            if (area >= area_floor or (total_left is not None and count >= total_left))
            and not any(
                other_rep >= rep
                and other_count >= count and other_area >= area - 1e-7
                and (other_rep > rep or other_count > count or other_area > area + 1e-7)
                for _, other_count, other_area, other_rep in measured)]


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
        for mode, order in [('low', 'large'), ('top', 'large'), ('top', 'small'), ('low', 'mixed'), ('bl', 'balanced')]:
            remaining = quota.copy()
            quota_types = sum(q > 0 for q in quota)
            lookahead = max(2, args.lookahead) if 1 < quota_types <= MAX_LOOKAHEAD_TYPES and order in ('large', 'balanced') else max(1, args.lookahead)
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


def _absorb_tail_sheet(srcs, bank, boards, args, progress=None):
    """Eliminate a sparse single-copy tail sheet without adding cutting layouts.

    Tries (1) compacting a receiver board and inserting all tail items into the
    freed space, and (2) repacking ``tail + 1 copy of receiver`` onto a single
    board via diverse row/column/oblique modes plus continuous compaction.
    """
    if len(boards) < 2 or any('poly' not in s for s in srcs):
        return boards
    board_area = (args.board_width - 2 * args.margin) * (args.board_height - 2 * args.margin)
    if board_area <= 0:
        return boards
    current = list(boards)
    changed = False
    for round_no in range(2):
        if len(current) < 2:
            break
        groups = {}
        for idx, board in enumerate(current):
            groups.setdefault(template_key(board), []).append(idx)
        single_tails = sorted(
            (idxs[0] for idxs in groups.values() if len(idxs) == 1),
            key=lambda idx: (_area(current[idx], srcs), len(current[idx])))
        if not single_tails:
            break
        tail_idx = single_tails[0]
        tail_board = current[tail_idx]
        tail_area = _area(tail_board, srcs)
        if tail_area > 0.35 * board_area:
            break
        tail_counts = _counts(tail_board)
        # Prefer 1-copy receivers first (eliminates both a sheet and a layout),
        # then multi-copy receivers by ascending area (eliminates a sheet, keeps layout count).
        receiver_groups = sorted(
            (idxs for idxs in groups.values() if tail_idx not in idxs),
            key=lambda idxs: (len(idxs) > 1, _area(current[idxs[0]], srcs), len(idxs)))[:4]
        absorbed = False
        for r_no, idxs in enumerate(receiver_groups):
            recv_idx = idxs[0]
            recv_board = current[recv_idx]
            combined_area = tail_area + _area(recv_board, srcs)
            if combined_area > 0.96 * board_area:
                continue
            combined_counts = _counts(recv_board) + tail_counts
            combined_qty = [combined_counts[i] for i in range(len(srcs))]

            # Attempt 1: compact receiver board and insert all tail items into freed space.
            compacted, moved = compact_board(
                srcs, recv_board, args.board_width, args.board_height, args.gap, args.margin, passes=2)
            base_recv = compacted if moved >= 0.4 else recv_board
            try:
                occ = rasterize_placements(
                    srcs, base_recv, args.board_width, args.board_height,
                    args.gap, args.margin, args.resolution, bank=None if moved >= 0.4 else bank)
                for m_idx, (mode, order_mode) in enumerate((('low', 'large'), ('top', 'small'))):
                    rem = [tail_counts[i] for i in range(len(srcs))]
                    extra = pack_one(
                        srcs, bank, rem, args.board_width, args.board_height,
                        args.gap, args.margin, args.resolution,
                        args.seed + 7001 + round_no * 97 + r_no * 13 + m_idx,
                        mode, order_mode, max(1, args.lookahead), initial_occupancy=occ)
                    if not any(rem) and extra:
                        merged = base_recv + extra
                        if (_counts(merged) == combined_counts
                                and _board_geometry_valid(srcs, merged, args.board_width, args.board_height,
                                                          args.gap, args.margin)):
                            next_boards = [b for k, b in enumerate(current) if k not in (tail_idx, recv_idx)]
                            next_boards.append(merged)
                            current = next_boards
                            absorbed = True
                            break
            except MemoryError:
                pass
            if absorbed:
                break

            # Attempt 2: full 2-to-1 single-sheet repack with diverse modes + compact_and_refill.
            active_srcs = [s for s in srcs if combined_qty[s['i']] > 0]
            la = max(2, args.lookahead) if 1 < len(active_srcs) <= MAX_LOOKAHEAD_TYPES else max(1, args.lookahead)
            repack_modes = (
                ('top', 'large', False, ORTHO_ALL),
                ('top', 'large', False, None),
                ('low', 'large', False, None),
                ('top', 'large', True, None),
                ('bl', 'mixed', False, None),
                ('low', 'large', True, None),
            )
            for v_idx, (mode, order_mode, use_cols, angles_filter) in enumerate(repack_modes):
                rem = list(combined_qty)
                seed = args.seed + 8111 + round_no * 131 + r_no * 19 + v_idx
                try:
                    if use_cols:
                        placed = pack_one_columns(
                            active_srcs, bank, rem, args.board_width, args.board_height,
                            args.gap, args.margin, args.resolution, seed, mode, order_mode, la,
                            allowed_angles=angles_filter)
                    else:
                        placed = pack_one(
                            active_srcs, bank, rem, args.board_width, args.board_height,
                            args.gap, args.margin, args.resolution, seed, mode, order_mode, la,
                            allowed_angles=angles_filter)
                except MemoryError:
                    continue
                if placed and any(rem):
                    rem_area = sum(srcs[i]['area'] * q for i, q in enumerate(rem) if q > 0)
                    if rem_area <= 0.20 * board_area:
                        placed = compact_and_refill(
                            srcs, bank, placed, rem, args.board_width, args.board_height,
                            args.gap, args.margin, args.resolution, seed + 29,
                            order_mode, la)
                if (not any(rem) and placed and _counts(placed) == combined_counts
                        and _board_geometry_valid(srcs, placed, args.board_width, args.board_height,
                                                  args.gap, args.margin)):
                    next_boards = [b for k, b in enumerate(current) if k not in (tail_idx, recv_idx)]
                    next_boards.append(placed)
                    current = next_boards
                    absorbed = True
                    break
            if absorbed:
                break
        if not absorbed:
            break
        changed = True
    return current if changed else boards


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
        with profile_stage("uniform.main_loop"):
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

            def search_batch(requests):
                """Pre-populate `cache` for independent full-angle / column trials in parallel."""
                missing = []
                seen_keys = set()
                for quota, repeat, mode, order, columns, allowed_angles, lookahead in requests:
                    eff_la = max(1, args.lookahead) if lookahead is None else max(1, lookahead)
                    key = (tuple(quota), mode, order, columns, allowed_angles, eff_la)
                    if key not in cache and key not in seen_keys and allowed_angles is None:
                        seen_keys.add(key)
                        missing.append((key, quota, repeat, mode, order, columns, eff_la))
                if len(missing) <= 1:
                    return
                specs = [
                    dict(
                        srcs=srcs, remaining=quota, board_w=args.board_width, board_h=args.board_height,
                        gap=args.gap, margin=args.margin, res=args.resolution,
                        seed=args.seed + template_no * 101, mode=mode, order_mode=order,
                        lookahead=eff_la, columns=columns,
                    )
                    for (_key, quota, _repeat, mode, order, columns, eff_la) in missing
                ]
                try:
                    results = pack_batch(bank, specs)
                except MemoryError:
                    return
                for (key, _quota, repeat, _mode, _order, _columns, _eff_la), (placed, _rem) in zip(missing, results):
                    cache[key] = placed
                    if progress:
                        progress(template_no, repeat, len(placed), left)

            # Compare row, column, large-first + lookahead (for mixed shapes/sizes),
            # and fast same-axis orthogonal candidates so neither row bias, single-SKU
            # monopolization, nor angle mixing traps the main uniform loop.
            board_area_u = (args.board_width - 2 * args.margin) * (args.board_height - 2 * args.margin)
            active_count = sum(q > 0 for q in remaining)
            active_now = active_count > 1
            mix_lookahead = max(2, args.lookahead) if 1 < active_count <= MAX_LOOKAHEAD_TYPES else max(1, args.lookahead)
            base_trials = []
            primary_order = 'large' if active_now else 'small'
            if active_count == 1:
                lat_rem = list(remaining)
                lat_base = pack_single_source_lattice(
                    srcs, bank, lat_rem, args.board_width, args.board_height, args.gap, args.margin)
                if lat_base:
                    base_trials.append(lat_base)
            if has_variants and not (base_trials and len(base_trials[0]) == left):
                ortho_first = search(remaining, 1, 'top', primary_order, allowed_angles=ORTHO_ALL)
                if ortho_first:
                    base_trials.append(ortho_first)
            # If clean orthogonal large-first already fits every remaining item (tail board),
            # keep it immediately instead of running crooked/small-first trials.
            if base_trials and len(base_trials[0]) == left:
                baseline = base_trials[0]
                candidates = list(base_trials)
            else:
                pre_batch = [(remaining, 1, 'top', primary_order, False, None, mix_lookahead)]
                if active_now:
                    pre_batch.append((remaining, 1, 'low', 'large', False, None, mix_lookahead))
                    if active_count <= MAX_LOOKAHEAD_TYPES:
                        pre_batch.append((remaining, 1, 'top', 'balanced', False, None, mix_lookahead))
                    pre_batch.append((remaining, 1, 'top', 'small', False, None, None))
                rem_area_u = sum(srcs[i]['area'] * q for i, q in enumerate(remaining) if q > 0)
                if board_area_u > 0 and rem_area_u > board_area_u + 1e-6:
                    pre_batch.append((remaining, 1, 'top', primary_order, True, None, None))
                search_batch(pre_batch)
                base_trials.append(search(remaining, 1, 'top', primary_order, lookahead=mix_lookahead))
                if active_now:
                    base_trials.append(search(remaining, 1, 'low', 'large', lookahead=mix_lookahead))
                    if active_count <= MAX_LOOKAHEAD_TYPES:
                        base_trials.append(search(remaining, 1, 'top', 'balanced', lookahead=mix_lookahead))
                    base_trials.append(search(remaining, 1, 'top', 'small'))
                if not any(len(t) == left for t in base_trials if t):
                    if has_variants and active_count <= 4:
                        for pair in ORTHO_PAIRS:
                            base_trials.append(search(remaining, 1, 'top', primary_order, allowed_angles=pair))
                    base_trials.append(search(remaining, 1, 'top', primary_order, columns=True))
                base_trials = [trial for trial in base_trials if trial]
                if not base_trials:
                    raise SystemExit('No remaining item fits; check its contour, size and gap')
                baseline = select_best_board([(t,) for t in base_trials], srcs_by_id)[0]
                candidates = list(base_trials)
            if len(baseline) != left:
                for repeat in _repeat_candidates(remaining, srcs, baseline):
                    quota = [quantity // repeat for quantity in remaining]
                    quota_types = sum(q > 0 for q in quota)
                    quota_multi = quota_types > 1
                    quota_order = 'large' if quota_multi else 'small'
                    quota_lookahead = max(2, args.lookahead) if 1 < quota_types <= MAX_LOOKAHEAD_TYPES else None
                    best_for_quota = 0
                    if quota_types == 1:
                        lat_q_rem = list(quota)
                        lat_q = pack_single_source_lattice(
                            srcs, bank, lat_q_rem, args.board_width, args.board_height, args.gap, args.margin)
                        if lat_q:
                            candidates.append(lat_q)
                            best_for_quota = max(best_for_quota, len(lat_q))
                    elif quota_multi:
                        lead_candidates = [i for i, q in enumerate(quota) if q >= 2]
                        if lead_candidates:
                            lead_i = max(lead_candidates, key=lambda i: (srcs[i]['area'] * quota[i], srcs[i]['area'], -i))
                            seed_rem = [0] * len(srcs)
                            seed_rem[lead_i] = quota[lead_i]
                            seed_lat = pack_single_source_lattice(
                                srcs, bank, seed_rem, args.board_width, args.board_height, args.gap, args.margin)
                            if seed_lat:
                                occ_seed = rasterize_placements(
                                    srcs, seed_lat, args.board_width, args.board_height,
                                    args.gap, args.margin, args.resolution)
                                rem_after_seed = list(quota)
                                rem_after_seed[lead_i] -= len(seed_lat)
                                tail_fill = pack_one(
                                    srcs, bank, rem_after_seed, args.board_width, args.board_height,
                                    args.gap, args.margin, args.resolution, args.seed + template_no * 101 + 19,
                                    'low', 'large', args.lookahead, initial_occupancy=occ_seed)
                                seeded = seed_lat + tail_fill
                                if any(rem_after_seed) and _board_geometry_valid(
                                        srcs, seeded, args.board_width, args.board_height, args.gap, args.margin):
                                    seeded = compact_and_refill(
                                        srcs, bank, seeded, rem_after_seed, args.board_width, args.board_height,
                                        args.gap, args.margin, args.resolution, args.seed + template_no * 101 + 29,
                                        'small', args.lookahead)
                                if _board_geometry_valid(
                                        srcs, seeded, args.board_width, args.board_height, args.gap, args.margin):
                                    candidates.append(seeded)
                                    best_for_quota = max(best_for_quota, len(seeded))
                    if has_variants and best_for_quota < sum(quota):
                        ortho_q = search(quota, repeat, 'top', quota_order, allowed_angles=ORTHO_ALL)
                        candidates.append(ortho_q)
                        best_for_quota = len(ortho_q)
                    if best_for_quota < sum(quota):
                        quota_batch = [(quota, repeat, 'top', quota_order, False, None, args.lookahead)]
                        if quota_multi:
                            quota_batch.append((quota, repeat, 'low', 'large', False, None, quota_lookahead))
                            quota_batch.append((quota, repeat, 'bl', 'mixed', False, None, quota_lookahead))
                        q_area = sum(srcs[i]['area'] * q for i, q in enumerate(quota) if q > 0)
                        if board_area_u > 0 and q_area > board_area_u + 1e-6:
                            quota_batch.append((quota, repeat, 'top', quota_order, True, None, None))
                        search_batch(quota_batch)
                        row_cand = search(quota, repeat, 'top', quota_order, lookahead=args.lookahead)
                        candidates.append(row_cand)
                        best_for_quota = max(best_for_quota, len(row_cand))
                    if quota_multi and best_for_quota < sum(quota):
                        low_cand = search(quota, repeat, 'low', 'large', lookahead=quota_lookahead)
                        candidates.append(low_cand)
                        best_for_quota = max(best_for_quota, len(low_cand))
                        mixed_cand = search(quota, repeat, 'bl', 'mixed', lookahead=quota_lookahead)
                        candidates.append(mixed_cand)
                        best_for_quota = max(best_for_quota, len(mixed_cand))
                    if best_for_quota < sum(quota):
                        if has_variants and quota_types <= 4:
                            for pair in ORTHO_PAIRS:
                                ortho_cand = search(quota, repeat, 'top', quota_order, allowed_angles=pair)
                                candidates.append(ortho_cand)
                                best_for_quota = max(best_for_quota, len(ortho_cand))
                        if best_for_quota < sum(quota):
                            candidates.append(search(quota, repeat, 'top', quota_order, columns=True))
                # Try a second direction/order with the same cached geometry.
                promising = max(_dense_frontier(candidates, srcs, left, remaining),
                                key=lambda p: (_repeat_count(p, remaining), round(_area(p, srcs), 4), len(p), -non_orthogonal_count(p)))
                repeat = _repeat_count(promising, remaining)
                quota = [q // repeat for q in remaining]
                candidates.append(search(quota, repeat, 'low', 'mixed', lookahead=mix_lookahead if active_now else None))
            frontier = _dense_frontier(candidates, srcs, left, remaining)
            # Group frontier by best repeat count, then prefer clean orthogonal layouts
            # whenever their area is within 1.5% of an oblique layout at the same repeat.
            max_repeat = max(_repeat_count(p, remaining) for p in frontier)
            top_repeat_pool = [p for p in frontier if _repeat_count(p, remaining) == max_repeat]
            chosen = select_best_board([(p,) for p in top_repeat_pool], srcs_by_id)[0]
            repeat = _repeat_count(chosen, remaining)
            if repeat < 1:
                raise RuntimeError('Template quantities exceed the remaining demand')
            chosen_counts = _counts(chosen)
            rem_for_repeat = [remaining[i] // repeat - chosen_counts[i] for i in range(len(srcs))]
            if any(rem_for_repeat):
                refilled = compact_and_refill(
                    srcs, bank, chosen, rem_for_repeat, args.board_width, args.board_height,
                    args.gap, args.margin, args.resolution, args.seed + template_no * 101 + 37,
                    primary_order, mix_lookahead)
                if (board_quality_key(refilled, srcs_by_id) > board_quality_key(chosen, srcs_by_id)
                        and _repeat_count(refilled, remaining) >= repeat):
                    chosen = refilled
                    repeat = _repeat_count(chosen, remaining)
            compacted_chosen, moved_chosen = compact_board(
                srcs, chosen, args.board_width, args.board_height, args.gap, args.margin, passes=4)
            if (moved_chosen >= 0.4
                    and _board_geometry_valid(srcs, compacted_chosen, args.board_width, args.board_height,
                                              args.gap, args.margin)):
                chosen = compacted_chosen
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
        with profile_stage("uniform.complete_repeat"):
            complete = _complete_repeat_template(job, args, len(boards), progress)
        if complete is not None:
            placement, repeat = complete
            complete_boards = orthogonalize_boards(
                srcs, bank, [placement] * repeat, args.board_width, args.board_height,
                args.gap, args.margin, args.resolution, args.seed + 900)
            placement = complete_boards[0]
            return ([placement] * repeat, [(placement, repeat)],
                    [dict(template=1, repeat=repeat, pieces_per_board=len(placement), remaining=0)])
    # Different templates may have different production repeat counts. Search
    # those inventories before whole-order lots, so their complete sheet bound
    # can prune the later all-artwork mixed trials. Neither search receives task
    # groups; the original all-artwork mixed plan remains a candidate.
    with profile_stage("uniform.shape_groups"):
        improved = improve_shape_groups(job, args, boards, progress)
    with profile_stage("uniform.repeat_portfolio"):
        improved = improve_repeat_portfolio(job, args, improved, progress)
    if not job.get('_skipRepeatedLots'):
        with profile_stage("uniform.repeated_lots"):
            improved = improve_repeated_lots(job, args, improved, progress)
    with profile_stage("uniform.absorb_tail"):
        improved = _absorb_tail_sheet(srcs, bank, improved, args, progress)
    improved = orthogonalize_boards(
        srcs, bank, improved, args.board_width, args.board_height,
        args.gap, args.margin, args.resolution, args.seed + 900)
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
