use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    ffi::OsString,
    fs,
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{Arc, Mutex, OnceLock},
    thread,
    time::{Duration, Instant, UNIX_EPOCH},
};
use tauri::{Emitter, Manager};

#[path = "imposition_svg_content.rs"]
mod svg_content;
#[path = "imposition_svg_footprint.rs"]
mod svg_footprint;
#[path = "imposition_svg_outline.rs"]
mod svg_outline;

// Cap malformed-input diagnostics without expanding corrupt QT values. Valid
// quantities remain compact metadata for the local Python/Rust search core.
const MAX_DIAGNOSTIC_QT_IDS: usize = 4_000;
const MAX_IRREGULAR_VERTICES_PER_ITEM: usize = 4_096;
const MAX_OUTLINE_SVG_BYTES: u64 = 32 * 1024 * 1024;
static IRREGULAR_SOLVER_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static CANCELLED_REQUESTS: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
static ACTIVE_REQUEST_ID: OnceLock<Mutex<Option<String>>> = OnceLock::new();

type OutlineCacheKey = (String, u64, u128, u64, u64);
static OUTLINE_GEOMETRY_CACHE: OnceLock<Mutex<HashMap<OutlineCacheKey, ImpositionGeometry>>> =
    OnceLock::new();

fn outline_geometry_cache() -> &'static Mutex<HashMap<OutlineCacheKey, ImpositionGeometry>> {
    OUTLINE_GEOMETRY_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

#[derive(Default)]
struct OutlineTimingStats {
    calls: usize,
    mem_hits: usize,
    disk_hits: usize,
    shared_hits: usize,
    stat_ms: f64,
    open_ms: f64,
    read_ms: f64,
    parse_ms: f64,
    footprint_ms: f64,
    verify_ms: f64,
    extract_ms: f64,
    max_single_ms: f64,
    total_vertices: usize,
}

static OUTLINE_TIMING_STATS: OnceLock<Mutex<OutlineTimingStats>> = OnceLock::new();
static LAST_RUST_VALIDATE_MS: OnceLock<Mutex<f64>> = OnceLock::new();

fn outline_timing_stats() -> &'static Mutex<OutlineTimingStats> {
    OUTLINE_TIMING_STATS.get_or_init(|| Mutex::new(OutlineTimingStats::default()))
}

fn last_rust_validate_ms() -> &'static Mutex<f64> {
    LAST_RUST_VALIDATE_MS.get_or_init(|| Mutex::new(0.0))
}

fn append_rust_profile_log(
    root: &Path,
    objective: &str,
    items: usize,
    payload_bytes: usize,
    stdout_bytes: usize,
    encode_ms: f64,
    child_wall_ms: f64,
    parse_ms: f64,
) {
    if cfg!(test) || std::env::var("PRINTFLOW_NESTING_PROFILE").as_deref() == Ok("0") {
        return;
    }
    let outline = outline_timing_stats()
        .lock()
        .map(|mut stats| std::mem::take(&mut *stats))
        .unwrap_or_default();
    let validate_ms = last_rust_validate_ms()
        .lock()
        .map(|mut ms| std::mem::replace(&mut *ms, 0.0))
        .unwrap_or(0.0);
    let line = format!(
        "[RUST_HOST] objective={objective} items={items} | rustValidate={validate_ms:.1}ms encode={encode_ms:.1}ms childWall={child_wall_ms:.1}ms parseJson={parse_ms:.1}ms | payload={payload_bytes}B stdout={stdout_bytes}B | svgOutlines(calls={} memHits={} diskHits={} sharedHits={} extract={:.1}ms stat={:.1}ms open={:.1}ms read={:.1}ms parse={:.1}ms footprint={:.1}ms verify={:.1}ms maxSingle={:.1}ms vertices={})\n",
        outline.calls,
        outline.mem_hits,
        outline.disk_hits,
        outline.shared_hits,
        outline.extract_ms,
        outline.stat_ms,
        outline.open_ms,
        outline.read_ms,
        outline.parse_ms,
        outline.footprint_ms,
        outline.verify_ms,
        outline.max_single_ms,
        outline.total_vertices
    );
    if let Ok(mut file) = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(root.join("nesting-profile.log"))
    {
        let _ = file.write_all(line.as_bytes());
    }
}

pub const IMPOSITION_CANCELLED_ERROR: &str = "IMPOSITION_CANCELLED";

fn cancelled_requests() -> &'static Mutex<HashSet<String>> {
    CANCELLED_REQUESTS.get_or_init(|| Mutex::new(HashSet::new()))
}

fn active_request_slot() -> &'static Mutex<Option<String>> {
    ACTIVE_REQUEST_ID.get_or_init(|| Mutex::new(None))
}

fn mark_request_cancelled(request_id: Option<String>) -> bool {
    let target = request_id
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
        .or_else(|| active_request_slot().lock().ok().and_then(|slot| slot.clone()));
    let Some(id) = target else {
        return false;
    };
    if let Ok(mut cancelled) = cancelled_requests().lock() {
        cancelled.insert(id);
        true
    } else {
        false
    }
}

fn is_request_cancelled(request_id: Option<&str>) -> bool {
    let Some(id) = request_id.filter(|value| !value.is_empty()) else {
        return false;
    };
    cancelled_requests()
        .lock()
        .map(|cancelled| cancelled.contains(id))
        .unwrap_or(false)
}

fn clear_request_state(request_id: Option<&str>) {
    let Some(id) = request_id.filter(|value| !value.is_empty()) else {
        return;
    };
    if let Ok(mut active) = active_request_slot().lock() {
        if active.as_deref() == Some(id) {
            *active = None;
        }
    }
    if let Ok(mut cancelled) = cancelled_requests().lock() {
        cancelled.remove(id);
    }
}

struct ActiveRequestGuard {
    request_id: Option<String>,
}

impl ActiveRequestGuard {
    fn enter(request_id: Option<String>) -> Self {
        let normalized = request_id
            .map(|value| value.trim().to_owned())
            .filter(|value| !value.is_empty());
        if let Some(ref id) = normalized {
            if let Ok(mut active) = active_request_slot().lock() {
                *active = Some(id.clone());
            }
        }
        Self {
            request_id: normalized,
        }
    }
}

impl Drop for ActiveRequestGuard {
    fn drop(&mut self) {
        clear_request_state(self.request_id.as_deref());
    }
}

/// Progress is sent on a separate Tauri event so the nesting overlay can tell
/// the user which expensive stage is running while the solver continues.  A
/// worker writes the same payload as a prefixed stderr line; the desktop
/// process forwards it without mixing diagnostics into the JSON result on
/// stdout.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IrregularProgressEvent {
    pub phase: String,
    pub status: String,
    pub detail: String,
    pub completed: usize,
    pub total: usize,
    pub percent: f64,
    pub algorithm: String,
}

const IRREGULAR_PROGRESS_EVENT: &str = "imposition-progress";
const WORKER_PROGRESS_PREFIX: &str = "PRINTFLOW_PROGRESS ";

fn progress_event(
    phase: &str,
    status: &str,
    detail: impl Into<String>,
    completed: usize,
    total: usize,
    algorithm: &str,
) -> IrregularProgressEvent {
    let percent = if total > 0 {
        ((completed as f64 / total as f64) * 100.0).clamp(0.0, 100.0)
    } else if status == "completed" {
        100.0
    } else {
        0.0
    };
    IrregularProgressEvent {
        phase: phase.to_owned(),
        status: status.to_owned(),
        detail: detail.into(),
        completed,
        total,
        percent,
        algorithm: algorithm.to_owned(),
    }
}

fn emit_progress(app: Option<&tauri::AppHandle>, event: IrregularProgressEvent) {
    if let Some(app) = app {
        let _ = app.emit(IRREGULAR_PROGRESS_EVENT, event);
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NestItem {
    pub id: String,
    pub width_mm: f64,
    pub height_mm: f64,
    /// Requested copies for this base asset. Keep this on the protocol item so
    /// contour extraction and nesting only have to inspect one polygon per
    /// asset; engines expand placements after solving.
    #[serde(default = "default_quantity")]
    pub quantity: u32,
    /// Pure stroke SVGs must use separate boards from printed/fill artwork.
    #[serde(default)]
    pub line_only: bool,
    /// True when black stroke-only reference lines coexisted with red/magenta
    /// cutting contours and were excluded from the nesting polygon.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub excluded_black_ref: bool,
    #[serde(default)]
    pub polygon: Option<Vec<[f64; 2]>>,
}

fn default_quantity() -> u32 {
    1
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NestRequest {
    pub plate_width_mm: f64,
    pub plate_height_mm: f64,
    pub effective_width_mm: f64,
    pub effective_height_mm: f64,
    pub effective_right_mm: f64,
    pub spacing_mm: f64,
    /// Allow pure-stroke bases and printed artwork to share boards.
    #[serde(default)]
    pub allow_base_mixing: bool,
    pub objective: String,
    #[serde(default = "default_irregular_algorithm")]
    pub irregular_algorithm: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub template_repack: Option<TemplateRepackRequest>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub append_boards: Option<Vec<Vec<TemplateRepackPlacement>>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub initial_tail_threshold_percent: Option<u8>,
    /// None selects half the available logical CPUs; bounded again by the core.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_count: Option<u32>,
    /// Optional client-assigned ID used to cancel an in-flight background solve.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    pub items: Vec<NestItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TemplateRepackPlacement {
    pub source_id: String,
    pub x_mm: f64,
    pub y_mm: f64,
    pub rotation_deg: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TemplateRepackSeed {
    pub id: String,
    pub repeat_count: u32,
    pub placements: Vec<TemplateRepackPlacement>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TemplateRepackRequest {
    pub templates: Vec<TemplateRepackSeed>,
    pub source_template_id: String,
    pub target_template_id: String,
    pub source_slot_index: usize,
    pub target_placement: TemplateRepackPlacement,
}

fn default_irregular_algorithm() -> String {
    "local-tools".into()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NestPlacement {
    pub id: String,
    pub sheet_index: usize,
    pub x_mm: f64,
    pub y_mm: f64,
    pub width_mm: f64,
    pub height_mm: f64,
    pub rotation_deg: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NestExcludedItem {
    /// Base asset id (without a `#qt-N` suffix).  The frontend uses this id
    /// to mark the source row red while keeping all other assets in the job.
    pub id: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NestResult {
    pub placements: Vec<NestPlacement>,
    pub unplaced: Vec<String>,
    pub sheets_used: usize,
    pub utilization: f64,
    pub algorithm: String,
    /// Assets that were intentionally removed from this irregular run because
    /// their contour cannot be handled safely.  Keep this additive and
    /// defaulted so saved results remain protocol compatible.
    #[serde(default)]
    pub excluded_items: Vec<NestExcludedItem>,
    #[serde(default)]
    pub warnings: Vec<String>,
}

fn irregular_polygon_points(item: &NestItem) -> Vec<[f64; 2]> {
    // Missing outlines are invalid assets; never invent a rectangular contour.
    clean_polygon(item.polygon.clone().unwrap_or_default())
}

fn clean_polygon(mut polygon: Vec<[f64; 2]>) -> Vec<[f64; 2]> {
    polygon.dedup_by(|left, right| (left[0] - right[0]).hypot(left[1] - right[1]) <= 1e-7);
    if polygon.len() > 1
        && (polygon[0][0] - polygon[polygon.len() - 1][0])
            .hypot(polygon[0][1] - polygon[polygon.len() - 1][1])
            <= 1e-7
    {
        polygon.pop();
    }
    // Curves sampled into very short straight runs create unnecessary NFP
    // vertices. Remove collinear middle points while retaining corners.
    let mut changed = true;
    while changed && polygon.len() > 3 {
        changed = false;
        for index in 0..polygon.len() {
            let previous = polygon[(index + polygon.len() - 1) % polygon.len()];
            let current = polygon[index];
            let next = polygon[(index + 1) % polygon.len()];
            let cross = (current[0] - previous[0]) * (next[1] - current[1])
                - (current[1] - previous[1]) * (next[0] - current[0]);
            if cross.abs() <= 1e-8 {
                polygon.remove(index);
                changed = true;
                break;
            }
        }
    }
    polygon
}

fn squared_distance(left: [f64; 2], right: [f64; 2]) -> f64 {
    let dx = left[0] - right[0];
    let dy = left[1] - right[1];
    dx.mul_add(dx, dy * dy)
}

fn cross(a: [f64; 2], b: [f64; 2], c: [f64; 2]) -> f64 {
    (b[0] - a[0]).mul_add(c[1] - a[1], -(b[1] - a[1]) * (c[0] - a[0]))
}

fn on_segment(a: [f64; 2], b: [f64; 2], point: [f64; 2]) -> bool {
    const EPSILON: f64 = 1e-8;
    cross(a, b, point).abs() <= EPSILON
        && point[0] >= a[0].min(b[0]) - EPSILON
        && point[0] <= a[0].max(b[0]) + EPSILON
        && point[1] >= a[1].min(b[1]) - EPSILON
        && point[1] <= a[1].max(b[1]) + EPSILON
}

fn segments_intersect(a: [f64; 2], b: [f64; 2], c: [f64; 2], d: [f64; 2]) -> bool {
    const EPSILON: f64 = 1e-8;
    let min_ax = a[0].min(b[0]) - EPSILON;
    let max_ax = a[0].max(b[0]) + EPSILON;
    let min_ay = a[1].min(b[1]) - EPSILON;
    let max_ay = a[1].max(b[1]) + EPSILON;
    let min_cx = c[0].min(d[0]) - EPSILON;
    let max_cx = c[0].max(d[0]) + EPSILON;
    let min_cy = c[1].min(d[1]) - EPSILON;
    let max_cy = c[1].max(d[1]) + EPSILON;
    if max_ax < min_cx || max_cx < min_ax || max_ay < min_cy || max_cy < min_ay {
        return false;
    }
    let ab_c = cross(a, b, c);
    let ab_d = cross(a, b, d);
    let cd_a = cross(c, d, a);
    let cd_b = cross(c, d, b);
    (ab_c.abs() <= EPSILON && on_segment(a, b, c))
        || (ab_d.abs() <= EPSILON && on_segment(a, b, d))
        || (cd_a.abs() <= EPSILON && on_segment(c, d, a))
        || (cd_b.abs() <= EPSILON && on_segment(c, d, b))
        || ((ab_c > EPSILON && ab_d < -EPSILON || ab_c < -EPSILON && ab_d > EPSILON)
            && (cd_a > EPSILON && cd_b < -EPSILON || cd_a < -EPSILON && cd_b > EPSILON))
}

fn has_self_intersection(polygon: &[[f64; 2]]) -> bool {
    // SVG outlines are normally a few hundred points. For an unusually dense
    // path, the vertex limit remains the primary guard; chunked 16-edge AABBs
    // keep exact self-intersection checks near-linear instead of quadratic.
    const CHUNK: usize = 16;
    const EPSILON: f64 = 1e-8;
    let count = polygon.len().min(2_048);
    if count < 4 {
        return false;
    }
    let chunk_count = count.div_ceil(CHUNK);
    let mut chunks = Vec::with_capacity(chunk_count);
    for c in 0..chunk_count {
        let start = c * CHUNK;
        let end = (start + CHUNK).min(count);
        let mut x0 = f64::INFINITY;
        let mut y0 = f64::INFINITY;
        let mut x1 = f64::NEG_INFINITY;
        let mut y1 = f64::NEG_INFINITY;
        for idx in start..end {
            let a = polygon[idx];
            let b = polygon[if idx + 1 < count { idx + 1 } else { 0 }];
            x0 = x0.min(a[0]).min(b[0]);
            y0 = y0.min(a[1]).min(b[1]);
            x1 = x1.max(a[0]).max(b[0]);
            y1 = y1.max(a[1]).max(b[1]);
        }
        chunks.push([x0 - EPSILON, y0 - EPSILON, x1 + EPSILON, y1 + EPSILON]);
    }
    for c1 in 0..chunk_count {
        let b1 = chunks[c1];
        let s1 = c1 * CHUNK;
        let e1 = (s1 + CHUNK).min(count);
        for c2 in c1..chunk_count {
            let b2 = chunks[c2];
            if b1[2] < b2[0] || b2[2] < b1[0] || b1[3] < b2[1] || b2[3] < b1[1] {
                continue;
            }
            let s2 = c2 * CHUNK;
            let e2 = (s2 + CHUNK).min(count);
            for first in s1..e1 {
                let first_next = if first + 1 < count { first + 1 } else { 0 };
                let second_start = if c1 == c2 { first + 1 } else { s2 };
                for second in second_start..e2 {
                    let second_next = if second + 1 < count { second + 1 } else { 0 };
                    if first == second || first_next == second || second_next == first {
                        continue;
                    }
                    if segments_intersect(
                        polygon[first],
                        polygon[first_next],
                        polygon[second],
                        polygon[second_next],
                    ) {
                        return true;
                    }
                }
            }
        }
    }
    false
}

fn normalized_polygon(points: Vec<[f64; 2]>, id: &str) -> Result<Vec<[f64; 2]>, String> {
    if points.iter().any(|[x, y]| !x.is_finite() || !y.is_finite()) {
        return Err(format!("图片 {id} 的 SVG 轮廓包含无效坐标"));
    }
    let mut cleaned = Vec::with_capacity(points.len());
    for point in points {
        if cleaned
            .last()
            .map(|last| squared_distance(*last, point) <= 1e-12)
            .unwrap_or(false)
        {
            continue;
        }
        cleaned.push(point);
    }
    if cleaned.len() > 1 && squared_distance(cleaned[0], *cleaned.last().unwrap()) <= 1e-12 {
        cleaned.pop();
    }
    if cleaned.len() < 3 {
        return Err(format!("图片 {id} 的 SVG 轮廓退化，无法异形拼版"));
    }
    // Self-intersection validation is intentionally quadratic. Reject rings
    // beyond the checked window instead of allowing an unchecked tail into
    // the native Clipper/NFP code.
    if cleaned.len() > 2_048 {
        return Err(format!(
            "图片 {id} 的 SVG 轮廓点数超过安全校验上限，无法异形拼版"
        ));
    }
    if has_self_intersection(&cleaned) {
        return Err(format!("图片 {id} 的 SVG 轮廓存在自交，无法异形拼版"));
    }
    if polygon_area(&cleaned) <= 1e-8 {
        return Err(format!("图片 {id} 的 SVG 轮廓退化，无法异形拼版"));
    }
    // Native nesters receive a local contour whose lower-left bound is the
    // origin. SVG artwork is frequently authored around its visual centre
    // (negative coordinates are valid SVG), but passing that raw offset into a
    // fresh batch can make every candidate appear outside the sheet.
    let min_x = cleaned
        .iter()
        .map(|[x, _]| *x)
        .fold(f64::INFINITY, f64::min);
    let min_y = cleaned
        .iter()
        .map(|[_, y]| *y)
        .fold(f64::INFINITY, f64::min);
    Ok(cleaned
        .into_iter()
        .map(|[x, y]| [x - min_x, y - min_y])
        .collect())
}

fn qt_instance_id(base_id: &str, ordinal: usize) -> String {
    if ordinal == 0 {
        base_id.to_owned()
    } else {
        format!("{base_id}#qt-{}", ordinal + 1)
    }
}

#[cfg(test)]
pub fn pack_irregular(request: NestRequest) -> Result<NestResult, String> {
    pack_irregular_with_progress(request, None)
}

#[cfg(test)]
fn pack_irregular_with_progress(
    request: NestRequest,
    progress: Option<&dyn Fn(IrregularProgressEvent)>,
) -> Result<NestResult, String> {
    pack_irregular_at_resource(request, progress, None)
}

fn pack_irregular_at_resource(
    request: NestRequest,
    progress: Option<&dyn Fn(IrregularProgressEvent)>,
    resource_dir: Option<&Path>,
) -> Result<NestResult, String> {
    if is_request_cancelled(request.request_id.as_deref()) {
        clear_request_state(request.request_id.as_deref());
        return Err(IMPOSITION_CANCELLED_ERROR.into());
    }
    let _solver_guard = IRREGULAR_SOLVER_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .map_err(|_| "异形拼版计算锁已损坏".to_string())?;
    let _active_request = ActiveRequestGuard::enter(request.request_id.clone());
    if is_request_cancelled(request.request_id.as_deref()) {
        return Err(IMPOSITION_CANCELLED_ERROR.into());
    }
    if request.irregular_algorithm != "local-tools" {
        return Err(format!(
            "不支持的拼版算法：{}；当前仅支持本地拼版",
            request.irregular_algorithm
        ));
    }
    let algorithm = request.irregular_algorithm.clone();
    if let Some(report) = progress {
        report(progress_event(
            "validating",
            "running",
            "正在校验图片尺寸和 SVG 轮廓",
            0,
            request.items.len(),
            &algorithm,
        ));
    }
    // An invalid SVG should remove only that asset from the irregular job.
    // Keeping malformed rings in the request used to make the whole job fall
    // back to rectangles, which both wasted memory and rendered the bad asset
    // on top of otherwise valid placements.
    let t_validate = Instant::now();
    let mut valid_request = request.clone();
    let mut invalid_ids = Vec::new();
    let mut invalid_excluded = Vec::<NestExcludedItem>::new();
    valid_request.items.retain(|item| {
        if item.quantity == 0 {
            return false;
        }
        let valid_dimensions = item.width_mm.is_finite()
            && item.height_mm.is_finite()
            && item.width_mm > 0.0
            && item.height_mm > 0.0;
        let outline_reason = match normalized_polygon(irregular_polygon_points(item), &item.id) {
            Ok(polygon)
                if polygon.len() <= MAX_IRREGULAR_VERTICES_PER_ITEM
                    && polygon_area(&polygon) >= 0.0001 =>
            {
                None
            }
            Ok(_) => Some(format!(
                "图片 {} 的 SVG 轮廓点数或面积不满足异形拼版要求",
                item.id
            )),
            Err(error) => Some(error),
        };
        if valid_dimensions && outline_reason.is_none() {
            true
        } else {
            // Keep malformed assets out of the native solver, but cap the
            // diagnostic expansion. A corrupt QT value must never allocate
            // millions of IDs just to paint one row red in the sidebar.
            let available = MAX_DIAGNOSTIC_QT_IDS.saturating_sub(invalid_ids.len());
            let count = (item.quantity as usize).min(available);
            invalid_ids.extend((0..count).map(|ordinal| qt_instance_id(&item.id, ordinal)));
            invalid_excluded.push(NestExcludedItem {
                id: item.id.clone(),
                reason: outline_reason
                    .unwrap_or_else(|| format!("图片 {} 的尺寸无效，已跳过该图片", item.id)),
            });
            false
        }
    });
    if let Ok(mut ms) = last_rust_validate_ms().lock() {
        *ms = t_validate.elapsed().as_secs_f64() * 1000.0;
    }
    // A normal job may exclude an invalid asset. An edit transaction must be
    // all-or-nothing: filtering a source here would violate its complete QT.
    if request.template_repack.is_some() && !invalid_excluded.is_empty() {
        return Err(format!(
            "跨方案重排包含无效图片，原方案保持不变：{}",
            invalid_excluded
                .iter()
                .map(|item| item.id.as_str())
                .collect::<Vec<_>>()
                .join("、")
        ));
    }
    if let Some(report) = progress {
        report(progress_event(
            "nesting",
            "running",
            "正在使用真实轮廓计算异形排版",
            0,
            valid_request.items.len(),
            &algorithm,
        ));
    }
    let mut result = if valid_request.items.is_empty() {
        NestResult {
            placements: Vec::new(),
            unplaced: Vec::new(),
            sheets_used: 0,
            utilization: 0.0,
            algorithm: "tools/local".into(),
            excluded_items: Vec::new(),
            warnings: Vec::new(),
        }
    } else {
        pack_local_irregular(valid_request, progress, resource_dir)?
    };
    if let Some(report) = progress {
        report(progress_event(
            "finalizing",
            "running",
            "正在整理板材、放置位置和未放置图片",
            result.placements.len(),
            result.placements.len() + result.unplaced.len(),
            &algorithm,
        ));
    }
    if !invalid_ids.is_empty() {
        let invalid_count = invalid_ids.len();
        let invalid_assets = invalid_ids
            .iter()
            .map(|id| id.split("#qt-").next().unwrap_or(id.as_str()).to_owned())
            .collect::<HashSet<_>>()
            .into_iter()
            .collect::<Vec<_>>();
        let mut invalid_assets = invalid_assets;
        invalid_assets.sort();
        result.unplaced.extend(invalid_ids);
        result.algorithm = format!(
            "{}（已跳过 {} 张无效 SVG 轮廓：{}）",
            result.algorithm,
            invalid_count,
            invalid_assets.join(",")
        );
    }
    result.excluded_items.extend(invalid_excluded);
    result
        .excluded_items
        .sort_by(|left, right| left.id.cmp(&right.id));
    result
        .excluded_items
        .dedup_by(|left, right| left.id == right.id);
    if !result.excluded_items.is_empty() {
        result.warnings.push(format!(
            "{} 个图片因轮廓无法安全异形拼版而跳过，其余图片继续计算",
            result.excluded_items.len()
        ));
    }
    Ok(result)
}

const LOCAL_NESTING_ADAPTER: &str = "src-tauri/src/imposition/local_nesting/local_tools_engine.py";

fn local_tool_root(resource_dir: Option<&Path>) -> Option<std::path::PathBuf> {
    let development = cfg!(debug_assertions);
    let explicit_root = development
        .then(|| std::env::var_os("PRINTFLOW_NESTING_ROOT").map(std::path::PathBuf::from))
        .flatten();
    let source_root = Path::new(env!("CARGO_MANIFEST_DIR")).parent();
    let cwd = std::env::current_dir().ok();
    let executable = std::env::current_exe().ok();
    let candidates = local_tool_candidates(
        development,
        explicit_root.as_deref(),
        source_root,
        cwd.as_deref(),
        executable.as_deref(),
        resource_dir,
    );
    find_local_tool_root(&candidates)
}

// Keep mode-dependent path policy independent of process environment so tests
// can cover stale bundle directories without changing global cwd or env vars.
fn local_tool_candidates(
    development: bool,
    explicit_root: Option<&Path>,
    source_root: Option<&Path>,
    cwd: Option<&Path>,
    executable: Option<&Path>,
    resource_dir: Option<&Path>,
) -> Vec<std::path::PathBuf> {
    let mut candidates = Vec::new();
    if development {
        if let Some(root) = explicit_root {
            candidates.push(root.to_path_buf());
        }
        // Development can be launched with an arbitrary cwd (including the
        // binary directory). The compiled checkout is more reliable than cwd.
        if let Some(root) = source_root {
            candidates.push(root.to_path_buf());
        }
        if let Some(cwd) = cwd {
            candidates.push(cwd.to_path_buf());
            if let Some(parent) = cwd.parent() {
                candidates.push(parent.to_path_buf());
            }
        }
        // Never silently execute an old build's bundled algorithm in dev.
    } else {
        if let Some(directory) = resource_dir {
            candidates.push(directory.join("imposition-runtime"));
        }
        if let Some(parent) = executable.and_then(Path::parent) {
            candidates.push(parent.join("imposition-runtime"));
            candidates.push(parent.join("resources/imposition-runtime"));
        }
    }
    candidates
}

fn find_local_tool_root(candidates: &[std::path::PathBuf]) -> Option<std::path::PathBuf> {
    candidates
        .iter()
        .find(|root| root.join(LOCAL_NESTING_ADAPTER).is_file())
        .cloned()
}

fn local_python(root: &Path) -> Option<std::path::PathBuf> {
    let portable = root.join(".tools/nesting/python/python.exe");
    if portable.is_file() {
        return Some(portable);
    }
    if cfg!(debug_assertions) {
        if let Ok(value) = std::env::var("PRINTFLOW_NESTING_PYTHON") {
            let path = std::path::PathBuf::from(value);
            if path.is_file() {
                return Some(path);
            }
        }
    }
    if !cfg!(debug_assertions) {
        return None;
    }
    let candidates = [
        root.join(".tools/nesting/.venv/Scripts/python.exe"),
        root.join(".tools/nesting/.venv/bin/python"),
        root.join(".tools/nesting/python.exe"),
    ];
    candidates
        .into_iter()
        .find(|path| path.is_file())
        .or_else(|| Some(std::path::PathBuf::from("python")))
}

fn parse_local_result(stdout: &[u8], algorithm: &str) -> Result<NestResult, String> {
    let value: serde_json::Value = serde_json::from_slice(stdout)
        .map_err(|error| format!("{algorithm} 适配器输出不是有效 JSON：{error}"))?;
    if value.get("ok").and_then(serde_json::Value::as_bool) == Some(false) {
        let message = value
            .get("error")
            .and_then(|error| error.get("message"))
            .and_then(serde_json::Value::as_str)
            .unwrap_or("适配器返回失败")
            .to_owned();
        return Err(format!("{algorithm}：{message}"));
    }
    let result = value.get("result").cloned().unwrap_or(value);
    let parsed: NestResult = serde_json::from_value(result)
        .map_err(|error| format!("{algorithm} 结果字段不符合拼版协议：{error}"))?;
    if parsed.algorithm.contains("unavailable") {
        return Err(format!("{algorithm} 当前运行时不可用"));
    }
    if parsed.placements.iter().any(|placement| {
        !placement.x_mm.is_finite()
            || !placement.y_mm.is_finite()
            || !placement.width_mm.is_finite()
            || !placement.height_mm.is_finite()
            || placement.width_mm <= 0.0
            || placement.height_mm <= 0.0
    }) {
        return Err(format!("{algorithm} 返回了无效的图片位置或尺寸"));
    }
    Ok(parsed)
}

fn pack_local_irregular(
    request: NestRequest,
    progress: Option<&dyn Fn(IrregularProgressEvent)>,
    resource_dir: Option<&Path>,
) -> Result<NestResult, String> {
    let algorithm = request.irregular_algorithm.clone();
    let root = local_tool_root(resource_dir).ok_or_else(|| {
        format!("{algorithm} 安装包缺少本地拼版运行组件，请使用包含拼版运行时的安装包重新安装")
    })?;
    pack_local_irregular_at_root(request, progress, &root)
}

fn pack_local_irregular_at_root(
    request: NestRequest,
    progress: Option<&dyn Fn(IrregularProgressEvent)>,
    root: &Path,
) -> Result<NestResult, String> {
    let algorithm = request.irregular_algorithm.clone();
    let python =
        local_python(root).ok_or_else(|| format!("{algorithm} 适配器未找到 Python 运行时"))?;
    #[cfg(debug_assertions)]
    log::info!(
        target: "printflow::nesting",
        "开发拼版运行时：{}；Python：{}",
        root.display(),
        python.display()
    );
    let script = root.join(LOCAL_NESTING_ADAPTER);
    if !script.is_file() {
        return Err(format!(
            "{algorithm} 适配器脚本不存在：{}",
            script.display()
        ));
    }
    let objective_label = request.objective.clone();
    let item_count = request.items.len();
    let t_encode = Instant::now();
    let payload = serde_json::to_vec(&serde_json::json!({
        "engine": "local-tools",
        "request": request,
    }))
    .map_err(|error| error.to_string())?;
    let encode_ms = t_encode.elapsed().as_secs_f64() * 1000.0;
    let payload_bytes = payload.len();
    let mut command = Command::new(python);
    crate::imposition_compute::configure_search_threads(&mut command, request.thread_count);
    command
        .arg("-X")
        .arg("utf8")
        .arg("-B")
        .arg(script)
        .current_dir(&root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    if is_request_cancelled(request.request_id.as_deref()) {
        return Err(IMPOSITION_CANCELLED_ERROR.into());
    }
    let t_child = Instant::now();
    let mut child = command
        .spawn()
        .map_err(|error| format!("{algorithm} 适配器启动失败：{error}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(&payload)
            .map_err(|error| format!("{algorithm} 适配器输入失败：{error}"))?;
    }
    // Adapters may legitimately take longer for large true-shape jobs. Do not
    // impose a wall-clock kill here; the UI receives stage events while this
    // process is running and keeps the calculation state visible.
    let output = collect_adapter_output(child, &algorithm, request.request_id.as_deref(), progress)?;
    let child_wall_ms = t_child.elapsed().as_secs_f64() * 1000.0;
    if !output.status.success() && output.stdout.is_empty() {
        let detail = String::from_utf8_lossy(&output.stderr);
        return Err(format!("{algorithm} 适配器退出失败：{}", detail.trim()));
    }
    let t_parse = Instant::now();
    let parsed = parse_local_result(&output.stdout, &algorithm);
    let parse_ms = t_parse.elapsed().as_secs_f64() * 1000.0;
    append_rust_profile_log(
        root,
        &objective_label,
        item_count,
        payload_bytes,
        output.stdout.len(),
        encode_ms,
        child_wall_ms,
        parse_ms,
    );
    parsed
}

fn collect_adapter_output(
    mut child: std::process::Child,
    algorithm: &str,
    request_id: Option<&str>,
    progress: Option<&dyn Fn(IrregularProgressEvent)>,
) -> Result<std::process::Output, String> {
    // Drain both pipes before waiting: a large QT result can fill the Windows
    // pipe buffer and otherwise deadlock a successfully completed solver.
    let mut stdout = child.stdout.take().ok_or("适配器输出管道不可用")?;
    let stderr = child.stderr.take().ok_or("适配器错误管道不可用")?;
    let stdout_reader = thread::spawn(move || {
        let mut bytes = Vec::new();
        stdout.read_to_end(&mut bytes).map(|_| bytes)
    });
    let (progress_tx, progress_rx) = std::sync::mpsc::channel();
    let stderr_reader = thread::spawn(move || {
        let mut reader = BufReader::new(stderr);
        let mut bytes = Vec::new();
        let mut line = String::new();
        loop {
            line.clear();
            if reader.read_line(&mut line)? == 0 {
                break;
            }
            if let Some(payload) = line.trim().strip_prefix(WORKER_PROGRESS_PREFIX) {
                if let Ok(event) = serde_json::from_str::<IrregularProgressEvent>(payload) {
                    let _ = progress_tx.send(event);
                    continue;
                }
            }
            bytes.extend_from_slice(line.as_bytes());
        }
        Ok::<_, std::io::Error>(bytes)
    });
    let status = loop {
        for event in progress_rx.try_iter() {
            if let Some(report) = progress {
                report(event);
            }
        }
        if is_request_cancelled(request_id) {
            let _ = child.kill();
            let _ = child.wait();
            let _ = stdout_reader.join();
            let _ = stderr_reader.join();
            return Err(IMPOSITION_CANCELLED_ERROR.into());
        }
        if let Some(status) = child
            .try_wait()
            .map_err(|error| format!("{algorithm} 适配器状态读取失败：{error}"))?
        {
            break status;
        }
        thread::sleep(Duration::from_millis(25));
    };
    let stdout = stdout_reader
        .join()
        .map_err(|_| "适配器输出线程异常")?
        .map_err(|error| format!("读取适配器输出失败：{error}"))?;
    let stderr = stderr_reader
        .join()
        .map_err(|_| "适配器错误线程异常")?
        .map_err(|error| format!("读取适配器错误失败：{error}"))?;
    for event in progress_rx.try_iter() {
        if let Some(report) = progress {
            report(event);
        }
    }
    Ok(std::process::Output {
        status,
        stdout,
        stderr,
    })
}

fn polygon_area(polygon: &[[f64; 2]]) -> f64 {
    polygon
        .iter()
        .enumerate()
        .map(|(index, point)| {
            let next = polygon[(index + 1) % polygon.len()];
            point[0] * next[1] - next[0] * point[1]
        })
        .sum::<f64>()
        .abs()
        / 2.0
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImpositionGeometry {
    polygon: Vec<[f64; 2]>,
    line_only: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    excluded_black_ref: bool,
}

// Bump whenever the extracted outline can change for an unchanged SVG.
// v3: loose cutting lines survive layer splitting. v4: red/magenta die lines
// are verified independently of other artwork vectors, allowing normal print bleed.
// v5: verify large multi-layer PNG exports without reusing their old bitmap frames.
// v6: account for renderer clipping in large split SVGs.
const OUTLINE_DISK_CACHE_VERSION: &str = "v6";
const OUTLINE_DISK_CACHE_MAX_FILES: usize = 2_048;

fn outline_disk_cache_dir() -> PathBuf {
    #[cfg(windows)]
    if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") {
        return PathBuf::from(local_app_data)
            .join("PrintFlow")
            .join("imposition-outlines-v1");
    }
    std::env::temp_dir().join("printflow-imposition-outlines-v1")
}

/// Content-addressed SVGs published by `cloud::resources::put` use a 64-hex SHA-256 stem.
fn sha256_svg_stem(path: &Path) -> Option<String> {
    if !path
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("svg"))
    {
        return None;
    }
    let stem = path.file_stem()?.to_str()?;
    if stem.len() == 64 && stem.bytes().all(|b| b.is_ascii_hexdigit()) {
        Some(stem.to_ascii_lowercase())
    } else {
        None
    }
}

fn outline_sha256_cache_filename(
    sha256_stem: &str,
    len: u64,
    width_bits: u64,
    height_bits: u64,
) -> String {
    let mut hasher = Sha256::new();
    hasher.update(OUTLINE_DISK_CACHE_VERSION.as_bytes());
    hasher.update(b"\0sha256\0");
    hasher.update(sha256_stem.as_bytes());
    hasher.update(b"\0");
    hasher.update(len.to_le_bytes());
    hasher.update(width_bits.to_le_bytes());
    hasher.update(height_bits.to_le_bytes());
    format!("{:x}.json", hasher.finalize())
}

fn outline_cache_filename(key: &OutlineCacheKey) -> (String, bool) {
    if let Some(stem) = sha256_svg_stem(Path::new(&key.0)) {
        return (
            outline_sha256_cache_filename(&stem, key.1, key.3, key.4),
            true,
        );
    }
    let mut hasher = Sha256::new();
    hasher.update(OUTLINE_DISK_CACHE_VERSION.as_bytes());
    hasher.update(b"\0path\0");
    hasher.update(key.0.as_bytes());
    hasher.update(b"\0");
    hasher.update(key.1.to_le_bytes());
    hasher.update(key.2.to_le_bytes());
    hasher.update(key.3.to_le_bytes());
    hasher.update(key.4.to_le_bytes());
    (format!("{:x}.json", hasher.finalize()), false)
}

fn shared_outline_cache_dir(file_path: &Path) -> Option<PathBuf> {
    if cfg!(test) {
        return None;
    }
    for ancestor in file_path.ancestors() {
        if ancestor
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.eq_ignore_ascii_case("SVGhistory"))
        {
            let tasks_dir = ancestor.parent()?.join("imposition-tasks");
            static EXISTS_CACHE: OnceLock<Mutex<HashMap<PathBuf, (Instant, bool)>>> =
                OnceLock::new();
            let cache = EXISTS_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
            let now = Instant::now();
            if let Ok(map) = cache.lock() {
                if let Some(&(checked_at, exists)) = map.get(&tasks_dir) {
                    if now.duration_since(checked_at) <= Duration::from_secs(30) {
                        return exists.then(|| tasks_dir.join("outline-cache-v1"));
                    }
                }
            }
            let exists = tasks_dir.is_dir();
            if let Ok(mut map) = cache.lock() {
                map.insert(tasks_dir.clone(), (Instant::now(), exists));
            }
            return exists.then(|| tasks_dir.join("outline-cache-v1"));
        }
    }
    None
}

fn decode_cached_outline(bytes: &[u8]) -> Option<ImpositionGeometry> {
    let geom: ImpositionGeometry = serde_json::from_slice(bytes).ok()?;
    if geom.polygon.len() >= 3 && geom.polygon.len() <= MAX_IRREGULAR_VERTICES_PER_ITEM {
        Some(geom)
    } else {
        None
    }
}

fn read_outline_disk_cache(filename: &str) -> Option<ImpositionGeometry> {
    if cfg!(test) {
        return None;
    }
    let bytes = fs::read(outline_disk_cache_dir().join(filename)).ok()?;
    decode_cached_outline(&bytes)
}

fn write_outline_disk_cache(filename: &str, geom: &ImpositionGeometry) {
    if cfg!(test) {
        return;
    }
    let dir = outline_disk_cache_dir();
    if fs::create_dir_all(&dir).is_err() {
        return;
    }
    let target = dir.join(filename);
    if let Ok(encoded) = serde_json::to_vec(geom) {
        if let Ok(mut tmp) = tempfile::NamedTempFile::new_in(&dir) {
            if tmp.write_all(&encoded).is_ok() {
                let _ = tmp.persist(&target);
            }
        }
    }
    // Periodically bound cache directory size without scanning on every write.
    static OUTLINE_DISK_WRITES: std::sync::atomic::AtomicUsize =
        std::sync::atomic::AtomicUsize::new(0);
    if OUTLINE_DISK_WRITES.fetch_add(1, std::sync::atomic::Ordering::Relaxed) % 64 != 0 {
        return;
    }
    if let Ok(entries) = fs::read_dir(&dir) {
        let mut files: Vec<_> = entries
            .flatten()
            .filter_map(|entry| {
                let path = entry.path();
                if path.extension().and_then(|e| e.to_str()) != Some("json") {
                    return None;
                }
                let mtime = entry.metadata().ok()?.modified().ok()?;
                Some((path, mtime))
            })
            .collect();
        if files.len() > OUTLINE_DISK_CACHE_MAX_FILES {
            files.sort_by_key(|item| item.1);
            let remove_count = files.len() - OUTLINE_DISK_CACHE_MAX_FILES;
            for (path, _) in files.into_iter().take(remove_count) {
                let _ = fs::remove_file(path);
            }
        }
    }
}

fn read_shared_outline_cache(shared_dir: &Path, filename: &str) -> Option<ImpositionGeometry> {
    if cfg!(test) {
        return None;
    }
    // Check the directory listing via `dir_meta_cache` (1 SMB call per 10s) so
    // misses cost 0 extra SMB round-trips.
    let target = shared_dir.join(filename);
    if !dir_contains_cached(shared_dir, filename) {
        return None;
    }
    let bytes = fs::read(target).ok()?;
    decode_cached_outline(&bytes)
}

fn write_shared_outline_cache(shared_dir: &Path, filename: &str, geom: &ImpositionGeometry) {
    if cfg!(test) {
        return;
    }
    if fs::create_dir_all(shared_dir).is_err() {
        return;
    }
    let target = shared_dir.join(filename);
    if let Ok(encoded) = serde_json::to_vec(geom) {
        let len = encoded.len() as u64;
        if let Ok(mut tmp) = tempfile::NamedTempFile::new_in(shared_dir) {
            if tmp.write_all(&encoded).is_ok() && tmp.persist(&target).is_ok() {
                record_dir_meta_entry(shared_dir, filename, len);
            }
        }
    }
}

/// Pre-extract outlines from local SSD temp SVGs right after `reviews::submit`
/// uploads them to shared storage, populating both local and shared caches with
/// zero SMB SVG downloads.
pub fn spawn_outline_prewarm_from_local(
    temp_dir: tempfile::TempDir,
    items: Vec<(PathBuf, String, u64, f64, f64)>,
    shared_cache_dir: PathBuf,
) {
    if cfg!(test) || items.is_empty() {
        return;
    }
    let _ = thread::Builder::new()
        .name("outline-prewarm".into())
        .spawn(move || {
            let _keep_alive = temp_dir;
            let worker_count = items.len().min(2);
            let next_idx = std::sync::atomic::AtomicUsize::new(0);
            thread::scope(|scope| {
                for _ in 0..worker_count {
                    scope.spawn(|| loop {
                        let idx = next_idx.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                        if idx >= items.len() {
                            break;
                        }
                        let (ref local_path, ref sha256_stem, len, width_mm, height_mm) =
                            items[idx];
                        let filename = outline_sha256_cache_filename(
                            sha256_stem,
                            len,
                            width_mm.to_bits(),
                            height_mm.to_bits(),
                        );
                        if read_outline_disk_cache(&filename).is_some()
                            && dir_contains_cached(&shared_cache_dir, &filename)
                        {
                            continue;
                        }
                        if let Ok((geom, _)) =
                            extract_svg_geometry_profiled(local_path, width_mm, height_mm, Some(len))
                        {
                            write_outline_disk_cache(&filename, &geom);
                            write_shared_outline_cache(&shared_cache_dir, &filename, &geom);
                        }
                    });
                }
            });
        });
}

#[derive(Default)]
struct ExtractSubTimings {
    open_ms: f64,
    read_ms: f64,
    parse_ms: f64,
    footprint_ms: f64,
    verify_ms: f64,
}

struct DirMetaEntry {
    fetched_at: Instant,
    files: HashMap<OsString, (u64, u128)>,
}

const DIR_META_TTL: Duration = Duration::from_secs(10);

fn dir_meta_cache() -> &'static Mutex<HashMap<PathBuf, DirMetaEntry>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, DirMetaEntry>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn dir_meta_lock(dir: &Path) -> Arc<Mutex<()>> {
    static LOCKS: OnceLock<Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>> = OnceLock::new();
    let map = LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = map.lock().unwrap_or_else(|e| e.into_inner());
    if guard.len() > 256 {
        guard.clear();
    }
    guard
        .entry(dir.to_path_buf())
        .or_insert_with(|| Arc::new(Mutex::new(())))
        .clone()
}

fn normalize_dir_lookup_key(name: &std::ffi::OsStr) -> OsString {
    #[cfg(windows)]
    {
        OsString::from(name.to_string_lossy().to_ascii_lowercase())
    }
    #[cfg(not(windows))]
    {
        name.to_os_string()
    }
}

fn ensure_dir_meta_loaded(dir: &Path) {
    let now = Instant::now();
    if let Ok(cache) = dir_meta_cache().lock() {
        if let Some(entry) = cache.get(dir) {
            if now.duration_since(entry.fetched_at) <= DIR_META_TTL {
                return;
            }
        }
    }
    let lock = dir_meta_lock(dir);
    let _dir_guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    let now = Instant::now();
    if let Ok(cache) = dir_meta_cache().lock() {
        if let Some(entry) = cache.get(dir) {
            if now.duration_since(entry.fetched_at) <= DIR_META_TTL {
                return;
            }
        }
    }
    let mut files = HashMap::new();
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            if let Ok(meta) = entry.metadata() {
                let mtime_ns = meta
                    .modified()
                    .ok()
                    .and_then(|ts| ts.duration_since(UNIX_EPOCH).ok())
                    .map(|dur| dur.as_nanos())
                    .unwrap_or(0);
                let map_key = normalize_dir_lookup_key(&entry.file_name());
                files.insert(map_key, (meta.len(), mtime_ns));
            }
        }
    }
    if let Ok(mut cache) = dir_meta_cache().lock() {
        if cache.len() >= 128 {
            cache.clear();
        }
        cache.insert(
            dir.to_path_buf(),
            DirMetaEntry {
                fetched_at: Instant::now(),
                files,
            },
        );
    }
}

fn dir_contains_cached(dir: &Path, filename: &str) -> bool {
    ensure_dir_meta_loaded(dir);
    let key = normalize_dir_lookup_key(std::ffi::OsStr::new(filename));
    dir_meta_cache()
        .lock()
        .ok()
        .and_then(|cache| cache.get(dir).map(|entry| entry.files.contains_key(&key)))
        .unwrap_or(false)
}

fn record_dir_meta_entry(dir: &Path, filename: &str, len: u64) {
    let key = normalize_dir_lookup_key(std::ffi::OsStr::new(filename));
    if let Ok(mut cache) = dir_meta_cache().lock() {
        if let Some(entry) = cache.get_mut(dir) {
            entry.files.insert(key, (len, 0));
        }
    }
}

/// Batch-stat a directory once with `fs::read_dir` (1 SMB QUERY_DIRECTORY call
/// per folder instead of N individual `CreateFileW` metadata round-trips).
fn cached_file_len_mtime(file_path: &Path) -> Option<(u64, u128)> {
    if !cfg!(test) {
        if let (Some(parent), Some(name)) = (file_path.parent(), file_path.file_name()) {
            ensure_dir_meta_loaded(parent);
            let lookup_key = normalize_dir_lookup_key(name);
            if let Ok(cache) = dir_meta_cache().lock() {
                if let Some(entry) = cache.get(parent) {
                    if let Some(&meta) = entry.files.get(&lookup_key) {
                        return Some(meta);
                    }
                }
            }
        }
    }
    fs::metadata(file_path).ok().map(|meta| {
        let mtime_ns = meta
            .modified()
            .ok()
            .and_then(|ts| ts.duration_since(UNIX_EPOCH).ok())
            .map(|dur| dur.as_nanos())
            .unwrap_or(0);
        (meta.len(), mtime_ns)
    })
}

fn extract_svg_geometry_profiled(
    path: &Path,
    width_mm: f64,
    height_mm: f64,
    known_len: Option<u64>,
) -> Result<(ImpositionGeometry, ExtractSubTimings), String> {
    if let Some(len) = known_len {
        if len > MAX_OUTLINE_SVG_BYTES {
            return Err(format!(
                "SVG 轮廓文件过大（超过 {} MB）",
                MAX_OUTLINE_SVG_BYTES / 1024 / 1024
            ));
        }
    }
    let t_open = Instant::now();
    let file =
        fs::File::open(path).map_err(|error| format!("读取 SVG 轮廓失败：{error}"))?;
    let expected_len = match known_len {
        Some(len) => len,
        None => {
            let len = file
                .metadata()
                .map_err(|error| format!("读取 SVG 轮廓失败：{error}"))?
                .len();
            if len > MAX_OUTLINE_SVG_BYTES {
                return Err(format!(
                    "SVG 轮廓文件过大（超过 {} MB）",
                    MAX_OUTLINE_SVG_BYTES / 1024 / 1024
                ));
            }
            len
        }
    };
    let open_ms = t_open.elapsed().as_secs_f64() * 1000.0;

    let t_read = Instant::now();
    let mut bytes = Vec::new();
    let cap = (expected_len as usize).min(MAX_OUTLINE_SVG_BYTES as usize);
    let _ = bytes.try_reserve_exact(cap.saturating_add(1));
    file.take(MAX_OUTLINE_SVG_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("读取 SVG 轮廓失败：{error}"))?;
    if bytes.len() as u64 > MAX_OUTLINE_SVG_BYTES {
        return Err(format!(
            "SVG 轮廓文件过大（超过 {} MB）",
            MAX_OUTLINE_SVG_BYTES / 1024 / 1024
        ));
    }
    let read_ms = t_read.elapsed().as_secs_f64() * 1000.0;

    let t1 = Instant::now();
    let options = crate::assets::options();
    let tree = usvg::Tree::from_data(&bytes, &options)
        .map_err(|error| format!("解析 SVG 轮廓失败：{error}"))?;
    let parse_ms = t1.elapsed().as_secs_f64() * 1000.0;

    let t2 = Instant::now();
    let (polygon, verify_ms, excluded_black_ref) =
        svg_footprint::extract_profiled(&tree, width_mm, height_mm)?;
    let line_only = svg_content::is_line_only(&tree);
    let footprint_ms = t2.elapsed().as_secs_f64() * 1000.0;
    Ok((
        ImpositionGeometry {
            polygon,
            line_only,
            excluded_black_ref,
        },
        ExtractSubTimings {
            open_ms,
            read_ms,
            parse_ms,
            footprint_ms,
            verify_ms,
        },
    ))
}

#[cfg(test)]
fn extract_svg_geometry(
    path: &Path,
    width_mm: f64,
    height_mm: f64,
) -> Result<ImpositionGeometry, String> {
    extract_svg_geometry_profiled(path, width_mm, height_mm, None).map(|(geom, _)| geom)
}

#[tauri::command]
pub async fn pack_imposition_irregular(
    request: NestRequest,
    app: tauri::AppHandle,
) -> Result<NestResult, String> {
    let algorithm = request.irregular_algorithm.clone();
    let request_item_count = request.items.len();
    emit_progress(
        Some(&app),
        progress_event(
            "starting",
            "running",
            "正在启动本地异形拼版",
            0,
            request_item_count,
            &algorithm,
        ),
    );
    // The Python adapter owns a separate process and the bounded Rust search
    // core. Do not terminate a valid calculation because of elapsed time.
    let calculation_app = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let reporter = |event| emit_progress(Some(&calculation_app), event);
        let resources = calculation_app
            .path()
            .resource_dir()
            .map_err(|error| format!("读取拼版资源目录失败：{error}"))?;
        let installed_resources = (!cfg!(debug_assertions)).then_some(resources.as_path());
        pack_irregular_at_resource(request, Some(&reporter), installed_resources)
    })
    .await
    .map_err(|error| error.to_string())?;
    match &result {
        Ok(value) => emit_progress(
            Some(&app),
            progress_event(
                "completed",
                "completed",
                "异形排版计算完成",
                value.placements.len(),
                value.placements.len() + value.unplaced.len(),
                &algorithm,
            ),
        ),
        Err(error) if error == IMPOSITION_CANCELLED_ERROR => emit_progress(
            Some(&app),
            progress_event(
                "cancelled",
                "cancelled",
                "异形排版计算已取消",
                0,
                request_item_count,
                &algorithm,
            ),
        ),
        Err(error) => emit_progress(
            Some(&app),
            progress_event("failed", "failed", error, 0, request_item_count, &algorithm),
        ),
    }
    result
}

#[tauri::command]
pub fn cancel_imposition_irregular(request_id: Option<String>) -> Result<bool, String> {
    Ok(mark_request_cancelled(request_id))
}

#[tauri::command]
pub async fn load_imposition_geometry(
    path: String,
    width_mm: f64,
    height_mm: f64,
) -> Result<ImpositionGeometry, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let t_extract = Instant::now();
        let file_path = Path::new(&path);
        let t_stat = Instant::now();
        let file_meta = cached_file_len_mtime(file_path);
        let stat_ms = t_stat.elapsed().as_secs_f64() * 1000.0;
        let cache_key = file_meta.map(|(len, mtime_ns)| {
            (
                path.clone(),
                len,
                mtime_ns,
                width_mm.to_bits(),
                height_mm.to_bits(),
            )
        });
        let cache_meta = cache_key.as_ref().map(|k| outline_cache_filename(k));
        let shared_dir = cache_meta
            .as_ref()
            .filter(|(_, is_sha256)| *is_sha256)
            .and_then(|_| shared_outline_cache_dir(file_path));
        if let (Some(ref key), Some((ref filename, _))) = (&cache_key, &cache_meta) {
            if let Ok(cache) = outline_geometry_cache().lock() {
                if let Some(cached) = cache.get(key) {
                    let result = cached.clone();
                    if let Ok(mut stats) = outline_timing_stats().lock() {
                        stats.calls += 1;
                        stats.mem_hits += 1;
                        stats.stat_ms += stat_ms;
                        stats.total_vertices += result.polygon.len();
                    }
                    return Ok(result);
                }
            }
            if let Some(disk_cached) = read_outline_disk_cache(filename) {
                if let Ok(mut cache) = outline_geometry_cache().lock() {
                    if cache.len() >= 512 {
                        cache.clear();
                    }
                    cache.insert(key.clone(), disk_cached.clone());
                }
                let elapsed_ms = t_extract.elapsed().as_secs_f64() * 1000.0;
                if let Ok(mut stats) = outline_timing_stats().lock() {
                    stats.calls += 1;
                    stats.disk_hits += 1;
                    stats.stat_ms += stat_ms;
                    stats.extract_ms += elapsed_ms;
                    if elapsed_ms > stats.max_single_ms {
                        stats.max_single_ms = elapsed_ms;
                    }
                    stats.total_vertices += disk_cached.polygon.len();
                }
                return Ok(disk_cached);
            }
            if let Some(ref sdir) = shared_dir {
                if let Some(shared_cached) = read_shared_outline_cache(sdir, filename) {
                    write_outline_disk_cache(filename, &shared_cached);
                    if let Ok(mut cache) = outline_geometry_cache().lock() {
                        if cache.len() >= 512 {
                            cache.clear();
                        }
                        cache.insert(key.clone(), shared_cached.clone());
                    }
                    let elapsed_ms = t_extract.elapsed().as_secs_f64() * 1000.0;
                    if let Ok(mut stats) = outline_timing_stats().lock() {
                        stats.calls += 1;
                        stats.shared_hits += 1;
                        stats.stat_ms += stat_ms;
                        stats.extract_ms += elapsed_ms;
                        if elapsed_ms > stats.max_single_ms {
                            stats.max_single_ms = elapsed_ms;
                        }
                        stats.total_vertices += shared_cached.polygon.len();
                    }
                    return Ok(shared_cached);
                }
            }
        }
        let extracted = extract_svg_geometry_profiled(
            file_path,
            width_mm,
            height_mm,
            file_meta.map(|(len, _)| len),
        );
        let extract_ms = t_extract.elapsed().as_secs_f64() * 1000.0;
        let result = match extracted {
            Ok((geom, sub)) => {
                if let (Some(key), Some((filename, _))) = (cache_key, cache_meta) {
                    write_outline_disk_cache(&filename, &geom);
                    if let Some(ref sdir) = shared_dir {
                        write_shared_outline_cache(sdir, &filename, &geom);
                    }
                    if let Ok(mut cache) = outline_geometry_cache().lock() {
                        if cache.len() >= 512 {
                            cache.clear();
                        }
                        cache.insert(key, geom.clone());
                    }
                }
                if let Ok(mut stats) = outline_timing_stats().lock() {
                    stats.calls += 1;
                    stats.extract_ms += extract_ms;
                    stats.stat_ms += stat_ms;
                    stats.open_ms += sub.open_ms;
                    stats.read_ms += sub.read_ms;
                    stats.parse_ms += sub.parse_ms;
                    stats.footprint_ms += sub.footprint_ms;
                    stats.verify_ms += sub.verify_ms;
                    if extract_ms > stats.max_single_ms {
                        stats.max_single_ms = extract_ms;
                    }
                    stats.total_vertices += geom.polygon.len();
                }
                Ok(geom)
            }
            Err(error) => {
                if let Ok(mut stats) = outline_timing_stats().lock() {
                    stats.calls += 1;
                    stats.stat_ms += stat_ms;
                    stats.extract_ms += extract_ms;
                    if extract_ms > stats.max_single_ms {
                        stats.max_single_ms = extract_ms;
                    }
                }
                Err(error)
            }
        };
        result
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn template_repack_protocol_survives_tauri_deserialization_and_worker_serialization() {
        let payload = serde_json::json!({
            "plateWidthMm": 100, "plateHeightMm": 80, "effectiveWidthMm": 100,
            "effectiveHeightMm": 80, "effectiveRightMm": 0, "spacingMm": 3,
            "objective": "least-cutting", "items": [],
            "templateRepack": {
                "templates": [{ "id": "A", "repeatCount": 10, "placements": [
                    { "sourceId": "cat", "xMm": 3.127, "yMm": 4.891, "rotationDeg": 37.25 }
                ] }],
                "sourceTemplateId": "A", "targetTemplateId": "B", "sourceSlotIndex": 0,
                "targetPlacement": { "sourceId": "cat", "xMm": 19.237, "yMm": 17.891, "rotationDeg": 37.25 }
            }
        });
        let request: NestRequest = serde_json::from_value(payload.clone()).unwrap();
        assert_eq!(request.thread_count, None);
        assert!(!request.allow_base_mixing);
        let forwarded = serde_json::to_value(request).unwrap();
        assert_eq!(forwarded["templateRepack"], payload["templateRepack"]);
        let mut combined = payload.clone();
        combined["objective"] = serde_json::json!("combined");
        combined["threadCount"] = serde_json::json!(7);
        combined["allowBaseMixing"] = serde_json::json!(true);
        let request: NestRequest = serde_json::from_value(combined.clone()).unwrap();
        let forwarded = serde_json::to_value(request).unwrap();
        assert_eq!(forwarded["objective"], "combined");
        assert_eq!(forwarded["threadCount"], 7);
        assert_eq!(forwarded["allowBaseMixing"], true);
        assert_eq!(forwarded["templateRepack"], combined["templateRepack"]);
        let mut normal = payload;
        normal.as_object_mut().unwrap().remove("templateRepack");
        normal["initialTailThresholdPercent"] = serde_json::json!(60);
        let request: NestRequest = serde_json::from_value(normal).unwrap();
        assert!(request.template_repack.is_none());
        assert_eq!(serde_json::to_value(request).unwrap()["initialTailThresholdPercent"], 60);
    }

    fn rotated_polygon_bounds(polygon: &[[f64; 2]], rotation_deg: f64) -> (f64, f64, f64, f64) {
        let angle = rotation_deg.to_radians();
        let (sin, cos) = angle.sin_cos();
        polygon.iter().fold(
            (
                f64::INFINITY,
                f64::INFINITY,
                f64::NEG_INFINITY,
                f64::NEG_INFINITY,
            ),
            |bounds, point| {
                let x = cos * point[0] - sin * point[1];
                let y = sin * point[0] + cos * point[1];
                (
                    bounds.0.min(x),
                    bounds.1.min(y),
                    bounds.2.max(x),
                    bounds.3.max(y),
                )
            },
        )
    }

    #[test]
    fn svg_outline_keeps_its_position_inside_the_image_viewport() {
        let path = std::env::temp_dir().join(format!(
            "printflow-outline-offset-{}.svg",
            std::process::id()
        ));
        fs::write(&path, r#"<svg xmlns="http://www.w3.org/2000/svg" width="20mm" height="10mm" viewBox="0 0 20 10"><path d="M2 3 L18 3 L18 9 L2 9 Z"/></svg>"#).unwrap();
        let geometry = extract_svg_geometry(&path, 20.0, 10.0).unwrap();
        assert!(!geometry.line_only);
        let polygon = geometry.polygon;
        let _ = fs::remove_file(path);
        let (min_x, min_y, max_x, max_y) = rotated_polygon_bounds(&polygon, 0.0);
        assert!((min_x - 2.0).abs() < 1e-5);
        assert!((min_y - 3.0).abs() < 1e-5);
        assert!((max_x - 18.0).abs() < 1e-5);
        assert!((max_y - 9.0).abs() < 1e-5);
    }

    #[test]
    fn clipped_image_cannot_use_its_small_hanging_hole_as_the_collision_outline() {
        let file =
            std::env::temp_dir().join(format!("printflow-clipped-hole-{}.svg", std::process::id()));
        fs::write(&file, r##"<svg xmlns="http://www.w3.org/2000/svg" width="20mm" height="20mm" viewBox="0 0 20 20"><defs><clipPath id="body"><path d="M2 4H18V12H10V18H2Z"/></clipPath></defs><g clip-path="url(#body)"><image width="20" height="20" href="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6rCkAAAAASUVORK5CYII="/></g><circle cx="10" cy="2" r="1" fill="none" stroke="red"/></svg>"##).unwrap();
        let geometry = extract_svg_geometry(&file, 20.0, 20.0).unwrap();
        fs::remove_file(file).unwrap();
        assert!(
            polygon_area(&geometry.polygon) >= 176.0,
            "clipped body omitted; collision area is only {} mm²",
            polygon_area(&geometry.polygon)
        );
    }

    #[test]
    #[ignore = "reads the local Raine Gaming SVG regression assets"]
    fn real_raine_contours_cover_visible_artwork() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../printflow-data/assets/Backup_of_Raine Gaming_202610211803");
        let mut failures = Vec::new();
        for suffix in [6, 9] {
            let file = root.join(format!("f00bf77d-d799-4458-a421-adf881811644-{suffix}.svg"));
            let bytes = fs::read(&file).unwrap();
            let tree = usvg::Tree::from_data(&bytes, &crate::assets::options()).unwrap();
            let width = tree.size().width() as f64 * 25.4 / 96.0;
            let height = tree.size().height() as f64 * 25.4 / 96.0;
            let geometry = extract_svg_geometry(&file, width, height).unwrap();
            let scale = 240.0 / tree.size().width().max(tree.size().height());
            let mut artwork = tiny_skia::Pixmap::new(
                (tree.size().width() * scale).ceil() as u32,
                (tree.size().height() * scale).ceil() as u32,
            )
            .unwrap();
            resvg::render(
                &tree,
                tiny_skia::Transform::from_scale(scale, scale),
                &mut artwork.as_mut(),
            );
            let mm_scale = scale * 96.0 / 25.4;
            let mut builder = tiny_skia::PathBuilder::new();
            for (index, point) in geometry.polygon.iter().enumerate() {
                let x = point[0] as f32 * mm_scale;
                let y = point[1] as f32 * mm_scale;
                if index == 0 {
                    builder.move_to(x, y);
                } else {
                    builder.line_to(x, y);
                }
            }
            builder.close();
            let contour = builder.finish().unwrap();
            let mut coverage = tiny_skia::Pixmap::new(artwork.width(), artwork.height()).unwrap();
            let paint = tiny_skia::Paint::default();
            coverage.fill_path(
                &contour,
                &paint,
                tiny_skia::FillRule::Winding,
                tiny_skia::Transform::identity(),
                None,
            );
            coverage.stroke_path(
                &contour,
                &paint,
                &tiny_skia::Stroke {
                    width: mm_scale * 0.6,
                    ..Default::default()
                },
                tiny_skia::Transform::identity(),
                None,
            );
            let visible = artwork.pixels().iter().filter(|p| p.alpha() > 128).count();
            let missing = artwork
                .pixels()
                .iter()
                .zip(coverage.pixels())
                .filter(|(a, c)| a.alpha() > 128 && c.alpha() == 0)
                .count();
            eprintln!("asset={suffix} contour_area_mm2={:.2} visible_pixels={visible} uncovered_pixels={missing}", polygon_area(&geometry.polygon));
            if missing > visible / 1000 {
                failures.push(suffix);
            }
        }
        assert!(
            failures.is_empty(),
            "collision contours do not cover visible artwork: {failures:?}"
        );
    }

    #[test]
    #[ignore = "requires the local tools Python runtime"]
    fn line_only_svg_geometry_reaches_solver_as_separate_sheets() {
        let path =
            std::env::temp_dir().join(format!("printflow-line-only-{}.svg", std::process::id()));
        let mut items = Vec::new();
        for (id, style, line_only) in [
            ("outline", "fill:none;stroke:red", true),
            ("color", "fill:blue;stroke:red", false),
        ] {
            fs::write(&path, format!(r#"<svg xmlns="http://www.w3.org/2000/svg" width="10mm" height="8mm" viewBox="0 0 10 8"><g style="{style}"><path d="M1 1H9V7H1Z"/></g></svg>"#)).unwrap();
            let geometry = extract_svg_geometry(&path, 10.0, 8.0).unwrap();
            assert_eq!(geometry.line_only, line_only);
            items.push(NestItem {
                id: id.into(),
                width_mm: 10.0,
                height_mm: 8.0,
                quantity: 3,
                polygon: Some(geometry.polygon),
                line_only: geometry.line_only,
                excluded_black_ref: geometry.excluded_black_ref,
            });
        }
        fs::remove_file(path).unwrap();
        let request = NestRequest {
            plate_width_mm: 80.0,
            plate_height_mm: 60.0,
            effective_width_mm: 65.0,
            effective_height_mm: 40.0,
            effective_right_mm: 5.0,
            spacing_mm: 3.0,
            objective: "least-material".into(),
            irregular_algorithm: "local-tools".into(),
            template_repack: None,
            append_boards: None,
            initial_tail_threshold_percent: None,
            allow_base_mixing: false,
            thread_count: None,
            request_id: None,
            items,
        };
        let payload = serde_json::to_value(&request).unwrap();
        assert_eq!(payload["items"][0]["lineOnly"], true);
        assert_eq!(payload["items"][1]["lineOnly"], false);
        let result = pack_irregular(serde_json::from_value(payload).unwrap()).unwrap();
        assert_eq!(result.placements.len(), 6);
        assert_eq!(result.sheets_used, 2);
        assert!(result.unplaced.is_empty());
        for sheet in 0..result.sheets_used {
            let kinds: HashSet<_> = result
                .placements
                .iter()
                .filter(|p| p.sheet_index == sheet)
                .map(|p| p.id.starts_with("outline"))
                .collect();
            assert_eq!(kinds.len(), 1);
        }
    }

    #[test]
    fn development_uses_current_checkout_instead_of_old_packaged_resources() {
        let temp = tempfile::tempdir().unwrap();
        let checkout = temp.path().join("checkout");
        let resources = temp.path().join("resources");
        let executable = temp.path().join("debug/app.exe");
        for root in [
            checkout.clone(),
            resources.join("imposition-runtime"),
            executable.parent().unwrap().join("imposition-runtime"),
        ] {
            let script = root.join(LOCAL_NESTING_ADAPTER);
            fs::create_dir_all(script.parent().unwrap()).unwrap();
            fs::write(script, "# adapter").unwrap();
        }
        let candidates = local_tool_candidates(
            true,
            None,
            Some(&checkout),
            executable.parent(),
            Some(&executable),
            Some(&resources),
        );
        assert_eq!(find_local_tool_root(&candidates), Some(checkout));
    }

    #[test]
    fn development_explicit_root_precedes_compiled_checkout_and_cwd() {
        let temp = tempfile::tempdir().unwrap();
        let explicit = temp.path().join("explicit");
        let checkout = temp.path().join("checkout");
        let cwd = temp.path().join("working");
        for root in [&explicit, &checkout, &cwd] {
            let script = root.join(LOCAL_NESTING_ADAPTER);
            fs::create_dir_all(script.parent().unwrap()).unwrap();
            fs::write(script, "# adapter").unwrap();
        }
        let candidates = local_tool_candidates(
            true,
            Some(&explicit),
            Some(&checkout),
            Some(&cwd),
            None,
            None,
        );
        assert_eq!(find_local_tool_root(&candidates), Some(explicit));
    }

    #[test]
    fn development_relocated_checkout_can_be_resolved_from_cwd() {
        let temp = tempfile::tempdir().unwrap();
        let checkout = temp.path().join("relocated");
        let cwd = checkout.join("src-tauri");
        let script = checkout.join(LOCAL_NESTING_ADAPTER);
        fs::create_dir_all(script.parent().unwrap()).unwrap();
        fs::write(script, "# adapter").unwrap();
        let candidates = local_tool_candidates(
            true,
            None,
            Some(&temp.path().join("missing")),
            Some(&cwd),
            None,
            None,
        );
        assert_eq!(find_local_tool_root(&candidates), Some(checkout));
    }

    #[test]
    fn development_without_sources_does_not_fall_back_to_an_old_bundle() {
        let temp = tempfile::tempdir().unwrap();
        let executable = temp.path().join("debug/app.exe");
        let resources = temp.path().join("resources");
        for root in [
            resources.join("imposition-runtime"),
            executable.parent().unwrap().join("imposition-runtime"),
        ] {
            let script = root.join(LOCAL_NESTING_ADAPTER);
            fs::create_dir_all(script.parent().unwrap()).unwrap();
            fs::write(script, "# old adapter").unwrap();
        }
        let candidates = local_tool_candidates(
            true,
            None,
            Some(&temp.path().join("missing")),
            executable.parent(),
            Some(&executable),
            Some(&resources),
        );
        assert_eq!(find_local_tool_root(&candidates), None);
    }

    #[test]
    fn installed_resources_ignore_development_overrides_and_checkout() {
        let temp = tempfile::tempdir().unwrap();
        let directory = temp.path().join("installed 资源");
        let checkout = temp.path().join("checkout");
        let runtime = directory.join("imposition-runtime");
        for root in [&runtime, &checkout] {
            let script = root.join(LOCAL_NESTING_ADAPTER);
            fs::create_dir_all(script.parent().unwrap()).unwrap();
            fs::write(script, "# adapter").unwrap();
        }
        let python = runtime.join(".tools/nesting/python/python.exe");
        fs::create_dir_all(python.parent().unwrap()).unwrap();
        fs::write(&python, "packaged interpreter").unwrap();
        let candidates = local_tool_candidates(
            false,
            Some(&checkout),
            Some(&checkout),
            Some(&checkout),
            None,
            Some(&directory),
        );
        assert_eq!(find_local_tool_root(&candidates), Some(runtime.clone()));
        assert_eq!(local_python(&runtime), Some(python));
    }

    #[test]
    fn installed_runtime_never_uses_the_checkout_when_its_bundle_is_missing() {
        let temp = tempfile::tempdir().unwrap();
        let checkout = temp.path().join("checkout");
        let script = checkout.join(LOCAL_NESTING_ADAPTER);
        fs::create_dir_all(script.parent().unwrap()).unwrap();
        fs::write(script, "# dev adapter").unwrap();
        let candidates = local_tool_candidates(
            false,
            Some(&checkout),
            Some(&checkout),
            Some(&checkout),
            Some(&temp.path().join("app.exe")),
            Some(&temp.path().join("resources")),
        );
        assert_eq!(find_local_tool_root(&candidates), None);
    }

    #[test]
    #[ignore = "requires the generated self-contained installer runtime"]
    fn installed_runtime_executes_all_strategies_with_the_native_core() {
        let resource = Path::new(env!("CARGO_MANIFEST_DIR")).join("resources");
        let candidates = local_tool_candidates(false, None, None, None, None, Some(&resource));
        assert_eq!(
            find_local_tool_root(&candidates),
            Some(resource.join("imposition-runtime"))
        );
        for objective in ["least-material", "least-cutting", "combined"] {
            let result = pack_local_irregular_at_root(
                NestRequest {
                    plate_width_mm: 100.0,
                    plate_height_mm: 80.0,
                    effective_width_mm: 85.0,
                    effective_height_mm: 60.0,
                    effective_right_mm: 5.0,
                    spacing_mm: 3.0,
                    objective: objective.into(),
                    irregular_algorithm: "local-tools".into(),
                    template_repack: None,
                    append_boards: None,
                    initial_tail_threshold_percent: None,
                    allow_base_mixing: false,
                    thread_count: None,
                    request_id: None,
                    items: vec![NestItem {
                        id: "安装测试".into(),
                        width_mm: 10.0,
                        height_mm: 8.0,
                        quantity: 4,
                        line_only: false,
                        excluded_black_ref: false,
                        polygon: Some(vec![[1.0, 1.0], [9.0, 1.0], [5.0, 7.0]]),
                    }],
                },
                None,
                &resource.join("imposition-runtime"),
            )
            .unwrap();
            assert_eq!(result.placements.len(), 4);
            assert_eq!(result.sheets_used, 1);
            assert!(result.unplaced.is_empty());
            assert!(
                result.algorithm.contains("Rust 位图"),
                "{}",
                result.algorithm
            );
        }
    }

    #[test]
    #[ignore = "requires the local tools Python runtime"]
    fn combined_adapter_roundtrip_preserves_objective_and_cross_template_quantities() {
        let mut payload = serde_json::json!({
            "plateWidthMm": 25, "plateHeightMm": 10, "effectiveWidthMm": 25,
            "effectiveHeightMm": 10, "effectiveRightMm": 0, "spacingMm": 3,
            "objective": "combined", "irregularAlgorithm": "local-tools",
            "items": [
                { "id": "cat", "widthMm": 10, "heightMm": 8, "quantity": 5,
                  "polygon": [[0,0], [10,0], [10,8], [0,8]] },
                { "id": "flower", "widthMm": 10, "heightMm": 8, "quantity": 2,
                  "polygon": [[0,0], [10,0], [10,8], [0,8]] }
            ]
        });
        let result = pack_irregular(serde_json::from_value(payload.clone()).unwrap()).unwrap();
        assert!(
            result.algorithm.starts_with("tools/combined"),
            "{}",
            result.algorithm
        );
        assert_eq!(result.placements.len(), 7);
        assert!(result.unplaced.is_empty());

        // The target can accept two cat copies (one per flower board); the
        // remaining three must take the combined strategy's new-board branch.
        payload["templateRepack"] = serde_json::json!({
            "templates": [
                { "id": "A", "repeatCount": 5, "placements": [
                    { "sourceId": "cat", "xMm": 0, "yMm": 0, "rotationDeg": 0 }
                ] },
                { "id": "B", "repeatCount": 2, "placements": [
                    { "sourceId": "flower", "xMm": 0, "yMm": 0, "rotationDeg": 0 }
                ] }
            ],
            "sourceTemplateId": "A", "targetTemplateId": "B", "sourceSlotIndex": 0,
            "targetPlacement": { "sourceId": "cat", "xMm": 15, "yMm": 0, "rotationDeg": 0 }
        });
        let result = pack_irregular(serde_json::from_value(payload).unwrap()).unwrap();
        assert!(
            result.algorithm.contains("template-repack"),
            "{}",
            result.algorithm
        );
        assert_eq!(result.placements.len(), 7);
        assert_eq!(result.sheets_used, 4);
        assert!(result.unplaced.is_empty());
        let base = |id: &str| id.split("#qt-").next().unwrap().to_owned();
        assert_eq!(
            result
                .placements
                .iter()
                .filter(|p| base(&p.id) == "cat")
                .count(),
            5
        );
        assert_eq!(
            result
                .placements
                .iter()
                .filter(|p| base(&p.id) == "flower")
                .count(),
            2
        );
        assert_eq!(
            result
                .placements
                .iter()
                .filter(|p| base(&p.id) == "cat" && p.x_mm == 15.0 && p.y_mm == 0.0)
                .count(),
            2
        );
    }

    #[test]
    #[ignore = "requires the local tools Python runtime"]
    fn local_tools_adapter_roundtrip_reports_progress_and_real_placements() {
        let events = std::cell::RefCell::new(Vec::new());
        let reporter = |event: IrregularProgressEvent| events.borrow_mut().push(event);
        let result = pack_irregular_with_progress(
            NestRequest {
                plate_width_mm: 100.0,
                plate_height_mm: 80.0,
                effective_width_mm: 85.0,
                effective_height_mm: 60.0,
                effective_right_mm: 5.0,
                spacing_mm: 3.0,
                objective: "least-material".into(),
                irregular_algorithm: "local-tools".into(),
                template_repack: None,
                append_boards: None,
                initial_tail_threshold_percent: None,
                allow_base_mixing: false,
                thread_count: None,
                request_id: None,
                items: vec![NestItem {
                    id: "tools-probe".into(),
                    width_mm: 10.0,
                    height_mm: 8.0,
                    quantity: 5,
                    line_only: false,
                    excluded_black_ref: false,
                    polygon: Some(vec![[1.0, 1.0], [9.0, 1.0], [5.0, 7.0]]),
                }],
            },
            Some(&reporter),
        )
        .unwrap();
        assert_eq!(result.placements.len(), 5);
        assert_eq!(result.sheets_used, 1);
        assert!(result.unplaced.is_empty());
        assert!(result.algorithm.starts_with("tools/material"));
        assert!(events
            .borrow()
            .iter()
            .any(|event| event.detail.contains("QT 共用")));
        assert!(events
            .borrow()
            .iter()
            .any(|event| event.detail.contains("验证真实轮廓")));
        assert!(result
            .placements
            .iter()
            .all(|p| p.x_mm >= 10.0 && p.y_mm >= 10.0));
    }

    #[test]
    #[ignore = "requires the local tools Python runtime"]
    fn skips_only_invalid_irregular_assets_and_keeps_valid_placements() {
        let result = pack_irregular(NestRequest {
            plate_width_mm: 100.0,
            plate_height_mm: 100.0,
            effective_width_mm: 100.0,
            effective_height_mm: 100.0,
            effective_right_mm: 0.0,
            spacing_mm: 3.0,
            objective: "combined".into(),
            irregular_algorithm: "local-tools".into(),
            template_repack: None,
            append_boards: None,
            initial_tail_threshold_percent: None,
            allow_base_mixing: false,
            thread_count: None,
            request_id: None,
            items: vec![
                NestItem {
                    id: "valid".into(),
                    width_mm: 20.0,
                    height_mm: 20.0,
                    quantity: 1,
                    line_only: false,
                    excluded_black_ref: false,
                    polygon: Some(vec![[0.0, 0.0], [20.0, 0.0], [20.0, 20.0], [0.0, 20.0]]),
                },
                NestItem {
                    id: "invalid".into(),
                    width_mm: 20.0,
                    height_mm: 20.0,
                    quantity: 2,
                    line_only: false,
                    excluded_black_ref: false,
                    polygon: Some(vec![[0.0, 0.0], [20.0, 20.0], [20.0, 0.0], [0.0, 20.0]]),
                },
            ],
        })
        .unwrap();
        assert_eq!(result.placements.len(), 1);
        assert!(result
            .placements
            .iter()
            .all(|placement| placement.id == "valid"));
        assert!(result.unplaced.iter().any(|id| id == "invalid"));
        assert!(result.unplaced.iter().any(|id| id == "invalid#qt-2"));
        assert!(result.algorithm.contains("无效 SVG 轮廓"));
    }

    #[test]
    #[ignore = "requires the local tools Python runtime"]
    fn invalid_quantity_does_not_expand_without_bound() {
        let result = pack_irregular(NestRequest {
            plate_width_mm: 100.0,
            plate_height_mm: 100.0,
            effective_width_mm: 100.0,
            effective_height_mm: 100.0,
            effective_right_mm: 0.0,
            spacing_mm: 3.0,
            objective: "least-sheets".into(),
            irregular_algorithm: "local-tools".into(),
            template_repack: None,
            append_boards: None,
            initial_tail_threshold_percent: None,
            allow_base_mixing: false,
            thread_count: None,
            request_id: None,
            items: vec![
                NestItem {
                    id: "valid-dimension".into(),
                    width_mm: 20.0,
                    height_mm: 20.0,
                    quantity: 1,
                    line_only: false,
                    excluded_black_ref: false,
                    polygon: Some(vec![[0.0, 0.0], [20.0, 0.0], [20.0, 20.0], [0.0, 20.0]]),
                },
                NestItem {
                    id: "bad-dimension".into(),
                    width_mm: f64::NAN,
                    height_mm: 20.0,
                    quantity: u32::MAX,
                    line_only: false,
                    excluded_black_ref: false,
                    polygon: Some(vec![[0.0, 0.0], [20.0, 0.0], [20.0, 20.0]]),
                },
            ],
        })
        .unwrap();
        assert_eq!(result.placements.len(), 1);
        assert!(result.unplaced.len() <= MAX_DIAGNOSTIC_QT_IDS);
        assert!(result.algorithm.contains("bad-dimension"));
    }

    #[test]
    fn removed_algorithm_is_rejected_without_running_local_solver() {
        let result = pack_irregular(NestRequest {
            plate_width_mm: 100.0,
            plate_height_mm: 100.0,
            effective_width_mm: 100.0,
            effective_height_mm: 100.0,
            effective_right_mm: 0.0,
            spacing_mm: 3.0,
            objective: "least-material".into(),
            irregular_algorithm: "not-a-real-engine".into(),
            template_repack: None,
            append_boards: None,
            initial_tail_threshold_percent: None,
            allow_base_mixing: false,
            thread_count: None,
            request_id: None,
            items: vec![NestItem {
                id: "external-tool-probe".into(),
                width_mm: 20.0,
                height_mm: 20.0,
                quantity: 1,
                line_only: false,
                excluded_black_ref: false,
                polygon: Some(vec![[0.0, 0.0], [20.0, 0.0], [20.0, 20.0], [0.0, 20.0]]),
            }],
        })
        .unwrap_err();
        assert!(result.contains("not-a-real-engine"));
    }

    #[test]
    fn accepts_disconnected_svg_subpaths_as_separate_candidates() {
        // The extraction routine keeps each MoveTo ring separate; this test
        // exercises the ring validator used before a native solver call.
        let first = normalized_polygon(
            vec![[0.0, 0.0], [10.0, 0.0], [10.0, 10.0], [0.0, 10.0]],
            "subpath-a",
        )
        .unwrap();
        let second = normalized_polygon(
            vec![[20.0, 20.0], [30.0, 20.0], [30.0, 30.0], [20.0, 30.0]],
            "subpath-b",
        )
        .unwrap();
        assert_eq!(first.len(), 4);
        assert_eq!(second.len(), 4);
    }

    #[test]
    fn cancels_marked_request_before_spawning_solver() {
        let request_id = "test-cancel-before-run".to_string();
        assert!(mark_request_cancelled(Some(request_id.clone())));
        let error = pack_irregular(NestRequest {
            plate_width_mm: 300.0,
            plate_height_mm: 450.0,
            effective_width_mm: 280.0,
            effective_height_mm: 430.0,
            effective_right_mm: 5.0,
            spacing_mm: 3.0,
            objective: "combined".into(),
            irregular_algorithm: "local-tools".into(),
            template_repack: None,
            append_boards: None,
            initial_tail_threshold_percent: None,
            allow_base_mixing: false,
            thread_count: None,
            request_id: Some(request_id.clone()),
            items: vec![NestItem {
                id: "cancel-item".into(),
                width_mm: 40.0,
                height_mm: 40.0,
                quantity: 1,
                line_only: false,
                excluded_black_ref: false,
                polygon: Some(vec![[0.0, 0.0], [40.0, 0.0], [40.0, 40.0], [0.0, 40.0]]),
            }],
        })
        .unwrap_err();
        assert_eq!(error, IMPOSITION_CANCELLED_ERROR);
        assert!(!is_request_cancelled(Some(&request_id)));
    }
}

#[cfg(test)]
#[path = "real_nesting_job_test.rs"]
mod real_nesting_job_test;

#[cfg(test)]
#[path = "real_nesting_overlap_test.rs"]
mod real_nesting_overlap_test;
