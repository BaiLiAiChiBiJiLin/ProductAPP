"""Merge artworks with identical or congruent cutting outlines during template search.

Artworks with the same physical silhouette (e.g. multiple print designs sharing
one die-cut shape, even with coprime QT like 243 + 257) can share a single
high-reuse slot template and then assign print artworks back with minimal
distinct sheet compositions. Every final sheet is validated against each
artwork's exact true polygon before acceptance.
"""
from collections import Counter

from nesting_common import non_orthogonal_count
from nest_repeat_lots import _valid, template_key
from nesting_rust import MaskBank, core_status

MAX_DEPTH = 1
MAX_DIM_DIFF_MM = 0.5
MAX_SYM_DIFF_RATIO = 0.05


def _congruent_shapes(first, second):
    """True when two artworks have virtually identical silhouettes in the same class."""
    if bool(first.get('line_only', False)) != bool(second.get('line_only', False)):
        return False
    if (abs(first['width'] - second['width']) > MAX_DIM_DIFF_MM
            or abs(first['height'] - second['height']) > MAX_DIM_DIFF_MM):
        return False
    min_area = min(first['area'], second['area'])
    if min_area <= 1e-8:
        return False
    if abs(first['area'] - second['area']) / min_area > MAX_SYM_DIFF_RATIO:
        return False
    return first['poly'].symmetric_difference(second['poly']).area / min_area <= MAX_SYM_DIFF_RATIO


def _build_shape_groups(srcs, quantities):
    active = [i for i, quantity in enumerate(quantities) if quantity > 0]
    groups = []
    for index in active:
        source = srcs[index]
        placed = False
        for group in groups:
            if _congruent_shapes(srcs[group[0]], source):
                group.append(index)
                placed = True
                break
        if not placed:
            groups.append([index])
    return groups


def _proportional_batch(remaining, members, target_total):
    total_rem = sum(remaining[m] for m in members)
    if target_total == total_rem:
        return {m: remaining[m] for m in members}
    exact = {m: remaining[m] * target_total / total_rem for m in members}
    batch = {m: min(remaining[m], int(exact[m])) for m in members}
    missing = target_total - sum(batch.values())
    if missing > 0:
        order = sorted(members, key=lambda m: (exact[m] - batch[m], remaining[m] - batch[m], -m), reverse=True)
        for m in order:
            if missing <= 0:
                break
            if batch[m] < remaining[m]:
                batch[m] += 1
                missing -= 1
    return batch


def _distribute_across_repeats(batch, members, repeats, slots_per_sheet):
    """Assign member counts to `repeats` identical sheets with minimal distinct compositions."""
    if repeats == 1:
        return [{m: batch[m] for m in members}]
    base = {m: batch[m] // repeats for m in members}
    leftover = {m: batch[m] - base[m] * repeats for m in members}
    extra_per_sheet = slots_per_sheet - sum(base.values())
    sheets = []
    for _ in range(repeats):
        counts = dict(base)
        need = extra_per_sheet
        for m in members:
            if need <= 0:
                break
            take = min(need, leftover[m])
            if take > 0:
                counts[m] += take
                leftover[m] -= take
                need -= take
        sheets.append(counts)
    return sheets


def _assign_slots(merged_boards, groups, quantities):
    """Expand merged group slots back to exact artwork IDs with minimal print templates."""
    grouped_indices = {}
    for sheet_index, board in enumerate(merged_boards):
        grouped_indices.setdefault(template_key(board), []).append(sheet_index)

    # For each merged group, decide exact per-sheet counts across template batches.
    per_sheet_counts = [dict() for _ in merged_boards]
    for group_index, members in enumerate(groups):
        if len(members) == 1:
            only = members[0]
            for sheet_index, board in enumerate(merged_boards):
                per_sheet_counts[sheet_index][group_index] = {
                    only: sum(1 for p in board if p['i'] == group_index)
                }
            continue
        remaining = {m: quantities[m] for m in members}
        # Process larger repeated template batches first so full repeated boards
        # stay uniform while any partial tail absorbs remainders cleanly.
        batches = sorted(grouped_indices.values(), key=lambda ids: (-len(ids), ids[0]))
        for sheet_ids in batches:
            slots_per_sheet = sum(1 for p in merged_boards[sheet_ids[0]] if p['i'] == group_index)
            if slots_per_sheet == 0:
                for sheet_index in sheet_ids:
                    per_sheet_counts[sheet_index][group_index] = {}
                continue
            batch_total = slots_per_sheet * len(sheet_ids)
            batch = _proportional_batch(remaining, members, batch_total)
            for m, used in batch.items():
                remaining[m] -= used
            sheet_allocs = _distribute_across_repeats(batch, members, len(sheet_ids), slots_per_sheet)
            for sheet_index, counts in zip(sheet_ids, sheet_allocs):
                per_sheet_counts[sheet_index][group_index] = counts
        if any(remaining.values()):
            return None

    # Build concrete boards, keeping identical slot-index ordering across repeated sheets
    # so sheets with the same composition produce identical templates.
    assigned = []
    cache = {}
    for sheet_index, board in enumerate(merged_boards):
        sig = (
            template_key(board),
            tuple(
                (group_index, tuple(sorted((m, c) for m, c in counts.items() if c > 0)))
                for group_index, counts in sorted(per_sheet_counts[sheet_index].items())
            ),
        )
        if sig in cache:
            assigned.append(cache[sig])
            continue
        # Stable geometric ordering of slots within each group on this sheet.
        group_slots = {}
        for pos_idx, placement in enumerate(board):
            group_slots.setdefault(placement['i'], []).append(pos_idx)
        slot_member = {}
        for group_index, pos_list in group_slots.items():
            ordered_pos = sorted(pos_list, key=lambda idx: (round(board[idx]['tx'], 2), round(board[idx]['ty'], 2), idx))
            counts = per_sheet_counts[sheet_index][group_index]
            cursor = 0
            for m in groups[group_index]:
                take = counts.get(m, 0)
                for pos_idx in ordered_pos[cursor:cursor + take]:
                    slot_member[pos_idx] = m
                cursor += take
            if cursor != len(ordered_pos):
                return None
        concrete = [dict(p, i=slot_member[idx]) for idx, p in enumerate(board)]
        cache[sig] = concrete
        assigned.append(concrete)
    return assigned


def _solve_uniform(job, args, progress):
    from nest_uniform import pack_uniform_boards
    return pack_uniform_boards(job, args, progress)


def improve_shape_groups(job, args, baseline, progress=None):
    """Try template solving over merged cutting-shape groups; keep incumbent unless improved."""
    if job.get('_shapeGroupDepth', 0) >= MAX_DEPTH:
        return baseline
    srcs, bank, quantities = job['srcs'], job['bank'], job['quantities']
    active_count = sum(q > 0 for q in quantities)
    if active_count < 2:
        return baseline
    groups = _build_shape_groups(srcs, quantities)
    if len(groups) >= active_count:
        return baseline

    from nest_combined import CuttingScore
    scorer = CuttingScore(srcs)

    def metrics(boards):
        score, sheets, cutting, env = scorer.score(boards)
        print_templates = len({template_key(board) for board in boards})
        non_ortho = sum(non_orthogonal_count(board) for board in boards)
        return dict(score=score, sheets=sheets, cutting=cutting,
                    print_templates=print_templates, non_ortho=non_ortho, env=env)

    base_m = metrics(baseline)
    child_sources = []
    child_quantities = []
    child_masks = {}
    for group_index, members in enumerate(groups):
        # Pick the representative with the largest polygon area (most conservative mask).
        rep_index = max(members, key=lambda i: (srcs[i]['area'], -i))
        total_qty = sum(quantities[i] for i in members)
        child_sources.append(dict(srcs[rep_index], i=group_index, quantity=total_qty))
        child_quantities.append(total_qty)
        child_masks[group_index] = bank[rep_index]

    diagnostics = job.setdefault('shapeGroupDiagnostics', {})
    diagnostics.update(groupCount=len(groups), activeCount=active_count,
                       before=dict(sheets=base_m['sheets'], layouts=base_m['cutting'],
                                   printTemplates=base_m['print_templates']))

    with MaskBank(child_masks) as child_bank:
        child_job = dict(
            srcs=child_sources,
            bank=child_bank,
            quantities=child_quantities,
            _shapeGroupDepth=job.get('_shapeGroupDepth', 0) + 1,
            _repeatPortfolioDepth=1,
            _skipRepeatedLots=active_count > 16,
        )
        if isinstance(bank, MaskBank):
            bank._active_child_bank = child_bank
        try:
            merged_boards, _templates, _summaries = _solve_uniform(child_job, args, progress)
        except (MemoryError, SystemExit):
            diagnostics['stopped'] = 'optional-shape-group-search-skipped'
            return baseline
        finally:
            if isinstance(bank, MaskBank):
                statuses = getattr(bank, '_child_core_status', [])
                statuses.append(core_status(child_bank))
                bank._child_core_status = statuses
                del bank._active_child_bank

    assigned = _assign_slots(merged_boards, groups, quantities)
    if not assigned:
        diagnostics['rejected'] = 'slot-assignment-failed'
        return baseline
    if not _valid(job, args, assigned):
        diagnostics['rejected'] = 'true-geometry-validation-failed'
        return baseline

    cand_m = metrics(assigned)
    diagnostics['candidate'] = dict(sheets=cand_m['sheets'], layouts=cand_m['cutting'],
                                    printTemplates=cand_m['print_templates'])

    # Accept when:
    # 1. Strictly fewer sheets with non-worse combined 60:40 cost, OR
    # 2. Same or fewer sheets with strictly better (cutting, sheets, print_templates, non_ortho).
    better = (
        (cand_m['sheets'] < base_m['sheets'] and cand_m['score'] <= base_m['score'])
        or (
            cand_m['sheets'] <= base_m['sheets']
            and (cand_m['cutting'], cand_m['sheets'], cand_m['print_templates'], cand_m['non_ortho'])
            < (base_m['cutting'], base_m['sheets'], base_m['print_templates'], base_m['non_ortho'])
        )
    )
    if better:
        diagnostics['accepted'] = True
        return assigned
    diagnostics['accepted'] = False
    return baseline
