"""Optional native single-sheet search; geometry and heuristics stay in Python.

MaskBank owns its native context for one job. Plain dictionaries are supported
with a temporary context, so no global cache keeps artwork or jobs alive.
"""
from __future__ import annotations

import ctypes as ct
import json
import math
import operator
import os
from pathlib import Path
import random
import sys
import threading
import time
from functools import lru_cache

import numpy as np

from nesting_profile import get_profiler, profile_measure

_MIB = 1024 * 1024
_U32 = 2**32 - 1
_U64 = 2**64 - 1
_I32 = 2**31 - 1
_ROOT = Path(__file__).resolve().parents[4]


class NativeCoreError(RuntimeError):
    """Recoverable native allocation, ABI, or execution failure."""


class RustUnavailable(NativeCoreError):
    """The requested native library cannot be loaded."""


class NativeResourceError(NativeCoreError):
    """Temporary allocation pressure; never disable Rust for the whole job."""

    def __init__(self, message, minimum_available=260 * _MIB):
        super().__init__(message)
        self.minimum_available = minimum_available


class _RetryNative(BaseException):
    """Unwind a Python trial before retrying its original quantity vector."""


class _CallbackFailure(BaseException):
    def __init__(self, error):
        self.error = error


class _Source(ct.Structure):
    _fields_ = [('first_mask', ct.c_uint32), ('mask_count', ct.c_uint32)]


class _Limit(ct.Structure):
    _fields_ = [('max_x', ct.c_int32), ('max_y', ct.c_int32)]


class _Config(ct.Structure):
    _fields_ = [('cols', ct.c_uint32), ('rows', ct.c_uint32),
                ('lookahead', ct.c_uint32), ('reserved', ct.c_uint32),
                ('weight', ct.c_double), ('height_weight', ct.c_double)]


class _Placement(ct.Structure):
    _fields_ = [('source_index', ct.c_uint32), ('mask_index', ct.c_uint32),
                ('x', ct.c_uint32), ('y', ct.c_uint32)]


class _BatchTrial(ct.Structure):
    _fields_ = [
        ('config', _Config),
        ('sources', ct.POINTER(_Source)),
        ('source_count', ct.c_size_t),
        ('mask_indexes', ct.POINTER(ct.c_uint32)),
        ('mask_index_count', ct.c_size_t),
        ('limits', ct.POINTER(_Limit)),
        ('limit_count', ct.c_size_t),
        ('order', ct.POINTER(ct.c_uint32)),
        ('order_count', ct.c_size_t),
        ('quantities', ct.POINTER(ct.c_uint64)),
        ('quantity_count', ct.c_size_t),
        ('initial_occupancy', ct.POINTER(ct.c_uint8)),
        ('occupancy_len', ct.c_size_t),
    ]


_Progress = ct.CFUNCTYPE(None, ct.c_uint64, ct.c_uint64, ct.c_void_p)


class MaskBank(dict):
    """A job-scoped mask dictionary; do not mutate masks after first search."""

    def close(self):
        context = getattr(self, '_native_context', None)
        if context is not None:
            context.close()
            self._native_context = None

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        self.close()

    def __reduce_ex__(self, _protocol):
        # Cached masks never serialize a DLL handle, failure, or job status.
        return MaskBank, (dict(self),)


def core_status(bank):
    """Return a copy of this job's actual backend status for UI/reporting."""
    status = dict(getattr(bank, '_native_status', dict(
        requested=os.environ.get('PRINTFLOW_NESTING_CORE', 'auto').lower(),
        backend='python', threads=1, reason=None, mask_count=0, bank_bytes=0)))
    # Compact template trials reuse the NumPy masks but own short-lived native
    # contexts. Include their work even after those contexts have been closed;
    # otherwise a child Python fallback would be hidden by the main Rust bank.
    children = list(getattr(bank, '_child_core_status', ()))
    active = getattr(bank, '_active_child_bank', None)
    if active is not None:
        current = core_status(active)
        children.append(current)
        status['current_backend'] = current.get('current_backend', current['backend'])
        status['threads'] = current.get('threads', status['threads'])
    if not children:
        return status
    statuses = [status, *children]
    rust = sum(item.get('rust_calls', 0) for item in statuses)
    python = sum(item.get('python_calls', 0) for item in statuses)
    status.update(rust_calls=rust, python_calls=python, child_searches=len(children))
    if rust or python:
        status['backend'] = 'mixed' if rust and python else ('rust' if rust else 'python')
    status['reason'] = next((item['reason'] for item in statuses if item.get('reason')), None)
    for key in ('resource_recovery', 'recovered'):
        status[key] = any(item.get(key, False) for item in statuses)
    return status


def _record_status(bank, status):
    status['current_backend'] = status['backend']
    if isinstance(bank, MaskBank):
        counts = getattr(bank, '_native_calls', {'rust': 0, 'python': 0})
        counts[status['backend']] += 1
        bank._native_calls = counts
        status.update(rust_calls=counts['rust'], python_calls=counts['python'])
        if counts['rust'] and counts['python']:
            status['backend'] = 'mixed'
        bank._native_status = status


def _library_path():
    override = os.environ.get('PRINTFLOW_NESTING_CORE_LIBRARY')
    if override:
        return str(Path(override).expanduser().resolve())
    name = 'printflow_nesting_core.dll' if os.name == 'nt' else (
        'libprintflow_nesting_core.dylib' if sys.platform == 'darwin' else 'libprintflow_nesting_core.so')
    return str(_ROOT / '.tools' / 'nesting' / 'native' / name)


@lru_cache(maxsize=4)
def _load_library(path):
    try:
        lib = ct.CDLL(path)
        lib.nc_abi_version.argtypes = []
        lib.nc_abi_version.restype = ct.c_uint32
        if lib.nc_abi_version() != 1:
            raise RustUnavailable(f'Unsupported Rust nesting ABI: {path}')
        functions = {
            'nc_create': ([ct.c_uint32, ct.c_uint64, ct.POINTER(ct.c_void_p)], ct.c_int32),
            'nc_add_mask': ([ct.c_void_p, ct.POINTER(ct.c_uint8), ct.c_size_t,
                             ct.c_uint32, ct.c_uint32, ct.POINTER(ct.c_uint32)], ct.c_int32),
            'nc_pack': ([ct.c_void_p, ct.POINTER(_Config), ct.POINTER(_Source), ct.c_size_t,
                        ct.POINTER(ct.c_uint32), ct.c_size_t, ct.POINTER(_Limit), ct.c_size_t,
                        ct.POINTER(ct.c_uint32), ct.c_size_t, ct.POINTER(ct.c_uint64),
                        ct.c_size_t, _Progress, ct.c_void_p], ct.c_int32),
            'nc_placement_count': ([ct.c_void_p], ct.c_size_t),
            'nc_copy_placements': ([ct.c_void_p, ct.POINTER(_Placement), ct.c_size_t], ct.c_int32),
            'nc_destroy': ([ct.c_void_p], None),
            'nc_last_error': ([ct.c_void_p, ct.POINTER(ct.c_uint8), ct.c_size_t], ct.c_size_t),
            'nc_memory_used': ([ct.c_void_p], ct.c_uint64),
            'nc_worker_count': ([ct.c_void_p], ct.c_uint32),
        }
        for name, (args, result) in functions.items():
            function = getattr(lib, name)
            function.argtypes, function.restype = args, result
        seeded = getattr(lib, 'nc_pack_seeded', None)
        if seeded is not None:
            seeded.argtypes = functions['nc_pack'][0][:-2] + [ct.POINTER(ct.c_uint8), ct.c_size_t] + functions['nc_pack'][0][-2:]
            seeded.restype = ct.c_int32
        batch_fn = getattr(lib, 'nc_pack_batch', None)
        if batch_fn is not None:
            batch_fn.argtypes = [ct.c_void_p, ct.POINTER(_BatchTrial), ct.c_size_t]
            batch_fn.restype = ct.c_int32
            lib.nc_batch_placement_count.argtypes = [ct.c_void_p, ct.c_size_t]
            lib.nc_batch_placement_count.restype = ct.c_size_t
            lib.nc_copy_batch_placements.argtypes = [ct.c_void_p, ct.c_size_t, ct.POINTER(_Placement), ct.c_size_t]
            lib.nc_copy_batch_placements.restype = ct.c_int32
        compact_fn = getattr(lib, 'nc_compact_board', None)
        if compact_fn is not None:
            compact_fn.argtypes = [
                ct.POINTER(ct.c_double), ct.c_size_t,
                ct.POINTER(ct.c_uint32), ct.c_size_t,
                ct.POINTER(ct.c_double),
                ct.POINTER(ct.c_uint32), ct.POINTER(ct.c_double),
                ct.POINTER(ct.c_double), ct.POINTER(ct.c_double), ct.c_size_t,
                ct.c_double, ct.c_double, ct.c_double, ct.c_double, ct.c_uint32,
                ct.POINTER(ct.c_double),
            ]
            compact_fn.restype = ct.c_int32
        validate_fn = getattr(lib, 'nc_validate_board', None)
        if validate_fn is not None:
            validate_fn.argtypes = [
                ct.POINTER(ct.c_double), ct.c_size_t,
                ct.POINTER(ct.c_uint32), ct.c_size_t,
                ct.POINTER(ct.c_double),
                ct.POINTER(ct.c_uint32), ct.POINTER(ct.c_double),
                ct.POINTER(ct.c_double), ct.POINTER(ct.c_double), ct.c_size_t,
                ct.c_double, ct.c_double, ct.c_double, ct.c_double,
                ct.POINTER(ct.c_uint32),
            ]
            validate_fn.restype = ct.c_int32
        return lib
    except (OSError, AttributeError) as exc:
        raise RustUnavailable(f'Rust nesting library unavailable: {path} ({exc})') from exc


def _available_memory():
    if os.name == 'nt':
        class MemoryStatus(ct.Structure):
            _fields_ = [('length', ct.c_uint32), ('load', ct.c_uint32)] + [
                (name, ct.c_uint64) for name in ('total_phys', 'avail_phys', 'total_page',
                                               'avail_page', 'total_virtual', 'avail_virtual', 'avail_extended')]
        status = MemoryStatus()
        status.length = ct.sizeof(status)
        function = ct.windll.kernel32.GlobalMemoryStatusEx
        function.argtypes, function.restype = [ct.POINTER(MemoryStatus)], ct.c_int
        if function(ct.byref(status)):
            return min(status.avail_phys, status.avail_page)
    else:
        try:
            return os.sysconf('SC_AVPHYS_PAGES') * os.sysconf('SC_PAGE_SIZE')
        except (AttributeError, OSError, ValueError):
            pass
    # Unknown memory availability gets a conservative budget and one worker.
    return 384 * _MIB


def _available_cpu_count():
    """Honor process CPU availability when supported, with a one-CPU fallback."""
    process_count = getattr(os, 'process_cpu_count', None)
    affinity = getattr(os, 'sched_getaffinity', None)
    readers = ([process_count] if process_count is not None else [])
    if affinity is not None:
        readers.append(lambda: len(affinity(0)))
    readers.append(os.cpu_count)
    for reader in readers:
        try:
            count = reader()
            if count is not None and count > 0:
                return int(count)
        except (OSError, ValueError, NotImplementedError):
            pass
    return 1


def _resource_limits(estimated_bank, worker_limit=None):
    available_cpus = _available_cpu_count()
    value = os.environ.get('PRINTFLOW_NESTING_THREADS')
    if value is None:
        workers = available_cpus
    else:
        try:
            workers = max(1, min(available_cpus, int(value)))
        except ValueError as exc:
            raise ValueError('PRINTFLOW_NESTING_THREADS must be a positive integer CPU count') from exc
    available = _available_memory()
    budget = max(0, available - 256 * _MIB)
    if estimated_bank + 4 * _MIB > budget:
        raise NativeResourceError('Insufficient available physical/commit memory for the Rust mask bank',
                                  estimated_bank + 260 * _MIB)
    if available < 768 * _MIB:
        workers = 1
    else:
        # Masks are shared, but retain headroom for stacks, allocator overhead,
        # Python validation and the UI instead of multiplying copies per QT.
        workers = min(workers, max(1, (budget - estimated_bank) // (32 * _MIB)))
    if worker_limit is not None:
        workers = min(workers, worker_limit)
    return workers, budget


def _integer(value, label, maximum=_U32):
    try:
        result = operator.index(value)
    except TypeError as exc:
        raise ValueError(f'{label} must be an integer') from exc
    if result < 0 or result > maximum:
        raise ValueError(f'{label} is out of range')
    return result



MASK_EXTRA_PAD = 0.03


def collision_grid(srcs, board_w, board_h, gap, margin, res):
    """Shared world-to-raster contract for empty and seeded single-sheet search."""
    for value, label in ((board_w, 'Board width'), (board_h, 'Board height'),
                         (gap, 'Gap'), (margin, 'Margin'), (res, 'Resolution')):
        if not math.isfinite(float(value)):
            raise ValueError(f'{label} must be finite')
    if board_w <= 0 or board_h <= 0 or res <= 0 or gap < 0 or margin < 0:
        raise ValueError('Board dimensions/resolution must be positive and gap/margin nonnegative')
    if any(s.get('frame') is not None for s in srcs):
        origin = margin - (gap / 2 + MASK_EXTRA_PAD)
        cols = math.ceil((board_w - 2 * origin + 1e-7) / res)
        rows = math.ceil((board_h - 2 * origin + 1e-7) / res)
    else:
        origin = margin + MASK_EXTRA_PAD - (gap / 2 + MASK_EXTRA_PAD)
        cols = int((board_w - 2 * origin) // res)
        rows = int((board_h - 2 * origin) // res)
    _integer(cols, 'Grid columns', _I32)
    _integer(rows, 'Grid rows', _I32)
    return origin, cols, rows


def validated_occupancy(value, rows, cols):
    """Return the caller-owned grid without mutating it or silently dropping invalid seeds."""
    if value is None:
        return None
    if not isinstance(value, np.ndarray) or value.shape != (rows, cols):
        raise ValueError('Initial occupancy shape must match the full board grid (rows, columns)')
    if value.dtype not in (np.dtype(np.uint8), np.dtype(bool)):
        raise ValueError('Initial occupancy must be a binary uint8/bool array')
    # Allow one private Python/contiguous copy while retaining a process reserve.
    if value.size > max(0, _available_memory() - 256 * _MIB):
        raise MemoryError('Insufficient available memory for the initial board occupancy')
    if value.size and int(value.max()) > 1:
        raise ValueError('Initial occupancy must contain only 0 and 1')
    return value


def _bank_signature(bank):
    return tuple((source, tuple(id(item) for item in items)) for source, items in bank.items())


def filter_variants(items, allowed_angles):
    """Select an angle subset without copying masks or mutating the bank."""
    if allowed_angles is None:
        return items
    allowed = {round(float(angle) % 360., 4) for angle in allowed_angles}
    filtered = [item for item in items if round(float(item['angle']) % 360., 4) in allowed]
    return filtered if filtered else items


class _NativeBank:
    def __init__(self, bank, worker_limit=None):
        self._lock = threading.RLock()
        self._packing = False
        self.handle = ct.c_void_p()
        self.lib = _load_library(_library_path())
        self.signature = _bank_signature(bank)
        self.items, self.indexes = [], {}
        self._limits_cache = {}
        self._variants_cache = {}
        estimate = 0
        for items in bank.values():
            for item in items:
                if id(item) in self.indexes:
                    continue
                width = _integer(item['w'], 'Mask width', _I32)
                height = _integer(item['h'], 'Mask height', _I32)
                mask = item['mask']
                if width == 0 or height == 0 or not isinstance(mask, np.ndarray) or mask.shape != (height, width):
                    raise ValueError('Mask dimensions must match a nonempty two-dimensional NumPy array')
                if mask.dtype not in (np.dtype(np.uint8), np.dtype(bool)) or int(mask.max()) > 1:
                    raise ValueError('Native nesting requires binary uint8/bool collision masks')
                for key in ('bx', 'by', 'angle'):
                    if not math.isfinite(float(item[key])):
                        raise ValueError(f'Mask {key} must be finite')
                self.indexes[id(item)] = len(self.items)
                self.items.append(item)
                estimate += ((width + 63) // 64) * height * 8 + height * 4 + 160
        workers, budget = _resource_limits(estimate, worker_limit)
        self.estimated_bank = estimate
        self.worker_limit = worker_limit
        self.configured_workers = workers
        self.worker_upgrade_after = time.monotonic() + 2.
        self.budget = budget
        with profile_measure("native_bank_create"):
            self._check(self.lib.nc_create(workers, budget, ct.byref(self.handle)), 'create')
            try:
                for expected, item in enumerate(self.items):
                    # This is a no-copy view for the normal contiguous uint8 bank.
                    # The local reference stays alive through the complete upload.
                    mask = np.ascontiguousarray(item['mask'], dtype=np.uint8)
                    index = ct.c_uint32()
                    self._check(self.lib.nc_add_mask(self.handle, mask.ctypes.data_as(ct.POINTER(ct.c_uint8)),
                                                    mask.size, item['w'], item['h'], ct.byref(index)), 'upload mask')
                    if index.value != expected:
                        raise NativeCoreError('Native mask indices are inconsistent')
            except BaseException:
                self.close()
                raise

    def _check(self, result, operation):
        if result:
            buf = (ct.c_uint8 * 2048)()
            self.lib.nc_last_error(self.handle, buf, len(buf))
            detail = bytes(buf).split(b'\0', 1)[0].decode('utf-8', errors='replace')
            error_type = NativeResourceError if result in (2, 3) else NativeCoreError
            raise error_type(f'Rust nesting {operation} failed ({result}): {detail}')

    def close(self):
        with self._lock:
            if self._packing:
                raise NativeCoreError('Cannot close a native context from its progress callback')
            if self.handle:
                handle, self.handle = self.handle, ct.c_void_p()
                self.lib.nc_destroy(handle)

    def __del__(self):
        self.close()

    def status(self):
        with self._lock:
            if self._packing:
                raise NativeCoreError('Cannot inspect a native context from its progress callback')
            if not self.handle:
                raise NativeCoreError('Native context was closed before its result was read')
            return dict(backend='rust', threads=int(self.lib.nc_worker_count(self.handle)),
                        mask_count=len(self.items), bank_bytes=int(self.lib.nc_memory_used(self.handle)))

    def can_restore_workers(self):
        """Only rebuild a temporary one-worker context after headroom returns."""
        if time.monotonic() < self.worker_upgrade_after:
            return False
        self.worker_upgrade_after = time.monotonic() + 2.
        try:
            workers, _budget = _resource_limits(self.estimated_bank)
        except NativeResourceError:
            return False
        return workers > self.configured_workers

    def pack(self, *args, **kwargs):
        with self._lock:
            if self._packing:
                raise NativeCoreError('Cannot reenter a native context from its progress callback')
            self._packing = True
            try:
                return self._pack(*args, **kwargs)
            finally:
                self._packing = False

    def _get_limits(self, cols, rows, board_w, board_h, margin, res):
        key = (cols, rows, float(board_w), float(board_h), float(margin), float(res))
        cached = self._limits_cache.get(key)
        if cached is not None:
            return cached
        limits = []
        for item in self.items:
            max_x, max_y = cols - item['w'], rows - item['h']
            if 'frame_width' in item:
                fw, fh = item['frame_width'], item['frame_height']
                if not math.isfinite(float(fw)) or not math.isfinite(float(fh)) or fw < 0 or fh < 0:
                    raise ValueError('Rotated frame dimensions must be finite and nonnegative')
                max_x = min(max_x, math.floor((board_w - 2 * margin - fw + 1e-7) / res))
                max_y = min(max_y, math.floor((board_h - 2 * margin - fh + 1e-7) / res))
            limits.append(_Limit(max(-1, max_x), max(-1, max_y)))
        c_limits = (_Limit * len(limits))(*limits)
        pair = (limits, c_limits)
        if len(self._limits_cache) >= 16:
            self._limits_cache.clear()
        self._limits_cache[key] = pair
        return pair

    def _get_variants(self, bank, source_id, allowed_angles):
        ang_key = None if allowed_angles is None else tuple(sorted({round(float(a) % 360., 4) for a in allowed_angles}))
        key = (source_id, ang_key)
        cached = self._variants_cache.get(key)
        if cached is not None:
            return cached
        variants = [self.indexes[id(item)] for item in filter_variants(bank[source_id], allowed_angles)]
        pair = (variants, set(variants))
        self._variants_cache[key] = pair
        return pair

    def _prepare_trial(self, srcs, bank, remaining, board_w, board_h, gap, margin, res, seed,
                       mode='top', order_mode='small', lookahead=1, initial_occupancy=None,
                       allowed_angles=None):
        grid_origin, cols, rows = collision_grid(srcs, board_w, board_h, gap, margin, res)
        initial_occupancy = validated_occupancy(initial_occupancy, rows, cols)
        if cols == 0 or rows == 0:
            return None
        lookahead = max(1, _integer(lookahead, 'Lookahead'))
        source_ids = [_integer(s['i'], 'Source index', len(remaining) - 1) for s in srcs]
        if len(source_ids) != len(set(source_ids)):
            raise ValueError('Source indices must be unique')
        quantities = []
        for i in source_ids:
            value = operator.index(remaining[i])
            if value < 0:
                raise ValueError('Remaining quantities must be nonnegative')
            if value > _U64:
                raise NativeCoreError('Quantity exceeds the native integer range')
            quantities.append(value)
        if sum(quantities) > _U64:
            raise NativeCoreError('Total quantity exceeds the native integer range')
        rng = random.Random(seed)
        order = list(range(len(srcs)))
        if order_mode == 'small':
            order.sort(key=lambda j: srcs[j]['area'])
        elif order_mode == 'large':
            order.sort(key=lambda j: -srcs[j]['area'])
        elif order_mode == 'random':
            rng.shuffle(order)
        elif order_mode == 'balanced':
            order.sort(key=lambda j: -remaining[srcs[j]['i']])
        elif order_mode == 'input':
            pass
        else:
            order.sort(key=lambda j: srcs[j]['area'] * (.7 + .6 * rng.random()))
        weight = .002 + rng.random() * .014
        sources, indexes, allowed = [], [], []
        for i in source_ids:
            variants, allowed_set = self._get_variants(bank, i, allowed_angles)
            sources.append(_Source(len(indexes), len(variants)))
            indexes.extend(variants)
            allowed.append(allowed_set)
        limits, c_limits = self._get_limits(cols, rows, board_w, board_h, margin, res)
        config = _Config(cols, rows, lookahead, 0, weight, .65 if mode == 'bl' else (1. if mode == 'top' else .35))
        c_sources = (_Source * len(sources))(*sources)
        c_indexes = (ct.c_uint32 * len(indexes))(*indexes)
        c_order = (ct.c_uint32 * len(order))(*order)
        c_quantities = (ct.c_uint64 * len(quantities))(*quantities)
        occ_arr = None if initial_occupancy is None else np.ascontiguousarray(initial_occupancy, dtype=np.uint8)
        return dict(
            grid_origin=grid_origin, res=res, source_ids=source_ids, quantities=quantities,
            sources=sources, allowed=allowed, limits=limits, config=config,
            c_sources=c_sources, c_indexes=c_indexes, c_limits=c_limits,
            c_order=c_order, c_quantities=c_quantities, occ_arr=occ_arr,
            lookahead=lookahead, seeded=occ_arr is not None,
        )

    def _unpack_placements(self, raw, prep, remaining):
        placed = []
        used = [0] * len(prep['source_ids'])
        allowed = prep['allowed']
        limits = prep['limits']
        source_ids = prep['source_ids']
        grid_origin = prep['grid_origin']
        res = prep['res']
        for entry in raw:
            j, m = entry.source_index, entry.mask_index
            if j >= len(source_ids) or m not in allowed[j]:
                raise NativeCoreError('Native placement references an invalid source/mask')
            item, limit = self.items[m], limits[m]
            if entry.x > limit.max_x or entry.y > limit.max_y:
                raise NativeCoreError('Native placement exceeds its sheet/frame bounds')
            placed.append(dict(i=source_ids[j], angle=item['angle'],
                               tx=grid_origin + entry.x * res - item['bx'],
                               ty=grid_origin + entry.y * res - item['by']))
            used[j] += 1
        quantities = prep['quantities']
        c_quantities = prep['c_quantities']
        if any(quantities[j] - used[j] != c_quantities[j] for j in range(len(source_ids))):
            raise NativeCoreError('Native placement quantities are inconsistent')
        for j, i in enumerate(source_ids):
            remaining[i] = int(c_quantities[j])
        return placed

    def _pack(self, srcs, bank, remaining, board_w, board_h, gap, margin, res, seed,
             mode='top', order_mode='small', lookahead=1, progress=None, initial_occupancy=None,
             allowed_angles=None):
        t_pack_start = time.perf_counter()
        if self.signature != _bank_signature(bank):
            raise NativeCoreError('Mask bank changed after native upload; recreate its job context')
        seeded_function = getattr(self.lib, 'nc_pack_seeded', None)
        if initial_occupancy is not None and seeded_function is None:
            raise NativeCoreError('Native nesting library lacks seeded occupancy support; keeping fixed pieces in Python')
        prep = self._prepare_trial(
            srcs, bank, remaining, board_w, board_h, gap, margin, res, seed,
            mode, order_mode, lookahead, initial_occupancy, allowed_angles)
        if prep is None:
            return []
        callback_errors = []
        untouched = sum(remaining) - sum(prep['quantities'])

        def report(count, left, _user):
            if not callback_errors:
                try:
                    progress(count, left + untouched)
                except BaseException as exc:
                    callback_errors.append(exc)

        callback = _Progress(report) if progress else _Progress()
        pack_args = (
            self.handle, ct.byref(prep['config']),
            prep['c_sources'], len(prep['sources']),
            prep['c_indexes'], len(prep['c_indexes']),
            prep['c_limits'], len(prep['limits']),
            prep['c_order'], len(prep['c_order']),
            prep['c_quantities'], len(prep['quantities']),
        )
        t_native_start = time.perf_counter()
        if prep['occ_arr'] is None:
            result = self.lib.nc_pack(*pack_args, callback, None)
        else:
            occ = prep['occ_arr']
            result = seeded_function(*pack_args, occ.ctypes.data_as(ct.POINTER(ct.c_uint8)),
                                     occ.size, callback, None)
        t_native_elapsed = time.perf_counter() - t_native_start
        if callback_errors:
            raise _CallbackFailure(callback_errors[0])
        self._check(result, 'pack')
        count = self.lib.nc_placement_count(self.handle)
        if count > sum(prep['quantities']) or count * ct.sizeof(_Placement) > self.budget:
            raise NativeCoreError('Native placement count exceeds its valid bounds')
        raw = (_Placement * count)()
        self._check(self.lib.nc_copy_placements(self.handle, raw, count), 'copy placements')
        placed = self._unpack_placements(raw, prep, remaining)
        prof = get_profiler()
        if prof is not None:
            max_angles = max((s.mask_count for s in prep['sources']), default=0)
            prof.record_pack(
                backend='rust',
                total_seconds=time.perf_counter() - t_pack_start,
                native_seconds=t_native_elapsed,
                max_angles=max_angles,
                lookahead=prep['lookahead'],
                seeded=prep['seeded'],
                placed_count=len(placed),
            )
        return placed

    def pack_batch(self, bank, specs):
        with self._lock:
            if self._packing:
                raise NativeCoreError('Cannot reenter a native context from its progress callback')
            self._packing = True
            try:
                return self._pack_batch(bank, specs)
            finally:
                self._packing = False

    def _pack_batch(self, bank, specs):
        t_batch_start = time.perf_counter()
        if self.signature != _bank_signature(bank):
            raise NativeCoreError('Mask bank changed after native upload; recreate its job context')
        batch_fn = getattr(self.lib, 'nc_pack_batch', None)
        if batch_fn is None:
            raise NativeCoreError('Native nesting library lacks nc_pack_batch support')
        preps = []
        active_indices = []
        c_trials_list = []
        for idx, spec in enumerate(specs):
            rem = spec['remaining']
            prep = self._prepare_trial(
                spec['srcs'], bank, rem, spec['board_w'], spec['board_h'],
                spec['gap'], spec['margin'], spec['res'], spec['seed'],
                spec.get('mode', 'top'), spec.get('order_mode', 'small'),
                spec.get('lookahead', 1), spec.get('initial_occupancy'),
                spec.get('allowed_angles'),
            )
            preps.append(prep)
            if prep is not None:
                occ = prep['occ_arr']
                occ_ptr = ct.POINTER(ct.c_uint8)() if occ is None else occ.ctypes.data_as(ct.POINTER(ct.c_uint8))
                occ_len = 0 if occ is None else occ.size
                c_trials_list.append(_BatchTrial(
                    prep['config'],
                    prep['c_sources'], len(prep['sources']),
                    prep['c_indexes'], len(prep['c_indexes']),
                    prep['c_limits'], len(prep['limits']),
                    prep['c_order'], len(prep['c_order']),
                    prep['c_quantities'], len(prep['quantities']),
                    occ_ptr, occ_len,
                ))
                active_indices.append(idx)
        results = [([], list(spec['remaining'])) for spec in specs]
        if not c_trials_list:
            return results
        c_trials = (_BatchTrial * len(c_trials_list))(*c_trials_list)
        t_native_start = time.perf_counter()
        rc = batch_fn(self.handle, c_trials, len(c_trials_list))
        t_native_elapsed = time.perf_counter() - t_native_start
        self._check(rc, 'pack_batch')
        for b_idx, orig_idx in enumerate(active_indices):
            prep = preps[orig_idx]
            rem = list(specs[orig_idx]['remaining'])
            count = self.lib.nc_batch_placement_count(self.handle, b_idx)
            raw = (_Placement * count)()
            self._check(self.lib.nc_copy_batch_placements(self.handle, b_idx, raw, count), 'copy batch placements')
            placed = self._unpack_placements(raw, prep, rem)
            results[orig_idx] = (placed, rem)
        prof = get_profiler()
        if prof is not None and active_indices:
            total_elapsed = time.perf_counter() - t_batch_start
            n_act = len(active_indices)
            per_total = total_elapsed / n_act
            per_native = t_native_elapsed / n_act
            for orig_idx in active_indices:
                prep = preps[orig_idx]
                max_angles = max((s.mask_count for s in prep['sources']), default=0)
                prof.record_pack(
                    backend='rust',
                    total_seconds=per_total,
                    native_seconds=per_native,
                    max_angles=max_angles,
                    lookahead=prep['lookahead'],
                    seeded=prep['seeded'],
                    placed_count=len(results[orig_idx][0]),
                )
        return results


def dispatch(python_impl, srcs, bank, remaining, board_w, board_h, gap, margin, res, seed,
             mode='top', order_mode='small', lookahead=1, progress=None, initial_occupancy=None,
             allowed_angles=None):
    """Run a complete sheet atomically, recovering Rust after temporary pressure."""
    requested = os.environ.get('PRINTFLOW_NESTING_CORE', 'auto').strip().lower()
    if requested not in ('auto', 'rust', 'python'):
        raise ValueError('PRINTFLOW_NESTING_CORE must be auto, rust, or python')
    persistent = isinstance(bank, MaskBank)
    status = dict(requested=requested, backend='python', current_backend='python', threads=1,
                  reason=None, mask_count=0, bank_bytes=0)
    args = (srcs, bank, remaining, board_w, board_h, gap, margin, res, seed,
            mode, order_mode, lookahead, progress, initial_occupancy)
    extra = {} if allowed_angles is None else dict(allowed_angles=allowed_angles)
    if requested == 'python':
        placed = python_impl(*args, **extra)
        _record_status(bank, status)
        return placed
    initial_remaining = list(remaining)
    library_path = _library_path()
    recovered = bool(getattr(bank, '_native_recovered', False))

    def attempt(worker_limit=None):
        # Return only scalar failure details. Leaving this frame releases the
        # exception traceback and its buffers before the retry/fallback starts.
        context = None
        try:
            context = getattr(bank, '_native_context', None) if persistent else None
            if (context is not None and worker_limit is None
                    and isinstance(context, _NativeBank) and context.handle
                    and context.can_restore_workers()):
                bank.close()
                context = None
            if context is None:
                context = _NativeBank(bank, worker_limit=worker_limit)
                if persistent:
                    bank._native_context = context
            if persistent:
                active = dict(status, backend='rust', current_backend='rust', reason=None,
                              resource_recovery=False, recovered=recovered)
                # Existing test doubles need only pack/close. Real contexts
                # expose their worker count before invoking any progress hook.
                if isinstance(context, _NativeBank) and context.handle:
                    active.update(context.status())
                bank._native_status = active
            placed = context.pack(*args, **extra)
            status.update(context.status(), current_backend='rust', reason=None,
                          resource_recovery=False, recovered=recovered)
            if persistent:
                bank._native_recovered = recovered
                if hasattr(bank, '_native_resource_failure'):
                    del bank._native_resource_failure
            _record_status(bank, status)
            return placed, None
        except _CallbackFailure as exc:
            remaining[:] = initial_remaining
            raise exc.error
        except (NativeCoreError, MemoryError) as exc:
            remaining[:] = initial_remaining
            if persistent:
                bank.close()
            if requested == 'rust' and isinstance(exc, RustUnavailable):
                raise
            return None, (isinstance(exc, (NativeResourceError, MemoryError)),
                          isinstance(exc, RustUnavailable), str(exc) or type(exc).__name__,
                          getattr(exc, 'minimum_available', 260 * _MIB))
        finally:
            if not persistent and context is not None:
                context.close()

    def recovery_ready(retry):
        # Hysteresis and a short probe interval prevent repeated upload attempts
        # when the machine is hovering at the memory reserve boundary.
        return time.monotonic() >= retry[3] and _available_memory() >= retry[2] + 16 * _MIB

    def remember_failure(failure, pending_retry=None):
        resource, unavailable, reason, minimum = failure
        status.update(backend='python', current_backend='python', threads=1, reason=reason,
                      resource_recovery=resource)
        retry = pending_retry or (library_path, reason, minimum, time.monotonic() + 1.)
        if persistent:
            bank._native_status = dict(status)
            if resource:
                bank._native_resource_failure = retry
            else:
                # Missing/invalid native capabilities retain the existing
                # job-wide fallback, without retaining any exception object.
                bank._native_failure = (library_path, unavailable, reason)
        if not getattr(bank, '_native_warning_emitted', False):
            print('PRINTFLOW_NESTING_CORE ' + json.dumps(status, ensure_ascii=True), file=sys.stderr, flush=True)
            if persistent:
                bank._native_warning_emitted = True
        return retry

    previous_failure = getattr(bank, '_native_failure', None)
    previous_resource = getattr(bank, '_native_resource_failure', None)
    pending_retry = None
    if previous_failure is not None and previous_failure[0] == library_path:
        if requested == 'rust' and previous_failure[1]:
            raise RustUnavailable(previous_failure[2])
        failure = (False, previous_failure[1], previous_failure[2], 0)
    elif (previous_resource is not None and previous_resource[0] == library_path
          and not recovery_ready(previous_resource)):
        failure = (True, False, previous_resource[1], previous_resource[2])
        pending_retry = previous_resource
    else:
        recovered |= previous_resource is not None and previous_resource[0] == library_path
        placed, failure = attempt()
        if failure is None:
            return placed
        if failure[0]:
            # A fresh, single-worker context can recover from native allocation
            # pressure without changing the grid, angles, or search candidates.
            recovered = True
            placed, failure = attempt(worker_limit=1)
            if failure is None:
                return placed
    retry = remember_failure(failure, pending_retry)

    if not failure[0]:
        placed = python_impl(*args, **extra)
        _record_status(bank, status)
        return placed

    next_probe = retry[3]
    allow_recovery = True
    def recovery_progress(count, left):
        nonlocal next_probe
        if progress:
            try:
                progress(count, left)
            except BaseException as exc:
                raise _CallbackFailure(exc)
        now = time.monotonic()
        if allow_recovery and now >= next_probe:
            next_probe = now + 1.
            if _available_memory() >= retry[2] + 16 * _MIB:
                raise _RetryNative()

    fallback_args = (*args[:12], recovery_progress, initial_occupancy)
    interrupted = False
    try:
        placed = python_impl(*fallback_args, **extra)
    except _CallbackFailure as exc:
        remaining[:] = initial_remaining
        raise exc.error
    except _RetryNative:
        # Finish unwinding the discarded Python board (and its occupancy)
        # before allocating a native context. No partial QT result is committed.
        interrupted = True
    if interrupted:
        remaining[:] = initial_remaining
        recovered = True
        placed, failure = attempt()
        if failure is not None:
            remember_failure(failure)
            # Bound recovery work to one mid-board restart. If native allocation
            # still fails, finish this Python board and retry on a later board.
            allow_recovery = False
            try:
                placed = python_impl(*fallback_args, **extra)
            except _CallbackFailure as exc:
                remaining[:] = initial_remaining
                raise exc.error
        else:
            return placed
    _record_status(bank, status)
    return placed


def dispatch_batch(python_impl, bank, specs):
    """Run multiple independent single-board trials in parallel in Rust when available.

    Each spec is a dict with keys: srcs, remaining, board_w, board_h, gap, margin,
    res, seed, mode, order_mode, lookahead, and optional initial_occupancy,
    allowed_angles, columns (bool: transpose board and rotate placements back).
    Returns a list of ``(placed, next_remaining)`` in exact input order.
    """
    if not specs:
        return []
    requested = os.environ.get('PRINTFLOW_NESTING_CORE', 'auto').strip().lower()
    use_native = (
        len(specs) > 1
        and requested != 'python'
        and isinstance(bank, MaskBank)
        and getattr(bank, '_native_failure', None) is None
        and getattr(bank, '_native_resource_failure', None) is None
    )
    if use_native:
        native_specs = []
        for spec in specs:
            if spec.get('columns'):
                ang = spec.get('allowed_angles')
                t_ang = None if ang is None else tuple((float(a) - 90.0) % 360.0 for a in ang)
                native_specs.append(dict(
                    spec,
                    board_w=spec['board_h'],
                    board_h=spec['board_w'],
                    allowed_angles=t_ang,
                ))
            else:
                native_specs.append(spec)
        try:
            context = getattr(bank, '_native_context', None)
            if context is None:
                context = _NativeBank(bank)
                bank._native_context = context
            if getattr(context.lib, 'nc_pack_batch', None) is not None:
                raw_results = context.pack_batch(bank, native_specs)
                out = []
                for spec, (placed, rem) in zip(specs, raw_results):
                    if spec.get('columns'):
                        bw = spec['board_w']
                        placed = [dict(p, angle=(p['angle'] + 90) % 360,
                                       tx=bw - p['ty'], ty=p['tx']) for p in placed]
                    out.append((placed, rem))
                status = dict(requested=requested, backend='rust', current_backend='rust',
                              reason=None, resource_recovery=False,
                              recovered=bool(getattr(bank, '_native_recovered', False)))
                status.update(context.status())
                _record_status(bank, status)
                return out
        except (NativeCoreError, MemoryError):
            pass
    # Seamless serial fallback preserving exact semantics.
    out = []
    for spec in specs:
        rem = list(spec['remaining'])
        extra = {} if spec.get('allowed_angles') is None else dict(allowed_angles=spec['allowed_angles'])
        if spec.get('columns'):
            ang = spec.get('allowed_angles')
            t_extra = {} if ang is None else dict(allowed_angles=tuple((float(a) - 90.0) % 360.0 for a in ang))
            placed = dispatch(
                python_impl, spec['srcs'], bank, rem,
                spec['board_h'], spec['board_w'], spec['gap'], spec['margin'],
                spec['res'], spec['seed'], spec.get('mode', 'top'),
                spec.get('order_mode', 'small'), spec.get('lookahead', 1),
                None, spec.get('initial_occupancy'), **t_extra)
            bw = spec['board_w']
            placed = [dict(p, angle=(p['angle'] + 90) % 360,
                           tx=bw - p['ty'], ty=p['tx']) for p in placed]
        else:
            placed = dispatch(
                python_impl, spec['srcs'], bank, rem,
                spec['board_w'], spec['board_h'], spec['gap'], spec['margin'],
                spec['res'], spec['seed'], spec.get('mode', 'top'),
                spec.get('order_mode', 'small'), spec.get('lookahead', 1),
                None, spec.get('initial_occupancy'), **extra)
        out.append((placed, rem))
    return out


def _source_poly_cache(src):
    cached = src.get('_nc_geom')
    if cached is not None:
        return cached
    poly = src.get('poly')
    if poly is None or not hasattr(poly, 'exterior'):
        return None
    pts = np.asarray(poly.exterior.coords, dtype=np.float64)
    if len(pts) >= 4 and np.allclose(pts[0], pts[-1], atol=1e-12):
        pts = pts[:-1]
    if len(pts) < 3:
        return None
    coords = np.ascontiguousarray(pts[:, :2].reshape(-1), dtype=np.float64)
    frame = src.get('frame')
    if frame is not None:
        fb = frame.bounds
        fvals = (float(fb[0]), float(fb[1]), float(fb[2]), float(fb[3]))
    else:
        fvals = (float('nan'), 0.0, 0.0, 0.0)
    cached = (coords, len(pts), fvals)
    src['_nc_geom'] = cached
    return cached


def _pack_board_geometry(srcs, placed):
    local_map = {}
    coord_parts = []
    offsets = [0]
    frame_vals = []
    p_src = np.empty(len(placed), dtype=np.uint32)
    p_ang = np.empty(len(placed), dtype=np.float64)
    p_tx = np.empty(len(placed), dtype=np.float64)
    p_ty = np.empty(len(placed), dtype=np.float64)
    for k, p in enumerate(placed):
        si = p['i']
        li = local_map.get(si)
        if li is None:
            geom = _source_poly_cache(srcs[si])
            if geom is None:
                return None
            coords, vcount, fvals = geom
            li = len(local_map)
            local_map[si] = li
            coord_parts.append(coords)
            offsets.append(offsets[-1] + vcount)
            frame_vals.extend(fvals)
        p_src[k] = li
        p_ang[k] = float(p['angle'])
        p_tx[k] = float(p['tx'])
        p_ty[k] = float(p['ty'])
    src_coords = np.ascontiguousarray(np.concatenate(coord_parts), dtype=np.float64)
    src_offsets = np.ascontiguousarray(offsets, dtype=np.uint32)
    src_frames = np.ascontiguousarray(frame_vals, dtype=np.float64)
    return src_coords, src_offsets, len(local_map), src_frames, p_src, p_ang, p_tx, p_ty


def native_compact_board(srcs, placed, board_w, board_h, gap, margin=0.0, passes=2):
    """Run exact continuous compaction in the Rust core; return None to fall back to Python."""
    if os.environ.get('PRINTFLOW_NESTING_CORE', 'auto').strip().lower() == 'python':
        return None
    if len(placed) < 2 or passes <= 0:
        return placed, 0.0
    try:
        lib = _load_library(_library_path())
    except RustUnavailable:
        return None
    fn = getattr(lib, 'nc_compact_board', None)
    if fn is None:
        return None
    packed = _pack_board_geometry(srcs, placed)
    if packed is None:
        return None
    src_coords, src_offsets, src_count, src_frames, p_src, p_ang, p_tx, p_ty = packed
    moved = ct.c_double(0.0)
    rc = fn(
        src_coords.ctypes.data_as(ct.POINTER(ct.c_double)), src_coords.size,
        src_offsets.ctypes.data_as(ct.POINTER(ct.c_uint32)), src_count,
        src_frames.ctypes.data_as(ct.POINTER(ct.c_double)),
        p_src.ctypes.data_as(ct.POINTER(ct.c_uint32)),
        p_ang.ctypes.data_as(ct.POINTER(ct.c_double)),
        p_tx.ctypes.data_as(ct.POINTER(ct.c_double)),
        p_ty.ctypes.data_as(ct.POINTER(ct.c_double)),
        len(placed),
        float(board_w), float(board_h), float(gap), float(margin), int(passes),
        ct.byref(moved),
    )
    if rc != 0:
        return None
    if moved.value < 0.1:
        return placed, 0.0
    items = [dict(p, tx=float(p_tx[k]), ty=float(p_ty[k])) for k, p in enumerate(placed)]
    return items, float(moved.value)


def native_validate_board(srcs, board, board_w, board_h, gap, margin=0.0):
    """Exact Rust bounds & spacing check for gap > 0; returns True/False or None to fall back."""
    if os.environ.get('PRINTFLOW_NESTING_CORE', 'auto').strip().lower() == 'python':
        return None
    if gap <= 1e-5:
        return None
    if not board:
        return True
    try:
        lib = _load_library(_library_path())
    except RustUnavailable:
        return None
    fn = getattr(lib, 'nc_validate_board', None)
    if fn is None:
        return None
    packed = _pack_board_geometry(srcs, board)
    if packed is None:
        return None
    src_coords, src_offsets, src_count, src_frames, p_src, p_ang, p_tx, p_ty = packed
    valid = ct.c_uint32(0)
    rc = fn(
        src_coords.ctypes.data_as(ct.POINTER(ct.c_double)), src_coords.size,
        src_offsets.ctypes.data_as(ct.POINTER(ct.c_uint32)), src_count,
        src_frames.ctypes.data_as(ct.POINTER(ct.c_double)),
        p_src.ctypes.data_as(ct.POINTER(ct.c_uint32)),
        p_ang.ctypes.data_as(ct.POINTER(ct.c_double)),
        p_tx.ctypes.data_as(ct.POINTER(ct.c_double)),
        p_ty.ctypes.data_as(ct.POINTER(ct.c_double)),
        len(board),
        float(board_w), float(board_h), float(gap), float(margin),
        ct.byref(valid),
    )
    if rc != 0:
        return None
    return valid.value == 1
