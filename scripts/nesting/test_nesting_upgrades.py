"""Regression tests for orthogonal-pair trials, large-first mixing, shape groups, and same-sheet consolidation."""
from collections import Counter, defaultdict
import contextlib
import copy
import io
import json
import math
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'src-tauri/src/imposition/local_nesting'))
import local_tools_engine as engine
import nest_combined
from nesting_common import is_orthogonal_angle
from shapely import affinity
from shapely.geometry import Polygon, box


def _round_ui(value):
    return math.floor(value * 100 + .5) / 100


def _metrics(req, result):
    sources = {entry['id']: entry for entry in req['items']}
    cut_pages = defaultdict(list)
    print_pages = defaultdict(list)
    non_ortho = 0
    for placement in result['placements']:
        ident = placement['id'].split('#qt-')[0]
        source = sources[ident]
        if not is_orthogonal_angle(placement['rotationDeg']):
            non_ortho += 1
        shape = tuple((_round_ui(x), _round_ui(y)) for x, y in source['polygon'])
        cut_pages[placement['sheetIndex']].append(
            (shape, _round_ui(source['widthMm']), _round_ui(source['heightMm']),
             _round_ui(placement['xMm']), _round_ui(placement['yMm']),
             _round_ui(placement['rotationDeg'] % 360)))
        print_pages[placement['sheetIndex']].append(
            (ident, _round_ui(placement['xMm']), _round_ui(placement['yMm']),
             _round_ui(placement['rotationDeg'] % 360)))
    sheets = len(cut_pages)
    cutting = len({tuple(sorted(page)) for page in cut_pages.values()})
    prints = len({tuple(sorted(page)) for page in print_pages.values()})
    return sheets, cutting, prints, non_ortho


class NestingUpgradeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='printflow-nesting-upgrades-')
        self.addCleanup(self.temp.cleanup)
        self.cache = Path(self.temp.name)

    def solve(self, req):
        with contextlib.redirect_stderr(io.StringIO()):
            return engine.solve(req, cache_dir=self.cache)

    def verify(self, req, result):
        expected = {entry['id']: entry['quantity'] for entry in req['items'] if entry['quantity'] > 0}
        actual = Counter(p['id'].split('#qt-')[0] for p in result['placements'])
        self.assertEqual(actual, expected)
        self.assertFalse(result['unplaced'])
        self.assertFalse(result['excludedItems'])
        sources = {entry['id']: entry for entry in req['items']}
        left = req['plateWidthMm'] - req['effectiveRightMm'] - req['effectiveWidthMm']
        top = (req['plateHeightMm'] - req['effectiveHeightMm']) / 2
        region = box(left, top, left + req['effectiveWidthMm'], top + req['effectiveHeightMm']).buffer(1e-7)
        pages = defaultdict(list)
        for placement in result['placements']:
            source = sources[placement['id'].split('#qt-')[0]]
            frame = affinity.rotate(box(0, 0, source['widthMm'], source['heightMm']), placement['rotationDeg'], origin=(0, 0))
            min_x, min_y, _, _ = frame.bounds
            tx, ty = placement['xMm'] - min_x, placement['yMm'] - min_y
            polygon = affinity.translate(affinity.rotate(Polygon(source['polygon']), placement['rotationDeg'], origin=(0, 0)), tx, ty)
            self.assertTrue(region.covers(affinity.translate(frame, tx, ty)))
            self.assertTrue(region.covers(polygon))
            for other in pages[placement['sheetIndex']]:
                self.assertLessEqual(polygon.intersection(other).area, 1e-7)
                self.assertGreaterEqual(polygon.distance(other), req['spacingMm'] - 1e-6)
            pages[placement['sheetIndex']].append(polygon)

    def test_coprime_same_shape_243_and_257_reuses_single_cutting_layout(self):
        fixture = json.loads((ROOT / 'scripts/nesting/fixtures/repeated-board-axes.json').read_text(encoding='utf-8'))
        req = copy.deepcopy(fixture)
        req['items'][0]['quantity'] = 243
        req['items'][1]['quantity'] = 257
        req['items'][1]['polygon'] = req['items'][0]['polygon']
        req['items'][1]['widthMm'] = req['items'][0]['widthMm']
        req['items'][1]['heightMm'] = req['items'][0]['heightMm']
        with patch.dict(os.environ, PRINTFLOW_NESTING_CORE='rust', PRINTFLOW_NESTING_THREADS='2'):
            for objective in ('least-cutting', 'combined'):
                result = self.solve(dict(req, objective=objective))
                self.verify(req, result)
                sheets, cutting, prints, non_ortho = _metrics(req, result)
                self.assertLessEqual(sheets, 25, f'{objective}: expected at most 25 sheets')
                if sheets == 25:
                    self.assertEqual(cutting, 1, f'{objective}: identical cutting contour should share 1 cutting layout')
                    self.assertLessEqual(prints, 2, f'{objective}: balanced allocation should need at most 2 print layouts')
                else:
                    # Continuous interlocking lattice can pack 21/sheet (24 sheets, 23*21+17),
                    # saving a full sheet while keeping cutting/print layouts minimal.
                    self.assertLessEqual(3 * sheets + 2 * cutting, 77, f'{objective}: 60:40 score should not regress')
                    self.assertLessEqual(cutting, 2, f'{objective}: fewer-sheet plan should use at most 2 cutting layouts')
                    self.assertLessEqual(prints, 3, f'{objective}: fewer-sheet plan should use at most 3 print layouts')
                self.assertEqual(non_ortho, 0, f'{objective}: orthogonal layout should have zero crooked placements')

    def test_single_item_250_at_three_and_four_mm_avoids_crooked_14_sheet_regression(self):
        fixture = json.loads((ROOT / 'scripts/nesting/fixtures/repeated-board-axes.json').read_text(encoding='utf-8'))
        with patch.dict(os.environ, PRINTFLOW_NESTING_CORE='rust', PRINTFLOW_NESTING_THREADS='2'):
            for gap in (3.0, 4.0):
                req = copy.deepcopy(fixture)
                req['items'] = [req['items'][0]]
                req['items'][0]['quantity'] = 250
                req['spacingMm'] = gap
                for objective in ('least-cutting', 'least-material', 'combined'):
                    result = self.solve(dict(req, objective=objective))
                    self.verify(req, result)
                    sheets, cutting, _prints, non_ortho = _metrics(req, result)
                    self.assertLessEqual(sheets, 13, f'gap={gap} {objective}: expected <=13 sheets, got {sheets}')
                    if objective in ('least-cutting', 'combined'):
                        self.assertLessEqual(cutting, 2)
                        self.assertEqual(non_ortho, 0)

    def test_large_and_small_mixed_sizes_pack_efficiently_without_fragmentation(self):
        large = dict(id='large', quantity=6, widthMm=40, heightMm=30,
                     polygon=[[0, 0], [40, 0], [40, 30], [0, 30]])
        small = dict(id='small', quantity=18, widthMm=12, heightMm=10,
                     polygon=[[0, 0], [12, 0], [12, 10], [0, 10]])
        req = dict(plateWidthMm=120, plateHeightMm=100, effectiveWidthMm=100, effectiveHeightMm=80,
                   effectiveRightMm=5, spacingMm=3, allowBaseMixing=True, items=[large, small])
        with patch.dict(os.environ, PRINTFLOW_NESTING_CORE='rust', PRINTFLOW_NESTING_THREADS='2'):
            for objective in ('least-material', 'least-cutting', 'combined'):
                result = self.solve(dict(req, objective=objective))
                self.verify(req, result)
                sheets, _cutting, _prints, _non_ortho = _metrics(req, result)
                self.assertLessEqual(sheets, 2, f'{objective}: mixed large+small should fit within 2 sheets')

    def test_same_sheet_consolidation_reduces_cutting_layouts_without_removing_sheets(self):
        # Two distinct single-sheet layouts that cannot fit onto 1 sheet together,
        # but can be consolidated into 2 identical repeated sheets (score 10 -> 8).
        items = [
            dict(id='a', quantity=2, widthMm=18, heightMm=12, polygon=[[0, 0], [18, 0], [18, 12], [0, 12]]),
            dict(id='b', quantity=2, widthMm=18, heightMm=12, polygon=[[0, 0], [18, 0], [18, 12], [0, 12]]),
        ]
        srcs = [engine._source(entry, i, self.cache) for i, entry in enumerate(items)]
        bank = engine.make_masks(srcs, self.cache, .5, [0, 90, 180, 270], 3)
        self.addCleanup(bank.close)
        from types import SimpleNamespace
        args = SimpleNamespace(board_width=45, board_height=20, gap=3, margin=0, resolution=.5, seed=0, runs=3, lookahead=1)
        job = dict(srcs=srcs, bank=bank, quantities=[2, 2])
        validate = lambda boards: engine._validate_boards(srcs, boards, 45, 20, 3)
        # Distinct positions so CuttingScore sees 2 different cutting layouts on 2 sheets.
        sheet_a = [dict(i=0, angle=0, tx=0, ty=0), dict(i=0, angle=0, tx=22, ty=0)]
        sheet_b = [dict(i=1, angle=0, tx=2, ty=5), dict(i=1, angle=0, tx=24, ty=5)]
        before = [sheet_a, sheet_b]
        validate(before)
        scorer = nest_combined.CuttingScore(srcs)
        self.assertEqual(scorer.score(before)[:3], (10, 2, 2))
        after = nest_combined.improve_template_boards(job, args, before, validate=validate)
        validate(after)
        self.assertEqual(len(after), 2)
        self.assertEqual(scorer.score(after)[2], 1, 'Same-sheet consolidation should collapse 2 layouts into 1')

    def test_line_only_isolation_preserved_with_shape_groups(self):
        poly = [[0, 0], [20, 0], [20, 15], [0, 15]]
        req = dict(
            plateWidthMm=80, plateHeightMm=60, effectiveWidthMm=60, effectiveHeightMm=40,
            effectiveRightMm=5, spacingMm=3, allowBaseMixing=False, objective='least-cutting',
            items=[
                dict(id='art', quantity=5, widthMm=20, heightMm=15, lineOnly=False, polygon=poly),
                dict(id='base', quantity=5, widthMm=20, heightMm=15, lineOnly=True, polygon=poly),
            ],
        )
        result = self.solve(req)
        self.verify(req, result)
        by_sheet = defaultdict(set)
        for p in result['placements']:
            by_sheet[p['sheetIndex']].add(p['id'].split('#qt-')[0])
        for ids in by_sheet.values():
            self.assertEqual(len(ids), 1, 'allowBaseMixing=False must never merge lineOnly and printed shapes')


if __name__ == '__main__':
    unittest.main()
