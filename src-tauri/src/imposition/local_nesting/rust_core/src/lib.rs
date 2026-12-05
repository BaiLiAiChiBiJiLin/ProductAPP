//! Dependency-free, deterministic raster nesting behind a small C ABI.
use std::alloc::{alloc, Layout};
use std::cell::RefCell;
use std::ffi::c_void;
use std::mem::{align_of, size_of};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::ptr;
use std::slice;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread::JoinHandle;

const DEFAULT_BUDGET: usize = 128 * 1024 * 1024;
const ERROR_BYTES: usize = 256;
const THREAD_STACK: usize = 256 * 1024;
const MIB: usize = 1024 * 1024;
const PROCESS_RESERVE: usize = 256 * MIB;
const WORKER_HEADROOM: usize = 32 * MIB;
type Result<T> = std::result::Result<T, Error>;

#[derive(Clone, Copy, Debug)]
struct Error(i32, &'static str);
const INVALID: Error = Error(1, "Invalid argument, dimensions, index, or array length");
const BUDGET: Error = Error(2, "Native nesting memory budget exceeded");
const ALLOCATION: Error = Error(3, "Native nesting allocation failed");
const PANIC: Error = Error(4, "Caught panic in native nesting core");

thread_local! {
    static LAST_ERROR: RefCell<[u8; ERROR_BYTES]> = const { RefCell::new([0; ERROR_BYTES]) };
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
pub struct NcSource {
    pub first_mask: u32,
    pub mask_count: u32,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
pub struct NcLimit {
    pub max_x: i32,
    pub max_y: i32,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct NcPackConfig {
    pub cols: u32,
    pub rows: u32,
    pub lookahead: u32,
    pub reserved: u32,
    pub weight: f64,
    pub height_weight: f64,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct NcPlacement {
    pub source_index: u32,
    pub mask_index: u32,
    pub x: u32,
    pub y: u32,
}

pub type NcProgress = Option<extern "C" fn(u64, u64, *mut c_void)>;

#[repr(C)]
#[derive(Clone, Copy)]
pub struct NcBatchTrial {
    pub config: NcPackConfig,
    pub sources: *const NcSource,
    pub source_count: usize,
    pub mask_indexes: *const u32,
    pub mask_index_count: usize,
    pub limits: *const NcLimit,
    pub limit_count: usize,
    pub order: *const u32,
    pub order_count: usize,
    pub quantities: *mut u64,
    pub quantity_count: usize,
    pub initial_occupancy: *const u8,
    pub occupancy_len: usize,
}

#[derive(Clone, Copy)]
struct MaskRowRun {
    row: u32,
    extra_start: u32,
    extra_len: u16,
    min_col: u16,
    first_j: u16,
    first_word: u64,
}

#[derive(Clone, Copy)]
struct MaskNonZeroWord {
    j: u16,
    word: u64,
}

struct Mask {
    width: usize,
    height: usize,
    stride: usize,
    words: Vec<u64>,
    active_rows: Vec<u32>,
    row_runs: Vec<MaskRowRun>,
    nz_words: Vec<MaskNonZeroWord>,
}

impl Mask {
    /// Breadth-first binary subdivision order (Van der Corput style):
    /// probes 1/2, 1/4, 3/4, 1/8, 3/8, 5/8, 7/8... so any obstacle anywhere
    /// across the piece height is hit in O(log H) checks instead of O(H).
    fn order_active_rows(rows: &mut Vec<u32>) {
        let n = rows.len();
        if n <= 2 {
            return;
        }
        let sorted = rows.clone();
        rows.clear();
        let mut queue = std::collections::VecDeque::with_capacity(n);
        queue.push_back((0usize, n));
        while let Some((lo, hi)) = queue.pop_front() {
            if lo >= hi {
                continue;
            }
            let mid = lo + (hi - lo) / 2;
            rows.push(sorted[mid]);
            if lo < mid {
                queue.push_back((lo, mid));
            }
            if mid + 1 < hi {
                queue.push_back((mid + 1, hi));
            }
        }
    }

    fn build_runs(
        stride: usize,
        words: &[u64],
        active_rows: &[u32],
    ) -> Result<(Vec<MaskRowRun>, Vec<MaskNonZeroWord>)> {
        let mut row_runs = Vec::new();
        row_runs
            .try_reserve_exact(active_rows.len())
            .map_err(|_| ALLOCATION)?;
        let mut extra_count = 0usize;
        for &row in active_rows {
            let base = row as usize * stride;
            let mut row_nz = 0usize;
            for j in 0..stride {
                if words[base + j] != 0 {
                    row_nz += 1;
                }
            }
            if row_nz > 1 {
                extra_count += row_nz - 1;
            }
        }
        let mut nz_words = Vec::new();
        nz_words
            .try_reserve_exact(extra_count)
            .map_err(|_| ALLOCATION)?;
        for &row in active_rows {
            let base = row as usize * stride;
            let mut first: Option<(u16, u64, u16)> = None;
            let extra_start = nz_words.len() as u32;
            for j in 0..stride {
                let w = words[base + j];
                if w != 0 {
                    if first.is_none() {
                        let col = j * 64 + w.trailing_zeros() as usize;
                        first = Some((j as u16, w, col.min(u16::MAX as usize) as u16));
                    } else {
                        nz_words.push(MaskNonZeroWord {
                            j: j as u16,
                            word: w,
                        });
                    }
                }
            }
            if let Some((first_j, first_word, min_col)) = first {
                let extra_len = (nz_words.len() as u32 - extra_start) as u16;
                row_runs.push(MaskRowRun {
                    row,
                    extra_start,
                    extra_len,
                    min_col,
                    first_j,
                    first_word,
                });
            }
        }
        Ok((row_runs, nz_words))
    }
}

pub struct NcContext {
    masks: Vec<Mask>,
    placements: Vec<NcPlacement>,
    batch_placements: Vec<Vec<NcPlacement>>,
    budget: usize,
    requested_workers: usize,
    effective_workers: usize,
    pool: Option<WorkerPool>,
    error: [u8; ERROR_BYTES],
}

impl NcContext {
    fn retained_bytes(&self) -> usize {
        size_of::<Self>()
            + self.masks.capacity() * size_of::<Mask>()
            + self.placements.capacity() * size_of::<NcPlacement>()
            + self
                .masks
                .iter()
                .map(|m| {
                    m.words.capacity() * 8
                        + m.active_rows.capacity() * 4
                        + m.row_runs.capacity() * size_of::<MaskRowRun>()
                        + m.nz_words.capacity() * size_of::<MaskNonZeroWord>()
                })
                .sum::<usize>()
    }
}

fn set_error(buffer: &mut [u8; ERROR_BYTES], message: &str) {
    buffer.fill(0);
    let count = message.len().min(ERROR_BYTES - 1);
    buffer[..count].copy_from_slice(&message.as_bytes()[..count]);
}

fn finish(ctx: Option<&mut NcContext>, result: Result<()>) -> i32 {
    let (code, message) = match result {
        Ok(()) => (0, ""),
        Err(Error(code, message)) => (code, message),
    };
    match ctx {
        Some(ctx) => set_error(&mut ctx.error, message),
        None => LAST_ERROR.with(|error| set_error(&mut error.borrow_mut(), message)),
    }
    code
}

fn checked_bytes(count: usize, item_bytes: usize) -> Result<usize> {
    count
        .checked_mul(item_bytes)
        .filter(|n| *n <= isize::MAX as usize)
        .ok_or(INVALID)
}

fn guard(used: usize, extra: usize, budget: usize) -> Result<()> {
    if used.checked_add(extra).is_some_and(|total| total <= budget) {
        Ok(())
    } else {
        Err(BUDGET)
    }
}

fn zeros<T: Clone + Default>(count: usize) -> Result<Vec<T>> {
    checked_bytes(count, size_of::<T>())?;
    let mut values = Vec::new();
    values.try_reserve_exact(count).map_err(|_| ALLOCATION)?;
    values.resize(count, T::default());
    Ok(values)
}

unsafe fn input_slice<'a, T>(data: *const T, length: usize) -> Result<&'a [T]> {
    checked_bytes(length, size_of::<T>())?;
    if length == 0 {
        return Ok(&[]);
    }
    if data.is_null() || (data as usize) % align_of::<T>() != 0 {
        return Err(INVALID);
    }
    Ok(slice::from_raw_parts(data, length))
}

unsafe fn context<'a>(ctx: *mut NcContext) -> Result<&'a mut NcContext> {
    if ctx.is_null() || (ctx as usize) % align_of::<NcContext>() != 0 {
        Err(INVALID)
    } else {
        Ok(&mut *ctx)
    }
}

fn available_cpu_count() -> usize {
    std::thread::available_parallelism().map_or(1, |count| count.get())
}

fn cpu_workers(requested: usize, available_cpus: usize) -> usize {
    let available_cpus = available_cpus.max(1);
    if requested == 0 {
        available_cpus
    } else {
        requested.min(available_cpus)
    }
}

fn limited_workers(
    requested: usize,
    available_cpus: usize,
    available_bytes: Option<usize>,
) -> usize {
    let requested = cpu_workers(requested, available_cpus);
    let Some(available) = available_bytes.filter(|bytes| *bytes >= 768 * MIB) else {
        return 1;
    };
    requested.min(((available - PROCESS_RESERVE) / WORKER_HEADROOM).max(1))
}

#[cfg(windows)]
fn available_memory() -> Option<usize> {
    #[repr(C)]
    struct MemoryStatus {
        length: u32,
        load: u32,
        total_phys: u64,
        avail_phys: u64,
        total_page_file: u64,
        avail_page_file: u64,
        total_virtual: u64,
        avail_virtual: u64,
        avail_extended_virtual: u64,
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GlobalMemoryStatusEx(status: *mut MemoryStatus) -> i32;
    }
    let mut status = MemoryStatus {
        length: size_of::<MemoryStatus>() as u32,
        load: 0,
        total_phys: 0,
        avail_phys: 0,
        total_page_file: 0,
        avail_page_file: 0,
        total_virtual: 0,
        avail_virtual: 0,
        avail_extended_virtual: 0,
    };
    (unsafe { GlobalMemoryStatusEx(&mut status) } != 0)
        .then(|| usize::try_from(status.avail_phys.min(status.avail_page_file)).ok())
        .flatten()
}

#[cfg(target_os = "linux")]
fn available_memory() -> Option<usize> {
    let info = std::fs::read_to_string("/proc/meminfo").ok()?;
    let line = info
        .lines()
        .find(|line| line.starts_with("MemAvailable:"))?;
    line.split_whitespace()
        .nth(1)?
        .parse::<usize>()
        .ok()?
        .checked_mul(1024)
}

#[cfg(not(any(windows, target_os = "linux")))]
fn available_memory() -> Option<usize> {
    None
}

fn memory_workers(requested: usize) -> usize {
    // Check on each sheet as process affinity and physical/commit headroom may change.
    limited_workers(requested, available_cpu_count(), available_memory())
}

#[no_mangle]
pub extern "C" fn nc_abi_version() -> u32 {
    1
}

#[no_mangle]
pub unsafe extern "C" fn nc_create(workers: u32, max_bytes: u64, out: *mut *mut NcContext) -> i32 {
    let result = catch_unwind(AssertUnwindSafe(|| {
        if out.is_null() || (out as usize) % align_of::<*mut NcContext>() != 0 {
            return Err(INVALID);
        }
        *out = ptr::null_mut();
        let requested_workers = cpu_workers(workers as usize, available_cpu_count());
        let budget = if max_bytes == 0 {
            DEFAULT_BUDGET
        } else {
            usize::try_from(max_bytes).map_err(|_| INVALID)?
        };
        guard(0, size_of::<NcContext>(), budget)?;
        let storage = alloc(Layout::new::<NcContext>()) as *mut NcContext;
        if storage.is_null() {
            return Err(ALLOCATION);
        }
        storage.write(NcContext {
            masks: Vec::new(),
            placements: Vec::new(),
            batch_placements: Vec::new(),
            budget,
            requested_workers,
            effective_workers: memory_workers(requested_workers),
            pool: None,
            error: [0; ERROR_BYTES],
        });
        *out = storage;
        Ok(())
    }))
    .unwrap_or(Err(PANIC));
    finish(None, result)
}

#[no_mangle]
pub unsafe extern "C" fn nc_add_mask(
    ctx: *mut NcContext,
    data: *const u8,
    data_len: usize,
    width: u32,
    height: u32,
    out_index: *mut u32,
) -> i32 {
    let ctx = match context(ctx) {
        Ok(ctx) => ctx,
        Err(error) => return finish(None, Err(error)),
    };
    let result = catch_unwind(AssertUnwindSafe(|| {
        if width == 0
            || height == 0
            || out_index.is_null()
            || (out_index as usize) % align_of::<u32>() != 0
        {
            return Err(INVALID);
        }
        if ctx.masks.len() >= u32::MAX as usize {
            return Err(INVALID);
        }
        let width = width as usize;
        let height = height as usize;
        if checked_bytes(width, height)? != data_len {
            return Err(INVALID);
        }
        let data = input_slice(data, data_len)?;
        let stride = width.div_ceil(64);
        let word_count = checked_bytes(stride, height)?;
        let mask_bytes = checked_bytes(word_count, 8)?
            .checked_add(checked_bytes(height, 4)?)
            .ok_or(INVALID)?;
        guard(
            ctx.retained_bytes(),
            mask_bytes.checked_add(size_of::<Mask>()).ok_or(INVALID)?,
            ctx.budget,
        )?;
        let mut words = zeros::<u64>(word_count)?;
        let mut active_rows = Vec::new();
        active_rows
            .try_reserve_exact(height)
            .map_err(|_| ALLOCATION)?;
        for y in 0..height {
            let mut active = false;
            for x in 0..width {
                match data[y * width + x] {
                    0 => (),
                    1 => {
                        words[y * stride + x / 64] |= 1_u64 << (x % 64);
                        active = true;
                    }
                    _ => return Err(Error(1, "Mask values must be binary uint8 (0 or 1)")),
                }
            }
            if active {
                active_rows.push(y as u32);
            }
        }
        // Binary subdivision order probes across full height in O(log H) checks; origin enumeration is unchanged.
        Mask::order_active_rows(&mut active_rows);
        let (row_runs, nz_words) = Mask::build_runs(stride, &words, &active_rows)?;
        ctx.masks.try_reserve_exact(1).map_err(|_| ALLOCATION)?;
        *out_index = ctx.masks.len() as u32;
        ctx.masks.push(Mask {
            width,
            height,
            stride,
            words,
            active_rows,
            row_runs,
            nz_words,
        });
        Ok(())
    }))
    .unwrap_or(Err(PANIC));
    finish(Some(ctx), result)
}

struct Board {
    width: usize,
    height: usize,
    stride: usize,
    words: Vec<u64>,
    row_first_free: Vec<u32>,
    row_last_occ: Vec<u32>,
    and4_words: Vec<u64>,
    and4_first_free: Vec<u32>,
    and4_last_occ: Vec<u32>,
    and4_valid: bool,
    and16_words: Vec<u64>,
    and16_first_free: Vec<u32>,
    and16_last_occ: Vec<u32>,
    and16_valid: bool,
    max_occ_y: usize,
    occupied: bool,
}

impl Board {
    fn new(width: usize, height: usize) -> Result<Self> {
        // One trailing zero sentinel word per row keeps shifted reads `(k + 1)` in bounds.
        let stride = width.div_ceil(64) + 1;
        let board_words = checked_bytes(stride, height)?;
        let use_and4 = height >= 4;
        let use_and16 = height >= 16;
        let and4_words = if use_and4 {
            zeros(board_words)?
        } else {
            Vec::new()
        };
        let and4_first_free = if use_and4 {
            zeros(height)?
        } else {
            Vec::new()
        };
        let and4_last_occ = if use_and4 {
            zeros(height)?
        } else {
            Vec::new()
        };
        let and16_words = if use_and16 {
            zeros(board_words)?
        } else {
            Vec::new()
        };
        let and16_first_free = if use_and16 {
            zeros(height)?
        } else {
            Vec::new()
        };
        let and16_last_occ = if use_and16 {
            zeros(height)?
        } else {
            Vec::new()
        };
        Ok(Self {
            width,
            height,
            stride,
            words: zeros(board_words)?,
            row_first_free: zeros(height)?,
            row_last_occ: zeros(height)?,
            and4_words,
            and4_first_free,
            and4_last_occ,
            and4_valid: use_and4,
            and16_words,
            and16_first_free,
            and16_last_occ,
            and16_valid: use_and16,
            max_occ_y: 0,
            occupied: false,
        })
    }

    #[inline]
    fn recompute_row_bounds(&mut self, y: usize) {
        let offset = y * self.stride;
        let mut x = self.row_first_free[y] as usize;
        while x < self.width {
            let word = self.words[offset + x / 64];
            let bit = x % 64;
            let ones = (word >> bit).trailing_ones() as usize;
            x += ones;
            if bit + ones < 64 {
                break;
            }
        }
        self.row_first_free[y] = x.min(self.width) as u32;
        let mut last = self.row_last_occ[y] as usize;
        let start_word = last / 64;
        let max_word = self.stride - 1; // exclude trailing zero sentinel
        for k in (start_word..max_word).rev() {
            let w = self.words[offset + k];
            if w != 0 {
                let col = k * 64 + (64 - w.leading_zeros() as usize);
                if col > last {
                    last = col.min(self.width);
                }
                break;
            }
        }
        self.row_last_occ[y] = last as u32;
    }

    fn update_pyramid_range(&mut self, y_start: usize, y_end: usize) {
        if !self.and4_valid || self.height < 4 {
            return;
        }
        let s = self.stride;
        let s2 = 2 * s;
        let s3 = 3 * s;
        let lo4 = y_start.saturating_sub(3);
        let hi4 = y_end.min(self.height - 3);
        for y in lo4..hi4 {
            let base = y * s;
            for k in 0..s {
                let b = base + k;
                self.and4_words[b] = self.words[b]
                    & self.words[b + s]
                    & self.words[b + s2]
                    & self.words[b + s3];
            }
            self.and4_first_free[y] = self.row_first_free[y]
                .min(self.row_first_free[y + 1])
                .min(self.row_first_free[y + 2])
                .min(self.row_first_free[y + 3]);
            self.and4_last_occ[y] = self.row_last_occ[y]
                .min(self.row_last_occ[y + 1])
                .min(self.row_last_occ[y + 2])
                .min(self.row_last_occ[y + 3]);
        }
        if !self.and16_valid || self.height < 16 {
            return;
        }
        let s4 = 4 * s;
        let s8 = 8 * s;
        let s12 = 12 * s;
        let lo16 = lo4.saturating_sub(12);
        let hi16 = hi4.min(self.height - 15);
        for y in lo16..hi16 {
            let base = y * s;
            for k in 0..s {
                let b = base + k;
                self.and16_words[b] = self.and4_words[b]
                    & self.and4_words[b + s4]
                    & self.and4_words[b + s8]
                    & self.and4_words[b + s12];
            }
            self.and16_first_free[y] = self.and4_first_free[y]
                .min(self.and4_first_free[y + 4])
                .min(self.and4_first_free[y + 8])
                .min(self.and4_first_free[y + 12]);
            self.and16_last_occ[y] = self.and4_last_occ[y]
                .min(self.and4_last_occ[y + 4])
                .min(self.and4_last_occ[y + 8])
                .min(self.and4_last_occ[y + 12]);
        }
    }

    #[inline(always)]
    unsafe fn shifted_word(words: &[u64], idx: usize, shift: u32) -> u64 {
        let lo = *words.get_unchecked(idx);
        let hi = *words.get_unchecked(idx + 1);
        (((lo as u128) | ((hi as u128) << 64)) >> shift) as u64
    }

    #[inline(always)]
    unsafe fn compute_skip(
        stride: usize,
        words: &[u64],
        offset: usize,
        mask: &Mask,
        row: usize,
        j: usize,
        word: u64,
        k: usize,
        shift: u32,
        occupied: u64,
        overlap: u64,
    ) -> usize {
        // Two-sided exact skip:
        // `left_run`: contiguous 1-bits in mask_row ending at `bit` (inclusive).
        // `right_run`: contiguous 1-bits in board_row starting at `x + j*64 + bit` (inclusive).
        // Every shift `1 <= s <= left_run + right_run - 1` is mathematically guaranteed blocked.
        let bit = 63 - overlap.leading_zeros();
        let mut left_run = (word << (63 - bit)).leading_ones() as usize;
        if left_run == bit as usize + 1 && j > 0 {
            let mask_base = row * mask.stride;
            let mut previous = j;
            while previous > 0 {
                previous -= 1;
                let ones = (*mask.words.get_unchecked(mask_base + previous)).leading_ones() as usize;
                left_run += ones;
                if ones != 64 {
                    break;
                }
            }
        }
        let mut right_run = (occupied >> bit).trailing_ones() as usize;
        if right_run == (64 - bit) as usize {
            let mut next_k = k + 1;
            let max_k = stride - 1;
            while next_k < max_k {
                let next_occ = Self::shifted_word(words, offset + next_k, shift);
                let ones = next_occ.trailing_ones() as usize;
                right_run += ones;
                if ones != 64 {
                    break;
                }
                next_k += 1;
            }
        }
        left_run + right_run - 1
    }

    #[inline(always)]
    fn row_collision_skip_on(
        stride: usize,
        words: &[u64],
        first_free: &[u32],
        last_occ: &[u32],
        mask: &Mask,
        run: MaskRowRun,
        x: usize,
        y: usize,
        word_offset: usize,
        shift: u32,
    ) -> usize {
        let by = y + run.row as usize;
        let min_bx = x + run.min_col as usize;
        // Safety: `by < board.height`, `offset + k + 1 < words.len()` by sentinel invariant
        // (`stride = width.div_ceil(64) + 1`, `x + mask.width <= board.width`).
        unsafe {
            let ff = *first_free.get_unchecked(by) as usize;
            if min_bx < ff {
                return ff - min_bx;
            }
            if min_bx >= *last_occ.get_unchecked(by) as usize {
                return 0;
            }
            let offset = by * stride;
            let j0 = run.first_j as usize;
            let k0 = word_offset + j0;
            let occ0 = Self::shifted_word(words, offset + k0, shift);
            let ov0 = occ0 & run.first_word;
            if ov0 != 0 {
                return Self::compute_skip(
                    stride,
                    words,
                    offset,
                    mask,
                    run.row as usize,
                    j0,
                    run.first_word,
                    k0,
                    shift,
                    occ0,
                    ov0,
                );
            }
            if run.extra_len == 0 {
                return 0;
            }
            let start = run.extra_start as usize;
            let end = start + run.extra_len as usize;
            for &nz in mask.nz_words.get_unchecked(start..end) {
                let j = nz.j as usize;
                let k = word_offset + j;
                let occupied = Self::shifted_word(words, offset + k, shift);
                let overlap = occupied & nz.word;
                if overlap != 0 {
                    return Self::compute_skip(
                        stride,
                        words,
                        offset,
                        mask,
                        run.row as usize,
                        j,
                        nz.word,
                        k,
                        shift,
                        occupied,
                        overlap,
                    );
                }
            }
        }
        0
    }

    #[inline]
    fn collision_skip_on(
        &self,
        words: &[u64],
        first_free: &[u32],
        last_occ: &[u32],
        mask: &Mask,
        x: usize,
        y: usize,
        hint: &mut usize,
    ) -> usize {
        if !self.occupied || mask.row_runs.is_empty() {
            return 0;
        }
        let word_offset = x / 64;
        let shift = (x % 64) as u32;
        let h = *hint;
        let skip = Self::row_collision_skip_on(
            self.stride,
            words,
            first_free,
            last_occ,
            mask,
            unsafe { *mask.row_runs.get_unchecked(h) },
            x,
            y,
            word_offset,
            shift,
        );
        if skip != 0 {
            return skip;
        }
        for (idx, &run) in mask.row_runs.iter().enumerate() {
            if idx == h {
                continue;
            }
            let skip = Self::row_collision_skip_on(
                self.stride,
                words,
                first_free,
                last_occ,
                mask,
                run,
                x,
                y,
                word_offset,
                shift,
            );
            if skip != 0 {
                *hint = idx;
                return skip;
            }
        }
        0
    }

    /// Return a safe positive skip if blocked, or zero if this origin is legal.
    #[inline]
    fn collision_skip_hint(&self, mask: &Mask, x: usize, y: usize, hint: &mut usize) -> usize {
        self.collision_skip_on(
            &self.words,
            &self.row_first_free,
            &self.row_last_occ,
            mask,
            x,
            y,
            hint,
        )
    }

    #[inline]
    fn collision_skip_and4(&self, mask: &Mask, x: usize, y: usize, hint: &mut usize) -> usize {
        self.collision_skip_on(
            &self.and4_words,
            &self.and4_first_free,
            &self.and4_last_occ,
            mask,
            x,
            y,
            hint,
        )
    }

    #[inline]
    fn collision_skip_and16(&self, mask: &Mask, x: usize, y: usize, hint: &mut usize) -> usize {
        self.collision_skip_on(
            &self.and16_words,
            &self.and16_first_free,
            &self.and16_last_occ,
            mask,
            x,
            y,
            hint,
        )
    }

    fn place(&mut self, mask: &Mask, x: usize, y: usize) {
        let word_offset = x / 64;
        let shift = x % 64;
        let mut placed_max_y = self.max_occ_y;
        for &run in &mask.row_runs {
            let by = y + run.row as usize;
            if by > placed_max_y {
                placed_max_y = by;
            }
            let offset = by * self.stride;
            let j0 = run.first_j as usize;
            self.words[offset + word_offset + j0] |= run.first_word << shift;
            if shift != 0 && word_offset + j0 + 1 < self.stride {
                self.words[offset + word_offset + j0 + 1] |= run.first_word >> (64 - shift);
            }
            let start = run.extra_start as usize;
            let end = start + run.extra_len as usize;
            for &nz in &mask.nz_words[start..end] {
                let j = nz.j as usize;
                let word = nz.word;
                self.words[offset + word_offset + j] |= word << shift;
                if shift != 0 && word_offset + j + 1 < self.stride {
                    self.words[offset + word_offset + j + 1] |= word >> (64 - shift);
                }
            }
            self.recompute_row_bounds(by);
        }
        if !mask.row_runs.is_empty() {
            self.occupied = true;
            self.max_occ_y = placed_max_y;
            self.update_pyramid_range(y, y + mask.height);
        }
    }
}

#[derive(Clone, Copy, Default)]
struct Origin {
    x: u32,
    y: u32,
    exhausted: bool,
}

#[derive(Clone, Copy, Default)]
struct SearchTask {
    mask_index: u32,
    limit: NcLimit,
    origin: Origin,
}

#[derive(Clone, Copy, Default)]
enum SearchOutcome {
    Found(u32, u32),
    #[default]
    Exhausted,
    /// Rows strictly below `cutoff_y` were exhaustively checked and had no legal
    /// placement; row `cutoff_y` was skipped because its score lower bound already
    /// exceeded another orientation's proven placement score.
    CutOff(u32),
}

#[cfg(test)]
fn first_legal(board: &Board, mask: &Mask, task: SearchTask) -> Option<(u32, u32)> {
    let inf = AtomicU64::new(f64::INFINITY.to_bits());
    match first_legal_bounded(board, mask, task, 0.0, 0.0, &inf) {
        SearchOutcome::Found(x, y) => Some((x, y)),
        SearchOutcome::Exhausted | SearchOutcome::CutOff(_) => None,
    }
}

fn atomic_min_f64(target: &AtomicU64, value: f64) {
    let mut current = target.load(Ordering::Relaxed);
    while value < f64::from_bits(current) {
        match target.compare_exchange_weak(
            current,
            value.to_bits(),
            Ordering::Relaxed,
            Ordering::Relaxed,
        ) {
            Ok(_) => break,
            Err(observed) => current = observed,
        }
    }
}

fn first_legal_bounded(
    board: &Board,
    mask: &Mask,
    task: SearchTask,
    height_weight: f64,
    weight: f64,
    best_score_bits: &AtomicU64,
) -> SearchOutcome {
    if task.origin.exhausted
        || task.limit.max_x < 0
        || task.limit.max_y < 0
        || mask.width > board.width
        || mask.height > board.height
    {
        return SearchOutcome::Exhausted;
    }
    let max_x = (board.width - mask.width).min(task.limit.max_x as usize);
    let max_y = (board.height - mask.height).min(task.limit.max_y as usize);
    let first_x = task.origin.x as usize;
    let first_y = task.origin.y as usize;
    if first_x > max_x || first_y > max_y {
        return SearchOutcome::Exhausted;
    }
    let height_term = height_weight * mask.height as f64;
    let can_prune = weight >= 0.0;
    let mut hint: usize = 0;
    let mut y = first_y;
    while y <= max_y {
        if can_prune {
            let best = f64::from_bits(best_score_bits.load(Ordering::Relaxed));
            // Strict `>` preserves exact tie-breaking between earlier and later angles.
            if (y as f64 + height_term) > best {
                return SearchOutcome::CutOff(y as u32);
            }
        }
        let row_start_x = if y == first_y { first_x } else { 0 };
        if !board.occupied || y > board.max_occ_y {
            if can_prune {
                let score = (y as f64 + height_term) + weight * row_start_x as f64;
                atomic_min_f64(best_score_bits, score);
            }
            return SearchOutcome::Found(row_start_x as u32, y as u32);
        }
        if board.and16_valid && row_start_x == 0 && y + 15 <= max_y {
            let mut ax16 = 0;
            while ax16 <= max_x {
                let skip = board.collision_skip_and16(mask, ax16, y, &mut hint);
                if skip == 0 {
                    break;
                }
                ax16 += skip;
            }
            if ax16 > max_x {
                y += 16;
                continue;
            }
            // All x < ax16 are proven blocked across all 16 rows y..y+16.
            for b in 0..4 {
                let by4 = y + b * 4;
                if b > 0 && can_prune {
                    let best = f64::from_bits(best_score_bits.load(Ordering::Relaxed));
                    if (by4 as f64 + height_term) > best {
                        return SearchOutcome::CutOff(by4 as u32);
                    }
                }
                let mut ax4 = ax16;
                while ax4 <= max_x {
                    let skip = board.collision_skip_and4(mask, ax4, by4, &mut hint);
                    if skip == 0 {
                        break;
                    }
                    ax4 += skip;
                }
                if ax4 > max_x {
                    continue;
                }
                for dy in 0..4 {
                    let ry = by4 + dy;
                    if dy > 0 && can_prune {
                        let best = f64::from_bits(best_score_bits.load(Ordering::Relaxed));
                        if (ry as f64 + height_term) > best {
                            return SearchOutcome::CutOff(ry as u32);
                        }
                    }
                    let mut rx = ax4;
                    while rx <= max_x {
                        let skip = board.collision_skip_hint(mask, rx, ry, &mut hint);
                        if skip == 0 {
                            if can_prune {
                                let score = (ry as f64 + height_term) + weight * rx as f64;
                                atomic_min_f64(best_score_bits, score);
                            }
                            return SearchOutcome::Found(rx as u32, ry as u32);
                        }
                        rx += skip;
                    }
                }
            }
            y += 16;
            continue;
        }
        if board.and4_valid && row_start_x == 0 && y + 3 <= max_y {
            let mut ax4 = 0;
            while ax4 <= max_x {
                let skip = board.collision_skip_and4(mask, ax4, y, &mut hint);
                if skip == 0 {
                    break;
                }
                ax4 += skip;
            }
            if ax4 > max_x {
                y += 4;
                continue;
            }
            for dy in 0..4 {
                let ry = y + dy;
                if dy > 0 && can_prune {
                    let best = f64::from_bits(best_score_bits.load(Ordering::Relaxed));
                    if (ry as f64 + height_term) > best {
                        return SearchOutcome::CutOff(ry as u32);
                    }
                }
                let mut rx = ax4;
                while rx <= max_x {
                    let skip = board.collision_skip_hint(mask, rx, ry, &mut hint);
                    if skip == 0 {
                        if can_prune {
                            let score = (ry as f64 + height_term) + weight * rx as f64;
                            atomic_min_f64(best_score_bits, score);
                        }
                        return SearchOutcome::Found(rx as u32, ry as u32);
                    }
                    rx += skip;
                }
            }
            y += 4;
            continue;
        }
        let mut x = row_start_x;
        while x <= max_x {
            let skip = board.collision_skip_hint(mask, x, y, &mut hint);
            if skip == 0 {
                if can_prune {
                    let score = (y as f64 + height_term) + weight * x as f64;
                    atomic_min_f64(best_score_bits, score);
                }
                return SearchOutcome::Found(x as u32, y as u32);
            }
            x += skip;
        }
        y += 1;
    }
    SearchOutcome::Exhausted
}

fn first_legal_single(
    board: &Board,
    mask: &Mask,
    task: SearchTask,
    height_weight: f64,
    weight: f64,
    best_score: &mut f64,
) -> SearchOutcome {
    if task.origin.exhausted
        || task.limit.max_x < 0
        || task.limit.max_y < 0
        || mask.width > board.width
        || mask.height > board.height
    {
        return SearchOutcome::Exhausted;
    }
    let max_x = (board.width - mask.width).min(task.limit.max_x as usize);
    let max_y = (board.height - mask.height).min(task.limit.max_y as usize);
    let first_x = task.origin.x as usize;
    let first_y = task.origin.y as usize;
    if first_x > max_x || first_y > max_y {
        return SearchOutcome::Exhausted;
    }
    let height_term = height_weight * mask.height as f64;
    let can_prune = weight >= 0.0;
    let mut hint: usize = 0;
    let mut y = first_y;
    while y <= max_y {
        if can_prune && (y as f64 + height_term) > *best_score {
            return SearchOutcome::CutOff(y as u32);
        }
        let row_start_x = if y == first_y { first_x } else { 0 };
        if !board.occupied || y > board.max_occ_y {
            if can_prune {
                let score = (y as f64 + height_term) + weight * row_start_x as f64;
                if score < *best_score {
                    *best_score = score;
                }
            }
            return SearchOutcome::Found(row_start_x as u32, y as u32);
        }
        if board.and16_valid && row_start_x == 0 && y + 15 <= max_y {
            let mut ax16 = 0;
            while ax16 <= max_x {
                let skip = board.collision_skip_and16(mask, ax16, y, &mut hint);
                if skip == 0 {
                    break;
                }
                ax16 += skip;
            }
            if ax16 > max_x {
                y += 16;
                continue;
            }
            for b in 0..4 {
                let by4 = y + b * 4;
                if b > 0 && can_prune && (by4 as f64 + height_term) > *best_score {
                    return SearchOutcome::CutOff(by4 as u32);
                }
                let mut ax4 = ax16;
                while ax4 <= max_x {
                    let skip = board.collision_skip_and4(mask, ax4, by4, &mut hint);
                    if skip == 0 {
                        break;
                    }
                    ax4 += skip;
                }
                if ax4 > max_x {
                    continue;
                }
                for dy in 0..4 {
                    let ry = by4 + dy;
                    if dy > 0 && can_prune && (ry as f64 + height_term) > *best_score {
                        return SearchOutcome::CutOff(ry as u32);
                    }
                    let mut rx = ax4;
                    while rx <= max_x {
                        let skip = board.collision_skip_hint(mask, rx, ry, &mut hint);
                        if skip == 0 {
                            if can_prune {
                                let score = (ry as f64 + height_term) + weight * rx as f64;
                                if score < *best_score {
                                    *best_score = score;
                                }
                            }
                            return SearchOutcome::Found(rx as u32, ry as u32);
                        }
                        rx += skip;
                    }
                }
            }
            y += 16;
            continue;
        }
        if board.and4_valid && row_start_x == 0 && y + 3 <= max_y {
            let mut ax4 = 0;
            while ax4 <= max_x {
                let skip = board.collision_skip_and4(mask, ax4, y, &mut hint);
                if skip == 0 {
                    break;
                }
                ax4 += skip;
            }
            if ax4 > max_x {
                y += 4;
                continue;
            }
            for dy in 0..4 {
                let ry = y + dy;
                if dy > 0 && can_prune && (ry as f64 + height_term) > *best_score {
                    return SearchOutcome::CutOff(ry as u32);
                }
                let mut rx = ax4;
                while rx <= max_x {
                    let skip = board.collision_skip_hint(mask, rx, ry, &mut hint);
                    if skip == 0 {
                        if can_prune {
                            let score = (ry as f64 + height_term) + weight * rx as f64;
                            if score < *best_score {
                                *best_score = score;
                            }
                        }
                        return SearchOutcome::Found(rx as u32, ry as u32);
                    }
                    rx += skip;
                }
            }
            y += 4;
            continue;
        }
        let mut x = row_start_x;
        while x <= max_x {
            let skip = board.collision_skip_hint(mask, x, y, &mut hint);
            if skip == 0 {
                if can_prune {
                    let score = (y as f64 + height_term) + weight * x as f64;
                    if score < *best_score {
                        *best_score = score;
                    }
                }
                return SearchOutcome::Found(x as u32, y as u32);
            }
            x += skip;
        }
        y += 1;
    }
    SearchOutcome::Exhausted
}

struct PoolJob {
    epoch: u64,
    stop: bool,
    panicked: bool,
    finished: usize,
    board_ptr: usize,
    masks_ptr: usize,
    masks_len: usize,
    tasks_ptr: usize,
    results_ptr: usize,
    task_len: usize,
    height_weight: f64,
    weight: f64,
}

struct PoolShared {
    job: Mutex<PoolJob>,
    ready: Condvar,
    done: Condvar,
    next_task: AtomicUsize,
    best_score_bits: AtomicU64,
}

struct WorkerPool {
    shared: Arc<PoolShared>,
    handles: Vec<JoinHandle<()>>,
}

impl WorkerPool {
    fn worker_count(&self) -> usize {
        self.handles.len() + 1
    }

    fn new(workers: usize) -> Self {
        let shared = Arc::new(PoolShared {
            job: Mutex::new(PoolJob {
                epoch: 0,
                stop: false,
                panicked: false,
                finished: 0,
                board_ptr: 0,
                masks_ptr: 0,
                masks_len: 0,
                tasks_ptr: 0,
                results_ptr: 0,
                task_len: 0,
                height_weight: 0.0,
                weight: 0.0,
            }),
            ready: Condvar::new(),
            done: Condvar::new(),
            next_task: AtomicUsize::new(0),
            best_score_bits: AtomicU64::new(f64::INFINITY.to_bits()),
        });
        let mut handles = Vec::with_capacity(workers.saturating_sub(1));
        for _ in 1..workers {
            let shared_ref = Arc::clone(&shared);
            match std::thread::Builder::new()
                .stack_size(THREAD_STACK)
                .spawn(move || pool_worker_loop(shared_ref))
            {
                Ok(handle) => handles.push(handle),
                Err(_) => break,
            }
        }
        Self { shared, handles }
    }
}

impl Drop for WorkerPool {
    fn drop(&mut self) {
        lock(&self.shared.job).stop = true;
        self.shared.ready.notify_all();
        for handle in self.handles.drain(..) {
            let _ = handle.join();
        }
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poison| poison.into_inner())
}

#[derive(Clone, Copy)]
struct EpochSnapshot {
    board_ptr: usize,
    masks_ptr: usize,
    masks_len: usize,
    tasks_ptr: usize,
    results_ptr: usize,
    task_len: usize,
    height_weight: f64,
    weight: f64,
}

unsafe fn run_epoch_tasks(shared: &PoolShared, snap: EpochSnapshot) {
    let board = &*(snap.board_ptr as *const Board);
    let masks = slice::from_raw_parts(snap.masks_ptr as *const Mask, snap.masks_len);
    let tasks = slice::from_raw_parts(snap.tasks_ptr as *const SearchTask, snap.task_len);
    let results = snap.results_ptr as *mut SearchOutcome;
    loop {
        let index = shared.next_task.fetch_add(1, Ordering::Relaxed);
        if index >= snap.task_len {
            break;
        }
        let task = tasks[index];
        let outcome = first_legal_bounded(
            board,
            &masks[task.mask_index as usize],
            task,
            snap.height_weight,
            snap.weight,
            &shared.best_score_bits,
        );
        // Each index is claimed exclusively by one thread during this epoch.
        *results.add(index) = outcome;
    }
}

fn pool_worker_loop(shared: Arc<PoolShared>) {
    let mut epoch = 0;
    loop {
        let snap = {
            let mut job = lock(&shared.job);
            while !job.stop && epoch == job.epoch {
                job = shared
                    .ready
                    .wait(job)
                    .unwrap_or_else(|poison| poison.into_inner());
            }
            if job.stop {
                return;
            }
            epoch = job.epoch;
            EpochSnapshot {
                board_ptr: job.board_ptr,
                masks_ptr: job.masks_ptr,
                masks_len: job.masks_len,
                tasks_ptr: job.tasks_ptr,
                results_ptr: job.results_ptr,
                task_len: job.task_len,
                height_weight: job.height_weight,
                weight: job.weight,
            }
        };
        let result = catch_unwind(AssertUnwindSafe(|| unsafe { run_epoch_tasks(&shared, snap) }));
        let mut job = lock(&shared.job);
        job.panicked |= result.is_err();
        job.finished += 1;
        shared.done.notify_one();
    }
}

struct PackInput<'a> {
    config: NcPackConfig,
    sources: &'a [NcSource],
    mask_indexes: &'a [u32],
    limits: &'a [NcLimit],
    order: &'a [u32],
    quantities: &'a [u64],
    initial_occupancy: Option<&'a [u8]>,
    progress: NcProgress,
    user: *mut c_void,
}

fn pack_inner(ctx: &mut NcContext, input: PackInput<'_>) -> Result<Vec<u64>> {
    ctx.placements.clear();
    let config = input.config;
    if config.cols == 0
        || config.rows == 0
        || config.lookahead == 0
        || config.reserved != 0
        || !config.weight.is_finite()
        || !config.height_weight.is_finite()
        || input.sources.len() > u32::MAX as usize
        || input.quantities.len() != input.sources.len()
        || input.order.len() != input.sources.len()
        || input.limits.len() != ctx.masks.len()
    {
        return Err(INVALID);
    }
    let pixels = checked_bytes(config.cols as usize, config.rows as usize)?;
    if input
        .initial_occupancy
        .is_some_and(|seed| seed.len() != pixels)
    {
        return Err(INVALID);
    }
    let stride = (config.cols as usize).div_ceil(64) + 1;
    let board_words = checked_bytes(stride, config.rows as usize)?;
    let max_variants = input
        .sources
        .iter()
        .map(|source| source.mask_count as usize)
        .max()
        .unwrap_or(0);
    for source in input.sources {
        let end = (source.first_mask as usize)
            .checked_add(source.mask_count as usize)
            .ok_or(INVALID)?;
        if end > input.mask_indexes.len() {
            return Err(INVALID);
        }
    }
    if input
        .mask_indexes
        .iter()
        .any(|index| *index as usize >= ctx.masks.len())
    {
        return Err(INVALID);
    }
    let mut total_left = input.quantities.iter().try_fold(0_u64, |total, count| {
        total.checked_add(*count).ok_or(INVALID)
    })?;
    let extra_bytes = checked_bytes(board_words, 8)?
        .checked_add(input.initial_occupancy.map_or(0, |seed| seed.len()))
        .ok_or(INVALID)?
        .checked_add(checked_bytes(ctx.masks.len(), size_of::<Origin>())?)
        .ok_or(INVALID)?
        .checked_add(checked_bytes(input.sources.len(), 10)?)
        .ok_or(INVALID)?
        .checked_add(checked_bytes(
            max_variants,
            size_of::<SearchTask>() + size_of::<SearchOutcome>(),
        )?)
        .ok_or(INVALID)?;
    guard(ctx.retained_bytes(), extra_bytes, ctx.budget)?;
    let mut board = Board::new(config.cols as usize, config.rows as usize)?;
    if let Some(seed) = input.initial_occupancy {
        for (index, &pixel) in seed.iter().enumerate() {
            if pixel > 1 {
                return Err(INVALID);
            }
            if pixel != 0 {
                let x = index % board.width;
                let y = index / board.width;
                board.words[y * board.stride + x / 64] |= 1_u64 << (x % 64);
                if y > board.max_occ_y {
                    board.max_occ_y = y;
                }
                board.occupied = true;
            }
        }
        if board.occupied {
            for y in 0..board.height {
                board.recompute_row_bounds(y);
            }
            board.update_pyramid_range(0, board.height);
        }
    }
    let mut origins = zeros::<Origin>(ctx.masks.len())?;
    let mut failed = zeros::<bool>(input.sources.len())?;
    let mut seen = zeros::<bool>(input.sources.len())?;
    let mut quantities = zeros::<u64>(input.sources.len())?;
    quantities.copy_from_slice(input.quantities);
    for &index in input.order {
        let index = index as usize;
        if index >= seen.len() || seen[index] {
            return Err(INVALID);
        }
        seen[index] = true;
    }
    let mut tasks = zeros::<SearchTask>(max_variants)?;
    let mut results = zeros::<SearchOutcome>(max_variants)?;
    let desired_workers = memory_workers(ctx.requested_workers).min(max_variants.max(1));
    let base_bytes = ctx.retained_bytes() - ctx.placements.capacity() * size_of::<NcPlacement>();
    let budget = ctx.budget;
    let mut allowed_workers = 1;
    for worker in 1..desired_workers {
        if guard(
            base_bytes + ctx.placements.capacity() * size_of::<NcPlacement>(),
            extra_bytes + worker * THREAD_STACK,
            budget,
        )
        .is_err()
        {
            break;
        }
        allowed_workers += 1;
    }
    let max_budget_workers = {
        let mut cap = 1;
        let host_cap = memory_workers(ctx.requested_workers);
        for worker in 1..host_cap {
            if guard(
                base_bytes + ctx.placements.capacity() * size_of::<NcPlacement>(),
                extra_bytes + worker * THREAD_STACK,
                budget,
            )
            .is_err()
            {
                break;
            }
            cap += 1;
        }
        cap
    };
    if max_budget_workers <= 1 {
        ctx.pool = None;
    } else if ctx
        .pool
        .as_ref()
        .is_none_or(|p| p.worker_count() != max_budget_workers)
    {
        ctx.pool = Some(WorkerPool::new(max_budget_workers));
    }
    let pool_workers = ctx.pool.as_ref().map_or(1, WorkerPool::worker_count);
    let workers = allowed_workers.min(pool_workers);
    ctx.effective_workers = workers;
    let transient_bytes = extra_bytes + (pool_workers - 1) * THREAD_STACK;
    let masks = &ctx.masks;
    let placements = &mut ctx.placements;
    let pool_ref = ctx.pool.as_ref();
    loop {
        let mut best: Option<(f64, NcPlacement)> = None;
        let mut choices = 0;
        for &source_index in input.order {
            let index = source_index as usize;
            if quantities[index] == 0 || failed[index] {
                continue;
            }
            let source = input.sources[index];
            let source_masks = &input.mask_indexes[source.first_mask as usize
                ..source.first_mask as usize + source.mask_count as usize];
            let task_len = source_masks.len();
            for (offset, &mask_index) in source_masks.iter().enumerate() {
                tasks[offset] = SearchTask {
                    mask_index,
                    limit: input.limits[mask_index as usize],
                    origin: origins[mask_index as usize],
                };
            }
            if workers > 1 {
                let pool = pool_ref.unwrap();
                let shared = &pool.shared;
                shared.next_task.store(0, Ordering::Relaxed);
                shared
                    .best_score_bits
                    .store(f64::INFINITY.to_bits(), Ordering::Relaxed);
                let snap = EpochSnapshot {
                    board_ptr: (&board as *const Board) as usize,
                    masks_ptr: masks.as_ptr() as usize,
                    masks_len: masks.len(),
                    tasks_ptr: tasks.as_ptr() as usize,
                    results_ptr: results.as_mut_ptr() as usize,
                    task_len,
                    height_weight: config.height_weight,
                    weight: config.weight,
                };
                {
                    let mut job = lock(&shared.job);
                    job.finished = 0;
                    job.panicked = false;
                    job.board_ptr = snap.board_ptr;
                    job.masks_ptr = snap.masks_ptr;
                    job.masks_len = snap.masks_len;
                    job.tasks_ptr = snap.tasks_ptr;
                    job.results_ptr = snap.results_ptr;
                    job.task_len = snap.task_len;
                    job.height_weight = snap.height_weight;
                    job.weight = snap.weight;
                    job.epoch += 1;
                }
                shared.ready.notify_all();
                let main_res =
                    catch_unwind(AssertUnwindSafe(|| unsafe { run_epoch_tasks(shared, snap) }));
                let mut job = lock(&shared.job);
                while job.finished < pool.handles.len() {
                    job = shared
                        .done
                        .wait(job)
                        .unwrap_or_else(|poison| poison.into_inner());
                }
                if job.panicked || main_res.is_err() {
                    return Err(PANIC);
                }
            } else {
                let mut best_score = f64::INFINITY;
                for offset in 0..task_len {
                    let task = tasks[offset];
                    results[offset] = first_legal_single(
                        &board,
                        &masks[task.mask_index as usize],
                        task,
                        config.height_weight,
                        config.weight,
                        &mut best_score,
                    );
                }
            }
            let mut option: Option<(f64, NcPlacement)> = None;
            for (offset, &mask_index) in source_masks.iter().enumerate() {
                match results[offset] {
                    SearchOutcome::Found(x, y) => {
                        origins[mask_index as usize] = Origin {
                            x,
                            y,
                            exhausted: false,
                        };
                        // Keep Python's exact operation order, without fused multiply-add.
                        let score = (y as f64
                            + config.height_weight * masks[mask_index as usize].height as f64)
                            + config.weight * x as f64;
                        if option.as_ref().is_none_or(|(old, _)| score < *old) {
                            option = Some((
                                score,
                                NcPlacement {
                                    source_index,
                                    mask_index,
                                    x,
                                    y,
                                },
                            ));
                        }
                    }
                    SearchOutcome::Exhausted => origins[mask_index as usize].exhausted = true,
                    SearchOutcome::CutOff(cutoff_y) => {
                        let prev = origins[mask_index as usize];
                        if cutoff_y > prev.y {
                            origins[mask_index as usize] = Origin {
                                x: 0,
                                y: cutoff_y,
                                exhausted: false,
                            };
                        }
                    }
                }
            }
            match option {
                Some(candidate) => {
                    if best.as_ref().is_none_or(|(old, _)| candidate.0 < *old) {
                        best = Some(candidate);
                    }
                    choices += 1;
                    if choices >= config.lookahead {
                        break;
                    }
                }
                None => failed[index] = true,
            }
        }
        let Some((_, placement)) = best else {
            break;
        };
        if placements.len() == placements.capacity() {
            let capacity = placements.capacity();
            let desired = capacity.max(16).checked_mul(2).ok_or(BUDGET)?;
            let required = checked_bytes(desired, size_of::<NcPlacement>())?;
            // Fall back to a single additional result when doubling would exceed budget.
            let new_capacity = if guard(base_bytes + transient_bytes, required, budget).is_ok() {
                desired
            } else {
                let minimal = capacity.checked_add(1).ok_or(BUDGET)?;
                guard(
                    base_bytes + transient_bytes,
                    checked_bytes(minimal, size_of::<NcPlacement>())?,
                    budget,
                )?;
                minimal
            };
            placements
                .try_reserve_exact(new_capacity - placements.len())
                .map_err(|_| ALLOCATION)?;
        }
        board.place(
            &masks[placement.mask_index as usize],
            placement.x as usize,
            placement.y as usize,
        );
        placements.push(placement);
        quantities[placement.source_index as usize] -= 1;
        total_left -= 1;
        if let Some(progress) = input.progress {
            progress(placements.len() as u64, total_left, input.user);
        }
    }
    Ok(quantities)
}

#[no_mangle]
pub unsafe extern "C" fn nc_pack(
    ctx: *mut NcContext,
    config: *const NcPackConfig,
    sources: *const NcSource,
    source_count: usize,
    mask_indexes: *const u32,
    mask_index_count: usize,
    limits: *const NcLimit,
    limit_count: usize,
    order: *const u32,
    order_count: usize,
    quantities: *mut u64,
    quantity_count: usize,
    progress: NcProgress,
    user: *mut c_void,
) -> i32 {
    pack_with_seed(
        ctx,
        config,
        sources,
        source_count,
        mask_indexes,
        mask_index_count,
        limits,
        limit_count,
        order,
        order_count,
        quantities,
        quantity_count,
        None,
        progress,
        user,
    )
}

/// ABI 1 extension: a row-major binary uint8 occupancy grid, borrowed for this call.
/// A null pointer and zero length retain the original empty-sheet behavior.
#[no_mangle]
pub unsafe extern "C" fn nc_pack_seeded(
    ctx: *mut NcContext,
    config: *const NcPackConfig,
    sources: *const NcSource,
    source_count: usize,
    mask_indexes: *const u32,
    mask_index_count: usize,
    limits: *const NcLimit,
    limit_count: usize,
    order: *const u32,
    order_count: usize,
    quantities: *mut u64,
    quantity_count: usize,
    initial_occupancy: *const u8,
    occupancy_len: usize,
    progress: NcProgress,
    user: *mut c_void,
) -> i32 {
    let seed = if initial_occupancy.is_null() && occupancy_len == 0 {
        None
    } else {
        Some((initial_occupancy, occupancy_len))
    };
    pack_with_seed(
        ctx,
        config,
        sources,
        source_count,
        mask_indexes,
        mask_index_count,
        limits,
        limit_count,
        order,
        order_count,
        quantities,
        quantity_count,
        seed,
        progress,
        user,
    )
}

unsafe fn pack_with_seed(
    ctx: *mut NcContext,
    config: *const NcPackConfig,
    sources: *const NcSource,
    source_count: usize,
    mask_indexes: *const u32,
    mask_index_count: usize,
    limits: *const NcLimit,
    limit_count: usize,
    order: *const u32,
    order_count: usize,
    quantities: *mut u64,
    quantity_count: usize,
    initial_occupancy: Option<(*const u8, usize)>,
    progress: NcProgress,
    user: *mut c_void,
) -> i32 {
    let ctx = match context(ctx) {
        Ok(ctx) => ctx,
        Err(error) => return finish(None, Err(error)),
    };
    ctx.placements.clear();
    let result = catch_unwind(AssertUnwindSafe(|| {
        let config = *input_slice(config, 1)?.first().ok_or(INVALID)?;
        let result = pack_inner(
            ctx,
            PackInput {
                config,
                sources: input_slice(sources, source_count)?,
                mask_indexes: input_slice(mask_indexes, mask_index_count)?,
                limits: input_slice(limits, limit_count)?,
                order: input_slice(order, order_count)?,
                quantities: input_slice(quantities, quantity_count)?,
                initial_occupancy: initial_occupancy
                    .map(|(data, length)| input_slice(data, length))
                    .transpose()?,
                progress,
                user,
            },
        )?;
        if !result.is_empty() {
            ptr::copy_nonoverlapping(result.as_ptr(), quantities, result.len());
        }
        Ok(())
    }))
    .unwrap_or(Err(PANIC));
    if result.is_err() {
        ctx.placements.clear();
    }
    finish(Some(ctx), result)
}

#[no_mangle]
pub unsafe extern "C" fn nc_placement_count(ctx: *const NcContext) -> usize {
    context(ctx as *mut NcContext).map_or(0, |ctx| ctx.placements.len())
}

#[no_mangle]
pub unsafe extern "C" fn nc_copy_placements(
    ctx: *mut NcContext,
    out: *mut NcPlacement,
    capacity: usize,
) -> i32 {
    let ctx = match context(ctx) {
        Ok(ctx) => ctx,
        Err(error) => return finish(None, Err(error)),
    };
    let result = catch_unwind(AssertUnwindSafe(|| {
        if capacity < ctx.placements.len() {
            return Err(Error(5, "Placement output buffer is too small"));
        }
        checked_bytes(capacity, size_of::<NcPlacement>())?;
        // C callers may supply uninitialized output memory. Validate it without
        // constructing a Rust reference to uninitialized placement values.
        if capacity != 0 && (out.is_null() || (out as usize) % align_of::<NcPlacement>() != 0) {
            return Err(INVALID);
        }
        if !ctx.placements.is_empty() {
            ptr::copy_nonoverlapping(ctx.placements.as_ptr(), out, ctx.placements.len());
        }
        Ok(())
    }))
    .unwrap_or(Err(PANIC));
    finish(Some(ctx), result)
}

#[no_mangle]
pub unsafe extern "C" fn nc_memory_used(ctx: *const NcContext) -> u64 {
    context(ctx as *mut NcContext).map_or(0, |ctx| ctx.retained_bytes() as u64)
}

#[no_mangle]
pub unsafe extern "C" fn nc_worker_count(ctx: *const NcContext) -> u32 {
    context(ctx as *mut NcContext).map_or(0, |ctx| ctx.effective_workers as u32)
}

#[no_mangle]
pub unsafe extern "C" fn nc_last_error(
    ctx: *const NcContext,
    out: *mut u8,
    capacity: usize,
) -> usize {
    fn copy_error(error: &[u8; ERROR_BYTES], out: *mut u8, capacity: usize) -> usize {
        let length = error
            .iter()
            .position(|byte| *byte == 0)
            .unwrap_or(ERROR_BYTES - 1);
        if capacity > 0 && !out.is_null() {
            let count = length.min(capacity - 1);
            unsafe {
                ptr::copy_nonoverlapping(error.as_ptr(), out, count);
                *out.add(count) = 0;
            }
        }
        length + 1
    }
    match context(ctx as *mut NcContext) {
        Ok(ctx) => copy_error(&ctx.error, out, capacity),
        Err(_) => LAST_ERROR.with(|error| copy_error(&error.borrow(), out, capacity)),
    }
}

#[no_mangle]
pub unsafe extern "C" fn nc_destroy(ctx: *mut NcContext) {
    if context(ctx).is_ok() {
        let _ = catch_unwind(AssertUnwindSafe(|| drop(Box::from_raw(ctx))));
    }
}

// ============================================================================
// Whole-board parallel batch search (ABI 1 optional extension)
// ============================================================================

struct ValidatedBatchTrial<'a> {
    config: NcPackConfig,
    sources: &'a [NcSource],
    mask_indexes: &'a [u32],
    limits: &'a [NcLimit],
    order: &'a [u32],
    quantities: &'a [u64],
    quantities_out: *mut u64,
    initial_occupancy: Option<&'a [u8]>,
}

unsafe impl Sync for ValidatedBatchTrial<'_> {}
unsafe impl Send for ValidatedBatchTrial<'_> {}

fn pack_single_thread(
    masks: &[Mask],
    trial: &ValidatedBatchTrial<'_>,
) -> Result<(Vec<NcPlacement>, Vec<u64>)> {
    let config = trial.config;
    let mut board = Board::new(config.cols as usize, config.rows as usize)?;
    if let Some(seed) = trial.initial_occupancy {
        for (index, &pixel) in seed.iter().enumerate() {
            if pixel > 1 {
                return Err(INVALID);
            }
            if pixel != 0 {
                let x = index % board.width;
                let y = index / board.width;
                board.words[y * board.stride + x / 64] |= 1_u64 << (x % 64);
                if y > board.max_occ_y {
                    board.max_occ_y = y;
                }
                board.occupied = true;
            }
        }
        if board.occupied {
            for y in 0..board.height {
                board.recompute_row_bounds(y);
            }
            board.update_pyramid_range(0, board.height);
        }
    }
    let mut origins = zeros::<Origin>(masks.len())?;
    let mut failed = zeros::<bool>(trial.sources.len())?;
    let mut quantities = zeros::<u64>(trial.sources.len())?;
    quantities.copy_from_slice(trial.quantities);
    let mut placements = Vec::with_capacity(64);
    loop {
        let mut best: Option<(f64, NcPlacement)> = None;
        let mut choices = 0;
        for &source_index in trial.order {
            let index = source_index as usize;
            if quantities[index] == 0 || failed[index] {
                continue;
            }
            let source = trial.sources[index];
            let source_masks = &trial.mask_indexes[source.first_mask as usize
                ..source.first_mask as usize + source.mask_count as usize];
            let mut best_score = f64::INFINITY;
            let mut option: Option<(f64, NcPlacement)> = None;
            for &mask_index in source_masks {
                let task = SearchTask {
                    mask_index,
                    limit: trial.limits[mask_index as usize],
                    origin: origins[mask_index as usize],
                };
                match first_legal_single(
                    &board,
                    &masks[mask_index as usize],
                    task,
                    config.height_weight,
                    config.weight,
                    &mut best_score,
                ) {
                    SearchOutcome::Found(x, y) => {
                        origins[mask_index as usize] = Origin {
                            x,
                            y,
                            exhausted: false,
                        };
                        let score = (y as f64
                            + config.height_weight * masks[mask_index as usize].height as f64)
                            + config.weight * x as f64;
                        if option.as_ref().is_none_or(|(old, _)| score < *old) {
                            option = Some((
                                score,
                                NcPlacement {
                                    source_index,
                                    mask_index,
                                    x,
                                    y,
                                },
                            ));
                        }
                    }
                    SearchOutcome::Exhausted => origins[mask_index as usize].exhausted = true,
                    SearchOutcome::CutOff(cutoff_y) => {
                        let prev = origins[mask_index as usize];
                        if cutoff_y > prev.y {
                            origins[mask_index as usize] = Origin {
                                x: 0,
                                y: cutoff_y,
                                exhausted: false,
                            };
                        }
                    }
                }
            }
            match option {
                Some(candidate) => {
                    if best.as_ref().is_none_or(|(old, _)| candidate.0 < *old) {
                        best = Some(candidate);
                    }
                    choices += 1;
                    if choices >= config.lookahead {
                        break;
                    }
                }
                None => failed[index] = true,
            }
        }
        let Some((_, placement)) = best else {
            break;
        };
        board.place(
            &masks[placement.mask_index as usize],
            placement.x as usize,
            placement.y as usize,
        );
        placements.push(placement);
        quantities[placement.source_index as usize] -= 1;
    }
    Ok((placements, quantities))
}

#[no_mangle]
pub unsafe extern "C" fn nc_pack_batch(
    ctx: *mut NcContext,
    trials: *const NcBatchTrial,
    trial_count: usize,
) -> i32 {
    let ctx = match context(ctx) {
        Ok(ctx) => ctx,
        Err(error) => return finish(None, Err(error)),
    };
    ctx.batch_placements.clear();
    let result = catch_unwind(AssertUnwindSafe(|| {
        if trial_count == 0 {
            return Ok(());
        }
        let raw_trials = input_slice(trials, trial_count)?;
        let mut validated = Vec::with_capacity(trial_count);
        for raw in raw_trials {
            let config = raw.config;
            if config.cols == 0
                || config.rows == 0
                || config.lookahead == 0
                || config.reserved != 0
                || !config.weight.is_finite()
                || !config.height_weight.is_finite()
                || raw.source_count > u32::MAX as usize
                || raw.quantity_count != raw.source_count
                || raw.order_count != raw.source_count
                || raw.limit_count != ctx.masks.len()
            {
                return Err(INVALID);
            }
            let sources = input_slice(raw.sources, raw.source_count)?;
            let mask_indexes = input_slice(raw.mask_indexes, raw.mask_index_count)?;
            let limits = input_slice(raw.limits, raw.limit_count)?;
            let order = input_slice(raw.order, raw.order_count)?;
            let quantities = input_slice(raw.quantities as *const u64, raw.quantity_count)?;
            let pixels = checked_bytes(config.cols as usize, config.rows as usize)?;
            let initial_occupancy = if raw.initial_occupancy.is_null() && raw.occupancy_len == 0 {
                None
            } else {
                let slice = input_slice(raw.initial_occupancy, raw.occupancy_len)?;
                if slice.len() != pixels {
                    return Err(INVALID);
                }
                Some(slice)
            };
            for source in sources {
                let end = (source.first_mask as usize)
                    .checked_add(source.mask_count as usize)
                    .ok_or(INVALID)?;
                if end > mask_indexes.len() {
                    return Err(INVALID);
                }
            }
            if mask_indexes
                .iter()
                .any(|index| *index as usize >= ctx.masks.len())
            {
                return Err(INVALID);
            }
            let mut seen = zeros::<bool>(sources.len())?;
            for &index in order {
                let idx = index as usize;
                if idx >= seen.len() || seen[idx] {
                    return Err(INVALID);
                }
                seen[idx] = true;
            }
            validated.push(ValidatedBatchTrial {
                config,
                sources,
                mask_indexes,
                limits,
                order,
                quantities,
                quantities_out: raw.quantities,
                initial_occupancy,
            });
        }
        let workers = memory_workers(ctx.requested_workers).min(trial_count);
        ctx.effective_workers = workers;
        let masks = &ctx.masks;
        let outputs: Vec<Mutex<Option<Result<(Vec<NcPlacement>, Vec<u64>)>>>> =
            (0..trial_count).map(|_| Mutex::new(None)).collect();
        if workers <= 1 {
            for (idx, trial) in validated.iter().enumerate() {
                *lock(&outputs[idx]) = Some(pack_single_thread(masks, trial));
            }
        } else {
            let next_trial = AtomicUsize::new(0);
            std::thread::scope(|scope| {
                let run_worker = || loop {
                    let idx = next_trial.fetch_add(1, Ordering::Relaxed);
                    if idx >= trial_count {
                        break;
                    }
                    let res = catch_unwind(AssertUnwindSafe(|| {
                        pack_single_thread(masks, &validated[idx])
                    }))
                    .unwrap_or(Err(PANIC));
                    *lock(&outputs[idx]) = Some(res);
                };
                for _ in 1..workers {
                    let _ = std::thread::Builder::new()
                        .stack_size(THREAD_STACK)
                        .spawn_scoped(scope, run_worker);
                }
                run_worker();
            });
        }
        let mut all_placements = Vec::with_capacity(trial_count);
        let mut all_quantities = Vec::with_capacity(trial_count);
        for slot in outputs {
            let res = slot.into_inner().unwrap_or(None).unwrap_or(Err(PANIC))?;
            all_placements.push(res.0);
            all_quantities.push(res.1);
        }
        for (trial, qty) in validated.iter().zip(all_quantities.iter()) {
            if !qty.is_empty() {
                ptr::copy_nonoverlapping(qty.as_ptr(), trial.quantities_out, qty.len());
            }
        }
        ctx.batch_placements = all_placements;
        Ok(())
    }))
    .unwrap_or(Err(PANIC));
    if result.is_err() {
        ctx.batch_placements.clear();
    }
    finish(Some(ctx), result)
}

#[no_mangle]
pub unsafe extern "C" fn nc_batch_placement_count(
    ctx: *const NcContext,
    trial_index: usize,
) -> usize {
    context(ctx as *mut NcContext)
        .ok()
        .and_then(|c| c.batch_placements.get(trial_index))
        .map_or(0, Vec::len)
}

#[no_mangle]
pub unsafe extern "C" fn nc_copy_batch_placements(
    ctx: *mut NcContext,
    trial_index: usize,
    out: *mut NcPlacement,
    capacity: usize,
) -> i32 {
    let ctx = match context(ctx) {
        Ok(ctx) => ctx,
        Err(error) => return finish(None, Err(error)),
    };
    let result = catch_unwind(AssertUnwindSafe(|| {
        let Some(placements) = ctx.batch_placements.get(trial_index) else {
            return Err(INVALID);
        };
        if capacity < placements.len() {
            return Err(Error(5, "Placement output buffer is too small"));
        }
        checked_bytes(capacity, size_of::<NcPlacement>())?;
        if capacity != 0 && (out.is_null() || (out as usize) % align_of::<NcPlacement>() != 0) {
            return Err(INVALID);
        }
        if !placements.is_empty() {
            ptr::copy_nonoverlapping(placements.as_ptr(), out, placements.len());
        }
        Ok(())
    }))
    .unwrap_or(Err(PANIC));
    finish(Some(ctx), result)
}

// ============================================================================
// Native exact 2D polygon compaction & validation (ABI 1 optional extensions)
// ============================================================================

#[inline]
fn point_seg_dist_sq(px: f64, py: f64, ax: f64, ay: f64, bx: f64, by: f64) -> f64 {
    let abx = bx - ax;
    let aby = by - ay;
    let apx = px - ax;
    let apy = py - ay;
    let len_sq = abx * abx + aby * aby;
    if len_sq <= 1e-24 {
        return apx * apx + apy * apy;
    }
    let t = ((apx * abx + apy * aby) / len_sq).clamp(0.0, 1.0);
    let dx = apx - t * abx;
    let dy = apy - t * aby;
    dx * dx + dy * dy
}

#[inline]
fn orient2d(ax: f64, ay: f64, bx: f64, by: f64, cx: f64, cy: f64) -> f64 {
    (bx - ax) * (cy - ay) - (by - ay) * (cx - ax)
}

#[inline]
fn on_segment_2d(ax: f64, ay: f64, bx: f64, by: f64, px: f64, py: f64) -> bool {
    const EPS: f64 = 1e-11;
    px >= ax.min(bx) - EPS
        && px <= ax.max(bx) + EPS
        && py >= ay.min(by) - EPS
        && py <= ay.max(by) + EPS
}

#[inline]
fn segments_intersect_2d(
    ax: f64,
    ay: f64,
    bx: f64,
    by: f64,
    cx: f64,
    cy: f64,
    dx: f64,
    dy: f64,
) -> bool {
    if ax.max(bx) < cx.min(dx)
        || cx.max(dx) < ax.min(bx)
        || ay.max(by) < cy.min(dy)
        || cy.max(dy) < ay.min(by)
    {
        return false;
    }
    let o1 = orient2d(ax, ay, bx, by, cx, cy);
    let o2 = orient2d(ax, ay, bx, by, dx, dy);
    let o3 = orient2d(cx, cy, dx, dy, ax, ay);
    let o4 = orient2d(cx, cy, dx, dy, bx, by);
    if ((o1 > 0.0 && o2 < 0.0) || (o1 < 0.0 && o2 > 0.0))
        && ((o3 > 0.0 && o4 < 0.0) || (o3 < 0.0 && o4 > 0.0))
    {
        return true;
    }
    const EPS: f64 = 1e-11;
    (o1.abs() <= EPS && on_segment_2d(ax, ay, bx, by, cx, cy))
        || (o2.abs() <= EPS && on_segment_2d(ax, ay, bx, by, dx, dy))
        || (o3.abs() <= EPS && on_segment_2d(cx, cy, dx, dy, ax, ay))
        || (o4.abs() <= EPS && on_segment_2d(cx, cy, dx, dy, bx, by))
}

#[inline]
fn segment_dist_sq(
    ax: f64,
    ay: f64,
    bx: f64,
    by: f64,
    cx: f64,
    cy: f64,
    dx: f64,
    dy: f64,
) -> f64 {
    if segments_intersect_2d(ax, ay, bx, by, cx, cy, dx, dy) {
        return 0.0;
    }
    let d1 = point_seg_dist_sq(ax, ay, cx, cy, dx, dy);
    let d2 = point_seg_dist_sq(bx, by, cx, cy, dx, dy);
    let d3 = point_seg_dist_sq(cx, cy, ax, ay, bx, by);
    let d4 = point_seg_dist_sq(dx, dy, ax, ay, bx, by);
    d1.min(d2).min(d3.min(d4))
}

fn point_in_polygon(px: f64, py: f64, poly: &[[f64; 2]]) -> bool {
    let n = poly.len();
    if n < 3 {
        return false;
    }
    let mut inside = false;
    let mut j = n - 1;
    for i in 0..n {
        let [xi, yi] = poly[i];
        let [xj, yj] = poly[j];
        if ((yi > py) != (yj > py)) && (px < (xj - xi) * (py - yi) / (yj - yi) + xi) {
            inside = !inside;
        }
        j = i;
    }
    inside
}

#[inline]
fn aabb_dist_sq(a: [f64; 4], b: [f64; 4]) -> f64 {
    let gx = if a[2] < b[0] {
        b[0] - a[2]
    } else if b[2] < a[0] {
        a[0] - b[2]
    } else {
        0.0
    };
    let gy = if a[3] < b[1] {
        b[1] - a[3]
    } else if b[3] < a[1] {
        a[1] - b[3]
    } else {
        0.0
    };
    gx * gx + gy * gy
}

const POLY_CHUNK_EDGES: usize = 16;

/// Returns true iff exact Euclidean distance between `(poly_a + (dx, dy))` and `poly_b`
/// is strictly less than `min_dist` (including any overlap or containment, where distance == 0).
fn polygons_distance_lt_shifted(
    poly_a: &[[f64; 2]],
    chunks_a: &[[f64; 4]],
    bbox_a_shifted: [f64; 4],
    dx: f64,
    dy: f64,
    poly_b: &[[f64; 2]],
    chunks_b: &[[f64; 4]],
    bbox_b: [f64; 4],
    min_dist_sq: f64,
) -> bool {
    let box_d2 = aabb_dist_sq(bbox_a_shifted, bbox_b);
    if box_d2 >= min_dist_sq {
        return false;
    }
    if box_d2 == 0.0
        && (point_in_polygon(poly_a[0][0] + dx, poly_a[0][1] + dy, poly_b)
            || point_in_polygon(poly_b[0][0] - dx, poly_b[0][1] - dy, poly_a))
    {
        return true;
    }
    let na = poly_a.len();
    let nb = poly_b.len();
    for (ca_idx, &ca_raw) in chunks_a.iter().enumerate() {
        let ca = [
            ca_raw[0] + dx,
            ca_raw[1] + dy,
            ca_raw[2] + dx,
            ca_raw[3] + dy,
        ];
        if aabb_dist_sq(ca, bbox_b) >= min_dist_sq {
            continue;
        }
        let a_start = ca_idx * POLY_CHUNK_EDGES;
        let a_end = (a_start + POLY_CHUNK_EDGES).min(na);
        for (cb_idx, &cb) in chunks_b.iter().enumerate() {
            if aabb_dist_sq(ca, cb) >= min_dist_sq {
                continue;
            }
            let b_start = cb_idx * POLY_CHUNK_EDGES;
            let b_end = (b_start + POLY_CHUNK_EDGES).min(nb);
            for i in a_start..a_end {
                let p0 = poly_a[i];
                let p1 = poly_a[if i + 1 < na { i + 1 } else { 0 }];
                let sax0 = p0[0] + dx;
                let say0 = p0[1] + dy;
                let sax1 = p1[0] + dx;
                let say1 = p1[1] + dy;
                let ea = [
                    sax0.min(sax1),
                    say0.min(say1),
                    sax0.max(sax1),
                    say0.max(say1),
                ];
                if aabb_dist_sq(ea, cb) >= min_dist_sq {
                    continue;
                }
                for j in b_start..b_end {
                    let q0 = poly_b[j];
                    let q1 = poly_b[if j + 1 < nb { j + 1 } else { 0 }];
                    let eb = [
                        q0[0].min(q1[0]),
                        q0[1].min(q1[1]),
                        q0[0].max(q1[0]),
                        q0[1].max(q1[1]),
                    ];
                    if aabb_dist_sq(ea, eb) >= min_dist_sq {
                        continue;
                    }
                    if segment_dist_sq(sax0, say0, sax1, say1, q0[0], q0[1], q1[0], q1[1])
                        < min_dist_sq
                    {
                        return true;
                    }
                }
            }
        }
    }
    false
}

fn build_poly_chunks(ring: &[[f64; 2]]) -> Vec<[f64; 4]> {
    let n = ring.len();
    let count = n.div_ceil(POLY_CHUNK_EDGES);
    let mut chunks = Vec::with_capacity(count);
    for c in 0..count {
        let start = c * POLY_CHUNK_EDGES;
        let end = (start + POLY_CHUNK_EDGES).min(n);
        let mut x0 = f64::INFINITY;
        let mut y0 = f64::INFINITY;
        let mut x1 = f64::NEG_INFINITY;
        let mut y1 = f64::NEG_INFINITY;
        for i in start..end {
            let p0 = ring[i];
            let p1 = ring[if i + 1 < n { i + 1 } else { 0 }];
            x0 = x0.min(p0[0]).min(p1[0]);
            y0 = y0.min(p0[1]).min(p1[1]);
            x1 = x1.max(p0[0]).max(p1[0]);
            y1 = y1.max(p0[1]).max(p1[1]);
        }
        chunks.push([x0, y0, x1, y1]);
    }
    chunks
}

struct PreparedBoard {
    polys: Vec<Vec<[f64; 2]>>,
    chunks: Vec<Vec<[f64; 4]>>,
    pbboxes: Vec<[f64; 4]>,
    fbounds: Vec<[f64; 4]>,
}

fn prepare_board_geometry(
    src_coords: &[f64],
    src_offsets: &[u32],
    src_count: usize,
    src_frames: &[f64],
    piece_src: &[u32],
    piece_angle_deg: &[f64],
    piece_tx: &[f64],
    piece_ty: &[f64],
) -> Result<PreparedBoard> {
    if src_offsets.len() != src_count + 1
        || src_frames.len() != src_count * 4
        || src_coords.len() % 2 != 0
    {
        return Err(INVALID);
    }
    let total_vertices = src_coords.len() / 2;
    for s in 0..src_count {
        let start = src_offsets[s] as usize;
        let end = src_offsets[s + 1] as usize;
        if start > end || end > total_vertices || end - start < 3 {
            return Err(INVALID);
        }
    }
    let piece_count = piece_src.len();
    if piece_angle_deg.len() != piece_count
        || piece_tx.len() != piece_count
        || piece_ty.len() != piece_count
    {
        return Err(INVALID);
    }
    let mut polys = Vec::with_capacity(piece_count);
    let mut chunks = Vec::with_capacity(piece_count);
    let mut pbboxes = Vec::with_capacity(piece_count);
    let mut fbounds = Vec::with_capacity(piece_count);
    for p in 0..piece_count {
        let s = piece_src[p] as usize;
        if s >= src_count {
            return Err(INVALID);
        }
        let angle = piece_angle_deg[p];
        let tx = piece_tx[p];
        let ty = piece_ty[p];
        if !angle.is_finite() || !tx.is_finite() || !ty.is_finite() {
            return Err(INVALID);
        }
        let rad = angle.to_radians();
        let (sin_a, cos_a) = rad.sin_cos();
        let start = src_offsets[s] as usize;
        let end = src_offsets[s + 1] as usize;
        let mut ring = Vec::with_capacity(end - start);
        let mut bx0 = f64::INFINITY;
        let mut by0 = f64::INFINITY;
        let mut bx1 = f64::NEG_INFINITY;
        let mut by1 = f64::NEG_INFINITY;
        for v in start..end {
            let x = src_coords[2 * v];
            let y = src_coords[2 * v + 1];
            let rx = cos_a * x - sin_a * y + tx;
            let ry = sin_a * x + cos_a * y + ty;
            bx0 = bx0.min(rx);
            by0 = by0.min(ry);
            bx1 = bx1.max(rx);
            by1 = by1.max(ry);
            ring.push([rx, ry]);
        }
        if ring.len() > 3 {
            let first = ring[0];
            let last = *ring.last().unwrap();
            if (first[0] - last[0]).abs() <= 1e-12 && (first[1] - last[1]).abs() <= 1e-12 {
                ring.pop();
            }
        }
        let pbox = [bx0, by0, bx1, by1];
        let fx0 = src_frames[4 * s];
        let fbox = if fx0.is_finite() {
            let fy0 = src_frames[4 * s + 1];
            let fx1 = src_frames[4 * s + 2];
            let fy1 = src_frames[4 * s + 3];
            let corners = [[fx0, fy0], [fx1, fy0], [fx1, fy1], [fx0, fy1]];
            let mut fbx0 = f64::INFINITY;
            let mut fby0 = f64::INFINITY;
            let mut fbx1 = f64::NEG_INFINITY;
            let mut fby1 = f64::NEG_INFINITY;
            for [cx, cy] in corners {
                let rx = cos_a * cx - sin_a * cy + tx;
                let ry = sin_a * cx + cos_a * cy + ty;
                fbx0 = fbx0.min(rx);
                fby0 = fby0.min(ry);
                fbx1 = fbx1.max(rx);
                fby1 = fby1.max(ry);
            }
            [fbx0, fby0, fbx1, fby1]
        } else {
            pbox
        };
        chunks.push(build_poly_chunks(&ring));
        polys.push(ring);
        pbboxes.push(pbox);
        fbounds.push(fbox);
    }
    Ok(PreparedBoard {
        polys,
        chunks,
        pbboxes,
        fbounds,
    })
}

/// Continuous top-left true-polygon compaction matching `nesting_common.compact_board`.
#[no_mangle]
pub unsafe extern "C" fn nc_compact_board(
    src_coords: *const f64,
    src_coord_count: usize,
    src_offsets: *const u32,
    src_count: usize,
    src_frames: *const f64,
    piece_src: *const u32,
    piece_angle_deg: *const f64,
    piece_tx: *mut f64,
    piece_ty: *mut f64,
    piece_count: usize,
    board_w: f64,
    board_h: f64,
    gap: f64,
    margin: f64,
    passes: u32,
    out_total_moved: *mut f64,
) -> i32 {
    let result = catch_unwind(AssertUnwindSafe(|| {
        if out_total_moved.is_null()
            || (out_total_moved as usize) % align_of::<f64>() != 0
            || !board_w.is_finite()
            || !board_h.is_finite()
            || !gap.is_finite()
            || !margin.is_finite()
            || gap < 0.0
            || margin < 0.0
        {
            return Err(INVALID);
        }
        *out_total_moved = 0.0;
        if piece_count < 2 || passes == 0 {
            return Ok(());
        }
        if piece_tx.is_null()
            || piece_ty.is_null()
            || (piece_tx as usize) % align_of::<f64>() != 0
            || (piece_ty as usize) % align_of::<f64>() != 0
        {
            return Err(INVALID);
        }
        let coords = input_slice(src_coords, src_coord_count)?;
        let offsets = input_slice(src_offsets, src_count + 1)?;
        let frames = input_slice(src_frames, src_count * 4)?;
        let p_src = input_slice(piece_src, piece_count)?;
        let p_ang = input_slice(piece_angle_deg, piece_count)?;
        let tx_slice = slice::from_raw_parts_mut(piece_tx, piece_count);
        let ty_slice = slice::from_raw_parts_mut(piece_ty, piece_count);

        let mut board = prepare_board_geometry(
            coords, offsets, src_count, frames, p_src, p_ang, tx_slice, ty_slice,
        )?;
        let orig_tx = tx_slice.to_vec();
        let orig_ty = ty_slice.to_vec();

        let target_gap = gap + 0.015;
        let target_gap_sq = target_gap * target_gap;
        let min_x_lim = margin + 1e-4;
        let min_y_lim = margin + 1e-4;
        let inv_s2 = std::f64::consts::FRAC_1_SQRT_2;
        let directions = [(0.0, -1.0), (-1.0, 0.0), (-inv_s2, -inv_s2)];
        let mut total_moved = 0.0;
        let mut order: Vec<usize> = (0..piece_count).collect();
        let mut nearby: Vec<usize> = Vec::with_capacity(piece_count);

        for _ in 0..passes {
            let mut pass_moved = 0.0;
            order.sort_by(|&a, &b| {
                board.pbboxes[a][1]
                    .total_cmp(&board.pbboxes[b][1])
                    .then_with(|| board.pbboxes[a][0].total_cmp(&board.pbboxes[b][0]))
            });
            for &idx in &order {
                for &(ux, uy) in &directions {
                    let fb = board.fbounds[idx];
                    let mut max_d = f64::INFINITY;
                    if ux < 0.0 {
                        max_d = max_d.min((fb[0] - min_x_lim) / (-ux));
                    }
                    if uy < 0.0 {
                        max_d = max_d.min((fb[1] - min_y_lim) / (-uy));
                    }
                    if max_d < 0.12 {
                        continue;
                    }
                    let pb = board.pbboxes[idx];
                    let sx0 = pb[0] + ux * max_d - target_gap - 1e-4;
                    let sy0 = pb[1] + uy * max_d - target_gap - 1e-4;
                    let sx1 = pb[2] + target_gap + 1e-4;
                    let sy1 = pb[3] + target_gap + 1e-4;
                    nearby.clear();
                    for j in 0..piece_count {
                        if j != idx {
                            let ob = board.pbboxes[j];
                            if ob[2] >= sx0 && ob[0] <= sx1 && ob[3] >= sy0 && ob[1] <= sy1 {
                                nearby.push(j);
                            }
                        }
                    }
                    let lo = if nearby.is_empty() {
                        max_d
                    } else {
                        // Closest neighbors along the slide direction fail collisions first.
                        nearby.sort_by(|&a, &b| {
                            let ka = board.pbboxes[a][2] * (-ux) + board.pbboxes[a][3] * (-uy);
                            let kb = board.pbboxes[b][2] * (-ux) + board.pbboxes[b][3] * (-uy);
                            kb.total_cmp(&ka)
                        });
                        let check_clear = |dist: f64| -> bool {
                            let dx = ux * dist;
                            let dy = uy * dist;
                            let sbbox = [pb[0] + dx, pb[1] + dy, pb[2] + dx, pb[3] + dy];
                            for &j in &nearby {
                                if polygons_distance_lt_shifted(
                                    &board.polys[idx],
                                    &board.chunks[idx],
                                    sbbox,
                                    dx,
                                    dy,
                                    &board.polys[j],
                                    &board.chunks[j],
                                    board.pbboxes[j],
                                    target_gap_sq,
                                ) {
                                    return false;
                                }
                            }
                            true
                        };
                        let probe = max_d.min(0.15);
                        if !check_clear(probe) {
                            continue;
                        }
                        let mut lo = probe;
                        let mut hi = max_d;
                        if hi > lo + 0.05 {
                            let mut step = max_d.min(probe * 2.0);
                            while step < max_d && check_clear(step) {
                                lo = step;
                                step = max_d.min(step * 2.0);
                            }
                            if step == max_d && check_clear(max_d) {
                                lo = max_d;
                                hi = max_d;
                            } else {
                                hi = step;
                            }
                            for _ in 0..6 {
                                if hi - lo <= 0.05 {
                                    break;
                                }
                                let mid = 0.5 * (lo + hi);
                                if check_clear(mid) {
                                    lo = mid;
                                } else {
                                    hi = mid;
                                }
                            }
                        }
                        lo
                    };
                    if lo >= 0.10 {
                        let dx = ux * lo;
                        let dy = uy * lo;
                        tx_slice[idx] += dx;
                        ty_slice[idx] += dy;
                        for pt in &mut board.polys[idx] {
                            pt[0] += dx;
                            pt[1] += dy;
                        }
                        for cb in &mut board.chunks[idx] {
                            cb[0] += dx;
                            cb[1] += dy;
                            cb[2] += dx;
                            cb[3] += dy;
                        }
                        board.pbboxes[idx] = [pb[0] + dx, pb[1] + dy, pb[2] + dx, pb[3] + dy];
                        board.fbounds[idx] = [fb[0] + dx, fb[1] + dy, fb[2] + dx, fb[3] + dy];
                        pass_moved += lo;
                    }
                }
            }
            total_moved += pass_moved;
            if pass_moved < 0.5 {
                break;
            }
        }
        if total_moved < 0.1 {
            tx_slice.copy_from_slice(&orig_tx);
            ty_slice.copy_from_slice(&orig_ty);
            *out_total_moved = 0.0;
        } else {
            *out_total_moved = total_moved;
        }
        Ok(())
    }))
    .unwrap_or(Err(PANIC));
    finish(None, result)
}

/// Exact true-polygon bounds and pairwise spacing validator for `gap > 0`.
#[no_mangle]
pub unsafe extern "C" fn nc_validate_board(
    src_coords: *const f64,
    src_coord_count: usize,
    src_offsets: *const u32,
    src_count: usize,
    src_frames: *const f64,
    piece_src: *const u32,
    piece_angle_deg: *const f64,
    piece_tx: *const f64,
    piece_ty: *const f64,
    piece_count: usize,
    board_w: f64,
    board_h: f64,
    gap: f64,
    margin: f64,
    out_valid: *mut u32,
) -> i32 {
    let result = catch_unwind(AssertUnwindSafe(|| {
        if out_valid.is_null()
            || (out_valid as usize) % align_of::<u32>() != 0
            || !board_w.is_finite()
            || !board_h.is_finite()
            || !gap.is_finite()
            || !margin.is_finite()
            || gap <= 1e-5
            || margin < 0.0
        {
            return Err(INVALID);
        }
        *out_valid = 0;
        if piece_count == 0 {
            *out_valid = 1;
            return Ok(());
        }
        let coords = input_slice(src_coords, src_coord_count)?;
        let offsets = input_slice(src_offsets, src_count + 1)?;
        let frames = input_slice(src_frames, src_count * 4)?;
        let p_src = input_slice(piece_src, piece_count)?;
        let p_ang = input_slice(piece_angle_deg, piece_count)?;
        let p_tx = input_slice(piece_tx, piece_count)?;
        let p_ty = input_slice(piece_ty, piece_count)?;

        let board =
            prepare_board_geometry(coords, offsets, src_count, frames, p_src, p_ang, p_tx, p_ty)?;
        let min_x = margin - 1e-7;
        let min_y = margin - 1e-7;
        let max_x = board_w - margin + 1e-7;
        let max_y = board_h - margin + 1e-7;
        for p in 0..piece_count {
            let pb = board.pbboxes[p];
            let fb = board.fbounds[p];
            if pb[0] < min_x
                || pb[1] < min_y
                || pb[2] > max_x
                || pb[3] > max_y
                || fb[0] < min_x
                || fb[1] < min_y
                || fb[2] > max_x
                || fb[3] > max_y
            {
                *out_valid = 0;
                return Ok(());
            }
        }
        let min_gap = gap - 1e-6;
        let min_gap_sq = min_gap * min_gap;
        for i in 0..piece_count {
            for j in (i + 1)..piece_count {
                if polygons_distance_lt_shifted(
                    &board.polys[i],
                    &board.chunks[i],
                    board.pbboxes[i],
                    0.0,
                    0.0,
                    &board.polys[j],
                    &board.chunks[j],
                    board.pbboxes[j],
                    min_gap_sq,
                ) {
                    *out_valid = 0;
                    return Ok(());
                }
            }
        }
        *out_valid = 1;
        Ok(())
    }))
    .unwrap_or(Err(PANIC));
    finish(None, result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn worker_policy_defaults_to_all_cpus_and_accepts_arbitrary_counts() {
        for (cpus, expected) in [(0, 1), (1, 1), (3, 3), (7, 7), (8, 8), (24, 24)] {
            assert_eq!(cpu_workers(0, cpus), expected);
        }
        assert_eq!(cpu_workers(7, 8), 7);
        assert_eq!(cpu_workers(8, 8), 8);
        assert_eq!(cpu_workers(999, 8), 8);
        assert_eq!(cpu_workers(7, 1), 1);
    }

    #[test]
    fn worker_policy_reserves_memory_and_handles_unknown_availability() {
        assert_eq!(limited_workers(8, 16, None), 1);
        assert_eq!(limited_workers(8, 16, Some(400 * MIB)), 1);
        assert_eq!(limited_workers(64, 64, Some(1024 * MIB)), 24);
        assert_eq!(limited_workers(7, 16, Some(4096 * MIB)), 7);
        assert_eq!(limited_workers(64, 3, Some(4096 * MIB)), 3);
    }

    #[test]
    fn ffi_accepts_non_power_of_two_counts_and_clamps_to_host() {
        unsafe {
            for requested in [0, 3, 7, 8, u32::MAX] {
                let mut ctx = ptr::null_mut();
                assert_eq!(nc_create(requested, 0, &mut ctx), 0);
                assert_eq!(
                    (*ctx).requested_workers,
                    cpu_workers(requested as usize, available_cpu_count())
                );
                assert!(nc_worker_count(ctx) >= 1);
                assert!(nc_worker_count(ctx) as usize <= available_cpu_count());
                nc_destroy(ctx);
            }
        }
    }

    #[test]
    fn small_job_budget_reduces_worker_pool_without_losing_placements() {
        unsafe {
            let mut ctx = ptr::null_mut();
            assert_eq!(nc_create(8, 4096, &mut ctx), 0);
            let mut mask_index = 0;
            assert_eq!(
                nc_add_mask(ctx, [1_u8; 4].as_ptr(), 4, 2, 2, &mut mask_index),
                0
            );
            let config = NcPackConfig {
                cols: 4,
                rows: 4,
                lookahead: 1,
                reserved: 0,
                weight: 0.01,
                height_weight: 1.0,
            };
            let sources = [NcSource {
                first_mask: 0,
                mask_count: 8,
            }];
            let indexes = [0_u32; 8];
            let limits = [NcLimit { max_x: 2, max_y: 2 }];
            let mut quantities = [4_u64];
            assert_eq!(
                nc_pack(
                    ctx,
                    &config,
                    sources.as_ptr(),
                    1,
                    indexes.as_ptr(),
                    8,
                    limits.as_ptr(),
                    1,
                    [0_u32].as_ptr(),
                    1,
                    quantities.as_mut_ptr(),
                    1,
                    None,
                    ptr::null_mut()
                ),
                0
            );
            assert_eq!(nc_worker_count(ctx), 1);
            assert_eq!(quantities, [0]);
            assert_eq!(nc_placement_count(ctx), 4);
            nc_destroy(ctx);
        }
    }

    fn mask(width: usize, height: usize, data: &[u8]) -> Mask {
        let stride = width.div_ceil(64);
        let mut words = vec![0; stride * height];
        let mut active_rows = Vec::new();
        for y in 0..height {
            for x in 0..width {
                if data[y * width + x] != 0 {
                    words[y * stride + x / 64] |= 1 << (x % 64);
                }
            }
            if words[y * stride..(y + 1) * stride]
                .iter()
                .any(|word| *word != 0)
            {
                active_rows.push(y as u32);
            }
        }
        let (row_runs, nz_words) = Mask::build_runs(stride, &words, &active_rows).unwrap();
        Mask {
            width,
            height,
            stride,
            words,
            active_rows,
            row_runs,
            nz_words,
        }
    }

    fn naive(board: &Board, mask: &Mask, task: SearchTask) -> Option<(u32, u32)> {
        if task.origin.exhausted
            || task.limit.max_x < 0
            || task.limit.max_y < 0
            || mask.width > board.width
            || mask.height > board.height
        {
            return None;
        }
        let mx = (board.width - mask.width).min(task.limit.max_x as usize);
        let my = (board.height - mask.height).min(task.limit.max_y as usize);
        if task.origin.x as usize > mx || task.origin.y as usize > my {
            return None;
        }
        for y in task.origin.y as usize..=my {
            for x in (if y == task.origin.y as usize {
                task.origin.x as usize
            } else {
                0
            })..=mx
            {
                let mut blocked = false;
                for yy in 0..mask.height {
                    for xx in 0..mask.width {
                        let m = mask.words[yy * mask.stride + xx / 64] >> (xx % 64) & 1;
                        let b = board.words[(y + yy) * board.stride + (x + xx) / 64]
                            >> ((x + xx) % 64)
                            & 1;
                        blocked |= m & b != 0;
                    }
                }
                if !blocked {
                    return Some((x as u32, y as u32));
                }
            }
        }
        None
    }

    #[test]
    fn search_matches_bruteforce_across_word_boundaries() {
        let mut seed = 17_u64;
        let mut random = || {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed
        };
        for case in 0..350 {
            let width = 70 + (random() % 145) as usize;
            let height = 3 + (random() % 36) as usize;
            let mw = 1 + (random() % (width as u64 - 1)) as usize;
            let mh = 1 + (random() % height as u64) as usize;
            let mask_data: Vec<_> = (0..mw * mh).map(|_| (random() % 5 != 0) as u8).collect();
            let mask = mask(mw, mh, &mask_data);
            let mut board = Board::new(width, height).unwrap();
            for y in 0..height {
                for x in 0..width {
                    if random() % 97 < (case % 8) as u64 {
                        board.words[y * board.stride + x / 64] |= 1 << (x % 64);
                        if y > board.max_occ_y {
                            board.max_occ_y = y;
                        }
                        board.occupied = true;
                    }
                }
            }
            if board.occupied {
                for y in 0..height {
                    board.recompute_row_bounds(y);
                }
                board.update_pyramid_range(0, height);
            }
            let task = SearchTask {
                mask_index: 0,
                limit: NcLimit {
                    max_x: (width - mw) as i32,
                    max_y: (height - mh) as i32,
                },
                origin: Origin {
                    x: (random() % (width - mw + 1) as u64) as u32,
                    y: (random() % (height - mh + 1) as u64) as u32,
                    exhausted: false,
                },
            };
            assert_eq!(
                first_legal(&board, &mask, task),
                naive(&board, &mask, task),
                "case {case}"
            );
        }
    }

    #[test]
    fn placement_or_matches_pixels_for_every_shift() {
        let data: Vec<_> = (0..137 * 3).map(|i| (i % 7 != 0) as u8).collect();
        let mask = mask(137, 3, &data);
        for x in 0..128 {
            let mut board = Board::new(270, 5).unwrap();
            board.place(&mask, x, 1);
            for y in 0..5 {
                for xx in 0..270 {
                    let actual = (board.words[y * board.stride + xx / 64] >> (xx % 64) & 1) as u8;
                    let expected = if (1..4).contains(&y) && xx >= x && xx < x + 137 {
                        data[(y - 1) * 137 + xx - x]
                    } else {
                        0
                    };
                    assert_eq!(actual, expected, "shift={x} at {xx},{y}");
                }
            }
        }
    }

    #[test]
    fn abi_errors_are_recoverable_and_quantities_transactional() {
        unsafe {
            let mut ctx = ptr::null_mut();
            assert_eq!(nc_create(1, 16384, &mut ctx), 0);
            let mut index = 0;
            assert_eq!(nc_add_mask(ctx, [1_u8; 4].as_ptr(), 4, 2, 2, &mut index), 0);
            let config = NcPackConfig {
                cols: 4,
                rows: 4,
                lookahead: 1,
                reserved: 0,
                weight: 0.01,
                height_weight: 1.0,
            };
            let sources = [NcSource {
                first_mask: 0,
                mask_count: 1,
            }];
            let limits = [NcLimit { max_x: 2, max_y: 2 }];
            let mut qty = [7_u64];
            assert_eq!(
                nc_pack(
                    ctx,
                    &config,
                    sources.as_ptr(),
                    1,
                    [4_u32].as_ptr(),
                    1,
                    limits.as_ptr(),
                    1,
                    [0_u32].as_ptr(),
                    1,
                    qty.as_mut_ptr(),
                    1,
                    None,
                    ptr::null_mut()
                ),
                1
            );
            assert_eq!(qty, [7]);
            assert_eq!(nc_placement_count(ctx), 0);
            assert_eq!(
                nc_pack(
                    ctx,
                    &config,
                    sources.as_ptr(),
                    1,
                    [0_u32].as_ptr(),
                    1,
                    limits.as_ptr(),
                    1,
                    [0_u32].as_ptr(),
                    1,
                    qty.as_mut_ptr(),
                    1,
                    None,
                    ptr::null_mut()
                ),
                0
            );
            assert_eq!(qty, [3]);
            assert_eq!(nc_placement_count(ctx), 4);
            nc_destroy(ctx);
        }
    }

    #[test]
    fn seeded_occupancy_is_respected_and_invalid_inputs_are_transactional() {
        unsafe {
            let mut ctx = ptr::null_mut();
            assert_eq!(nc_create(2, 65536, &mut ctx), 0);
            let mut index = 0;
            assert_eq!(nc_add_mask(ctx, [1_u8; 4].as_ptr(), 4, 2, 2, &mut index), 0);
            let config = NcPackConfig {
                cols: 66,
                rows: 3,
                lookahead: 1,
                reserved: 0,
                weight: 0.01,
                height_weight: 1.0,
            };
            let sources = [NcSource {
                first_mask: 0,
                mask_count: 1,
            }];
            let limits = [NcLimit {
                max_x: 64,
                max_y: 1,
            }];
            let indexes = [0_u32];
            let mut qty = [5_u64];
            let mut seed = vec![1_u8; 66 * 3];
            // The only available 2x2 slot straddles the 64-bit word boundary.
            for y in 0..2 {
                for x in 63..65 {
                    seed[y * 66 + x] = 0;
                }
            }
            let snapshot = seed.clone();
            let call = move |seed: *const u8, len: usize, qty: &mut [u64; 1]| {
                nc_pack_seeded(
                    ctx,
                    &config,
                    sources.as_ptr(),
                    1,
                    indexes.as_ptr(),
                    1,
                    limits.as_ptr(),
                    1,
                    indexes.as_ptr(),
                    1,
                    qty.as_mut_ptr(),
                    1,
                    seed,
                    len,
                    None,
                    ptr::null_mut(),
                )
            };
            assert_eq!(call(seed.as_ptr(), seed.len(), &mut qty), 0);
            assert_eq!(qty, [4]);
            assert_eq!(nc_placement_count(ctx), 1);
            let mut placed = [NcPlacement::default()];
            assert_eq!(nc_copy_placements(ctx, placed.as_mut_ptr(), 1), 0);
            assert_eq!((placed[0].x, placed[0].y), (63, 0));
            assert_eq!(
                seed, snapshot,
                "Borrowed caller occupancy must not be modified"
            );
            for length in [0, seed.len() - 1] {
                // Only the declared length is inspected before rejecting a mismatch.
                assert_eq!(call(seed.as_ptr(), length, &mut qty), 1);
                assert_eq!(qty, [4]);
                assert_eq!(nc_placement_count(ctx), 0);
            }
            let oversized = vec![0_u8; seed.len() + 1];
            assert_eq!(call(oversized.as_ptr(), oversized.len(), &mut qty), 1);
            assert_eq!(call(ptr::null(), seed.len(), &mut qty), 1);
            seed[0] = 2;
            assert_eq!(call(seed.as_ptr(), seed.len(), &mut qty), 1);
            assert_eq!(qty, [4]);
            seed.fill(1);
            assert_eq!(call(seed.as_ptr(), seed.len(), &mut qty), 0);
            assert_eq!(qty, [4]);
            assert_eq!(nc_placement_count(ctx), 0);
            assert_eq!(call(ptr::null(), 0, &mut qty), 0);
            assert_eq!(qty, [0], "Null seed retains ABI 1 empty-board behavior");
            (*ctx).budget = (*ctx).retained_bytes() + 240;
            qty = [4];
            assert_eq!(call(seed.as_ptr(), seed.len(), &mut qty), 2);
            assert_eq!(
                qty,
                [4],
                "Seeded memory budget failure must not consume quantity"
            );
            nc_destroy(ctx);
        }
    }

    #[test]
    fn parallel_workers_preserve_result_indexes_across_generations() {
        let masks = [mask(65, 2, &[1; 130]), mask(3, 1, &[1, 0, 1])];
        let mut board = Board::new(140, 4).unwrap();
        for workers in [1, 2, 4, 7, 8] {
            let pool = WorkerPool::new(workers);
            let mut tasks = vec![SearchTask::default(); 8];
            let mut results = vec![SearchOutcome::Exhausted; 8];
            for generation in 0..24 {
                board.words.fill(0);
                board.row_first_free.fill(0);
                board.row_last_occ.fill(0);
                board.and4_words.fill(0);
                board.and4_first_free.fill(0);
                board.and4_last_occ.fill(0);
                board.words[generation % 3] = 0xf0f0_u64.rotate_left(generation as u32);
                board.occupied = true;
                board.max_occ_y = 0;
                board.recompute_row_bounds(0);
                board.update_pyramid_range(0, 4);
                for index in 0..8 {
                    tasks[index] = SearchTask {
                        mask_index: (index % 2) as u32,
                        limit: NcLimit {
                            max_x: 100,
                            max_y: 2,
                        },
                        origin: Origin {
                            x: index as u32,
                            y: 0,
                            exhausted: false,
                        },
                    };
                }
                let shared = &pool.shared;
                shared.next_task.store(0, Ordering::Relaxed);
                shared
                    .best_score_bits
                    .store(f64::INFINITY.to_bits(), Ordering::Relaxed);
                let snap = EpochSnapshot {
                    board_ptr: (&board as *const Board) as usize,
                    masks_ptr: masks.as_ptr() as usize,
                    masks_len: masks.len(),
                    tasks_ptr: tasks.as_ptr() as usize,
                    results_ptr: results.as_mut_ptr() as usize,
                    task_len: 8,
                    height_weight: 0.0,
                    weight: -1.0, // disable pruning in this raw-index equality test
                };
                {
                    let mut job = lock(&shared.job);
                    job.finished = 0;
                    job.panicked = false;
                    job.board_ptr = snap.board_ptr;
                    job.masks_ptr = snap.masks_ptr;
                    job.masks_len = snap.masks_len;
                    job.tasks_ptr = snap.tasks_ptr;
                    job.results_ptr = snap.results_ptr;
                    job.task_len = snap.task_len;
                    job.height_weight = snap.height_weight;
                    job.weight = snap.weight;
                    job.epoch += 1;
                }
                shared.ready.notify_all();
                unsafe { run_epoch_tasks(shared, snap) };
                let mut job = lock(&shared.job);
                while job.finished < pool.handles.len() {
                    job = shared.done.wait(job).unwrap();
                }
                assert!(!job.panicked);
                for index in 0..8 {
                    let task = tasks[index];
                    let got = match results[index] {
                        SearchOutcome::Found(x, y) => Some((x, y)),
                        _ => None,
                    };
                    assert_eq!(got, naive(&board, &masks[task.mask_index as usize], task));
                }
            }
        }
    }

    #[test]
    fn native_compact_and_validate_preserve_exact_gap() {
        // Two 10x10 concave L-shapes spaced generously apart, then compacted to ~3.015mm gap.
        let coords: Vec<f64> = vec![
            0.0, 0.0, 10.0, 0.0, 10.0, 4.0, 4.0, 4.0, 4.0, 10.0, 0.0, 10.0,
        ];
        let offsets: Vec<u32> = vec![0, 6];
        let frames: Vec<f64> = vec![0.0, 0.0, 10.0, 10.0];
        let piece_src = [0_u32, 0_u32];
        let piece_angle = [0.0_f64, 180.0_f64];
        let mut piece_tx = [2.0_f64, 30.0_f64];
        let mut piece_ty = [2.0_f64, 30.0_f64];
        let mut moved = 0.0_f64;
        let mut valid = 0_u32;
        unsafe {
            assert_eq!(
                nc_compact_board(
                    coords.as_ptr(),
                    coords.len(),
                    offsets.as_ptr(),
                    1,
                    frames.as_ptr(),
                    piece_src.as_ptr(),
                    piece_angle.as_ptr(),
                    piece_tx.as_mut_ptr(),
                    piece_ty.as_mut_ptr(),
                    2,
                    100.0,
                    100.0,
                    3.0,
                    0.0,
                    2,
                    &mut moved,
                ),
                0
            );
            assert!(moved > 10.0, "expected significant slide, got {moved}");
            assert_eq!(
                nc_validate_board(
                    coords.as_ptr(),
                    coords.len(),
                    offsets.as_ptr(),
                    1,
                    frames.as_ptr(),
                    piece_src.as_ptr(),
                    piece_angle.as_ptr(),
                    piece_tx.as_ptr(),
                    piece_ty.as_ptr(),
                    2,
                    100.0,
                    100.0,
                    3.0,
                    0.0,
                    &mut valid,
                ),
                0
            );
            assert_eq!(valid, 1);
            // Force overlap and verify validator catches it.
            piece_tx[1] = piece_tx[0] + 10.0;
            piece_ty[1] = piece_ty[0] + 10.0;
            assert_eq!(
                nc_validate_board(
                    coords.as_ptr(),
                    coords.len(),
                    offsets.as_ptr(),
                    1,
                    frames.as_ptr(),
                    piece_src.as_ptr(),
                    piece_angle.as_ptr(),
                    piece_tx.as_ptr(),
                    piece_ty.as_ptr(),
                    2,
                    100.0,
                    100.0,
                    3.0,
                    0.0,
                    &mut valid,
                ),
                0
            );
            assert_eq!(valid, 0);
        }
    }

    #[test]
    fn allocation_budget_failure_does_not_partially_commit_quantities() {
        unsafe {
            let mut ctx = ptr::null_mut();
            assert_eq!(nc_create(1, 1024, &mut ctx), 0);
            let mut index = 0;
            assert_eq!(nc_add_mask(ctx, [0_u8].as_ptr(), 1, 1, 1, &mut index), 0);
            let config = NcPackConfig {
                cols: 2,
                rows: 2,
                lookahead: 1,
                reserved: 0,
                weight: 0.01,
                height_weight: 1.0,
            };
            let sources = [NcSource {
                first_mask: 0,
                mask_count: 1,
            }];
            let limits = [NcLimit { max_x: 1, max_y: 1 }];
            let mut qty = [1000_u64];
            assert_eq!(
                nc_pack(
                    ctx,
                    &config,
                    sources.as_ptr(),
                    1,
                    [0_u32].as_ptr(),
                    1,
                    limits.as_ptr(),
                    1,
                    [0_u32].as_ptr(),
                    1,
                    qty.as_mut_ptr(),
                    1,
                    None,
                    ptr::null_mut()
                ),
                2
            );
            assert_eq!(qty, [1000]);
            assert_eq!(nc_placement_count(ctx), 0);
            assert!(nc_memory_used(ctx) <= 1024);
            qty[0] = 1;
            assert_eq!(
                nc_pack(
                    ctx,
                    &config,
                    sources.as_ptr(),
                    1,
                    [0_u32].as_ptr(),
                    1,
                    limits.as_ptr(),
                    1,
                    [0_u32].as_ptr(),
                    1,
                    qty.as_mut_ptr(),
                    1,
                    None,
                    ptr::null_mut()
                ),
                0
            );
            assert_eq!(qty, [0]);
            assert_eq!(nc_placement_count(ctx), 1);
            nc_destroy(ctx);
        }
    }
}
