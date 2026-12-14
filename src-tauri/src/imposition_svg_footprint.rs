//! Prefer complete visible vector outlines only when they cover the artwork.
//! Image clips remain the conservative fallback, never a little hanging hole.

use super::{cross, has_self_intersection, on_segment, polygon_area, svg_outline::sample_path};
use tiny_skia::Transform;
use usvg::{ClipPath, Color, Group, Node, Paint};

type Ring = Vec<[f64; 2]>;

fn stroke_only_color(path: &usvg::Path) -> Option<Color> {
    if !path.is_visible() {
        return None;
    }
    if path
        .fill()
        .is_some_and(|fill| fill.opacity().get() > 0.0)
    {
        return None;
    }
    let stroke = path.stroke()?;
    if stroke.opacity().get() <= 0.0 {
        return None;
    }
    match stroke.paint() {
        Paint::Color(color) => Some(*color),
        _ => None,
    }
}

/// Red / crimson / magenta / rose cutting-line stroke colors exported by CorelDRAW / AI.
fn is_red_or_magenta_cut_color(color: Color) -> bool {
    let (r, g, b) = (color.red as i32, color.green as i32, color.blue as i32);
    r >= 140 && g <= 95 && r >= g + 70 && r + 35 >= b
}

/// Pure black or CMYK-converted process black (e.g. #000000, #231815, #231F20, #333333).
fn is_black_reference_color(color: Color) -> bool {
    let max_c = color.red.max(color.green).max(color.blue);
    let min_c = color.red.min(color.green).min(color.blue);
    max_c <= 65 && max_c - min_c <= 25
}

fn is_black_reference_path(path: &usvg::Path) -> bool {
    stroke_only_color(path).is_some_and(is_black_reference_color)
}

fn scan_stroke_palette(group: &Group, has_red: &mut bool, has_black: &mut bool) {
    if group.opacity().get() == 0.0 || (*has_red && *has_black) {
        return;
    }
    for child in group.children() {
        match child {
            Node::Group(child_group) => scan_stroke_palette(child_group, has_red, has_black),
            Node::Path(path) => {
                if let Some(color) = stroke_only_color(path) {
                    if is_red_or_magenta_cut_color(color) {
                        *has_red = true;
                    } else if is_black_reference_color(color) {
                        *has_black = true;
                    }
                }
            }
            Node::Text(text) => scan_stroke_palette(text.flattened(), has_red, has_black),
            _ => {}
        }
        if *has_red && *has_black {
            return;
        }
    }
}

/// Exclude black stroke-only reference lines only when red/magenta cutting outlines
/// coexist in the same SVG, so pure-black bases without red outlines stay intact.
fn has_coexisting_black_reference_lines(tree: &usvg::Tree) -> bool {
    let (mut has_red, mut has_black) = (false, false);
    scan_stroke_palette(tree.root(), &mut has_red, &mut has_black);
    has_red && has_black
}

fn stroke_black_reference_paths(
    group: &Group,
    transform: Transform,
    coverage: &mut tiny_skia::Pixmap,
) {
    if group.opacity().get() == 0.0 {
        return;
    }
    let paint = tiny_skia::Paint::default();
    for child in group.children() {
        match child {
            Node::Group(child_group) => stroke_black_reference_paths(child_group, transform, coverage),
            Node::Path(path) if is_black_reference_path(path) => {
                let Some(stroke) = path.stroke() else {
                    continue;
                };
                let pt = transform.pre_concat(path.abs_transform());
                let scale = pt.sx.hypot(pt.ky).max(pt.kx.hypot(pt.sy)).max(1.0);
                let width = (stroke.width().get() * scale)
                    .max((VERIFY_EDGE_TOLERANCE_MM * 2.0 * VERIFY_PIXELS_PER_MM) as f32)
                    + 2.0;
                coverage.stroke_path(
                    path.data(),
                    &paint,
                    &tiny_skia::Stroke {
                        width,
                        line_join: tiny_skia::LineJoin::Round,
                        line_cap: tiny_skia::LineCap::Round,
                        ..Default::default()
                    },
                    pt,
                    None,
                );
            }
            Node::Text(text) => stroke_black_reference_paths(text.flattened(), transform, coverage),
            _ => {}
        }
    }
}

fn append_unique(rings: &mut Vec<Ring>, candidates: &[Ring]) -> Result<(), String> {
    let mut points: usize = rings.iter().map(Vec::len).sum();
    for ring in candidates {
        if rings.contains(ring) {
            continue;
        }
        points += ring.len();
        if points > 262_144 {
            return Err("SVG 累计轮廓过于复杂，未使用不完整轮廓".into());
        }
        rings.push(ring.clone());
    }
    Ok(())
}

fn clip_rings(clip: &ClipPath, referring: Transform) -> Result<Vec<Ring>, String> {
    fn visit(group: &Group, transform: Transform, rings: &mut Vec<Ring>) -> Result<(), String> {
        for child in group.children() {
            match child {
                Node::Group(group) => visit(group, transform, rings)?,
                Node::Path(path) if path.is_visible() => {
                    append_unique(
                        rings,
                        &sample_path(path, transform.pre_concat(path.abs_transform()))?,
                    )?;
                }
                Node::Text(text) => visit(text.flattened(), transform, rings)?,
                _ => {}
            }
        }
        Ok(())
    }
    let mut rings = Vec::new();
    visit(
        clip.root(),
        referring.pre_concat(clip.transform()),
        &mut rings,
    )?;
    Ok(rings)
}

fn area(rings: &[Ring]) -> f64 {
    rings.iter().map(|ring| polygon_area(ring)).sum()
}

fn collect(
    group: &Group,
    mm: Transform,
    ancestor_clip: Option<&[Ring]>,
    exclude_black_ref: bool,
    rings: &mut Vec<Ring>,
    vectors: &mut Vec<Ring>,
    cut_lines: &mut Vec<Ring>,
) -> Result<(), String> {
    if group.opacity().get() == 0.0 {
        return Ok(());
    }
    // A clip intersection is contained by each constituent clip. Choosing the
    // smallest complete clip provides a conservative vector footprint without
    // decoding bitmap pixels or dropping disconnected subpaths.
    let mut local_clip: Option<Vec<Ring>> = None;
    let mut clip = group.clip_path();
    while let Some(value) = clip {
        let candidate = clip_rings(value, mm.pre_concat(group.abs_transform()))?;
        if !candidate.is_empty()
            && local_clip
                .as_ref()
                .is_none_or(|old| area(&candidate) < area(old))
        {
            local_clip = Some(candidate);
        }
        // A referenced clip uses the original referring transform, as resvg does.
        clip = value.clip_path();
    }
    let active_clip = match (ancestor_clip, local_clip.as_deref()) {
        (Some(parent), Some(local)) => Some(if area(parent) < area(local) {
            parent
        } else {
            local
        }),
        (parent, local) => parent.or(local),
    };
    for child in group.children() {
        match child {
            Node::Group(group) => collect(
                group,
                mm,
                active_clip,
                exclude_black_ref,
                rings,
                vectors,
                cut_lines,
            )?,
            Node::Path(path)
                if path.is_visible()
                    && (path.fill().is_some_and(|fill| fill.opacity().get() > 0.0)
                        || path
                            .stroke()
                            .is_some_and(|stroke| stroke.opacity().get() > 0.0)) =>
            {
                if exclude_black_ref && is_black_reference_path(path) {
                    continue;
                }
                let paths = sample_path(path, mm.pre_concat(path.abs_transform()))?;
                // Candidates come from actual visible artwork, never a clip
                // definition or an element name such as a product-specific ID.
                append_unique(vectors, &paths)?;
                if active_clip.is_none()
                    && stroke_only_color(path).is_some_and(is_red_or_magenta_cut_color)
                {
                    append_unique(cut_lines, &paths)?;
                }
                if let Some(clip) = active_clip.filter(|clip| area(clip) < area(&paths)) {
                    append_unique(rings, clip)?;
                } else {
                    append_unique(rings, &paths)?;
                }
            }
            Node::Image(image) if image.is_visible() => {
                if let Some(clip) = active_clip {
                    append_unique(rings, clip)?;
                } else {
                    let bounds = image.abs_bounding_box();
                    append_unique(
                        rings,
                        &[vec![
                            [
                                bounds.left() as f64 * mm.sx as f64,
                                bounds.top() as f64 * mm.sy as f64,
                            ],
                            [
                                bounds.right() as f64 * mm.sx as f64,
                                bounds.top() as f64 * mm.sy as f64,
                            ],
                            [
                                bounds.right() as f64 * mm.sx as f64,
                                bounds.bottom() as f64 * mm.sy as f64,
                            ],
                            [
                                bounds.left() as f64 * mm.sx as f64,
                                bounds.bottom() as f64 * mm.sy as f64,
                            ],
                        ]],
                    )?;
                }
            }
            Node::Text(text) => collect(
                text.flattened(),
                mm,
                active_clip,
                exclude_black_ref,
                rings,
                vectors,
                cut_lines,
            )?,
            _ => {}
        }
    }
    Ok(())
}

const POLY_CHUNK_SIZE: usize = 16;

struct OuterPolyIndex<'a> {
    ring: &'a [[f64; 2]],
    bbox: [f64; 4],
    chunks: Vec<[f64; 4]>,
}

impl<'a> OuterPolyIndex<'a> {
    fn new(ring: &'a [[f64; 2]]) -> Self {
        let n = ring.len();
        let mut bx0 = f64::INFINITY;
        let mut by0 = f64::INFINITY;
        let mut bx1 = f64::NEG_INFINITY;
        let mut by1 = f64::NEG_INFINITY;
        let chunk_count = n.div_ceil(POLY_CHUNK_SIZE);
        let mut chunks = Vec::with_capacity(chunk_count);
        for c in 0..chunk_count {
            let start = c * POLY_CHUNK_SIZE;
            let end = (start + POLY_CHUNK_SIZE).min(n);
            let mut cx0 = f64::INFINITY;
            let mut cy0 = f64::INFINITY;
            let mut cx1 = f64::NEG_INFINITY;
            let mut cy1 = f64::NEG_INFINITY;
            for i in start..end {
                let a = ring[i];
                let b = ring[if i + 1 < n { i + 1 } else { 0 }];
                cx0 = cx0.min(a[0]).min(b[0]);
                cy0 = cy0.min(a[1]).min(b[1]);
                cx1 = cx1.max(a[0]).max(b[0]);
                cy1 = cy1.max(a[1]).max(b[1]);
            }
            bx0 = bx0.min(cx0);
            by0 = by0.min(cy0);
            bx1 = bx1.max(cx1);
            by1 = by1.max(cy1);
            chunks.push([cx0, cy0, cx1, cy1]);
        }
        Self {
            ring,
            bbox: [bx0, by0, bx1, by1],
            chunks,
        }
    }

    fn contains(&self, point: [f64; 2]) -> bool {
        const EPS: f64 = 1e-8;
        if point[0] < self.bbox[0] - EPS
            || point[0] > self.bbox[2] + EPS
            || point[1] < self.bbox[1] - EPS
            || point[1] > self.bbox[3] + EPS
        {
            return false;
        }
        let n = self.ring.len();
        let mut inside = false;
        for (c_idx, &cb) in self.chunks.iter().enumerate() {
            if point[1] < cb[1] - EPS || point[1] > cb[3] + EPS || point[0] > cb[2] + EPS {
                continue;
            }
            let start = c_idx * POLY_CHUNK_SIZE;
            let end = (start + POLY_CHUNK_SIZE).min(n);
            for i in start..end {
                let a = self.ring[i];
                let b = self.ring[if i + 1 < n { i + 1 } else { 0 }];
                if on_segment(a, b, point) {
                    return true;
                }
                if (a[1] > point[1]) != (b[1] > point[1])
                    && point[0] < (b[0] - a[0]) * (point[1] - a[1]) / (b[1] - a[1]) + a[0]
                {
                    inside = !inside;
                }
            }
        }
        inside
    }

    fn encloses(&self, inner: &[[f64; 2]]) -> bool {
        const EPS: f64 = 1e-8;
        let n_outer = self.ring.len();
        let n_inner = inner.len();
        for i in 0..n_inner {
            let a = inner[i];
            let b = inner[if i + 1 < n_inner { i + 1 } else { 0 }];
            if !self.contains(a) || !self.contains([(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5]) {
                return false;
            }
            let ex0 = a[0].min(b[0]) - EPS;
            let ey0 = a[1].min(b[1]) - EPS;
            let ex1 = a[0].max(b[0]) + EPS;
            let ey1 = a[1].max(b[1]) + EPS;
            for (c_idx, &cb) in self.chunks.iter().enumerate() {
                if ex1 < cb[0] || cb[2] < ex0 || ey1 < cb[1] || cb[3] < ey0 {
                    continue;
                }
                let start = c_idx * POLY_CHUNK_SIZE;
                let end = (start + POLY_CHUNK_SIZE).min(n_outer);
                for j in start..end {
                    let c = self.ring[j];
                    let d = self.ring[if j + 1 < n_outer { j + 1 } else { 0 }];
                    // Proper crossings reveal an edge spanning a concave notch.
                    if cross(a, b, c) * cross(a, b, d) < -1e-12
                        && cross(c, d, a) * cross(c, d, b) < -1e-12
                    {
                        return false;
                    }
                }
            }
        }
        true
    }
}

fn convex_envelope(rings: &[Ring]) -> Ring {
    let mut points: Vec<_> = rings.iter().flatten().copied().collect();
    points.sort_by(|a, b| a[0].total_cmp(&b[0]).then(a[1].total_cmp(&b[1])));
    points.dedup();
    let mut hull = Vec::new();
    for &p in &points {
        while hull.len() >= 2 && cross(hull[hull.len() - 2], hull[hull.len() - 1], p) <= 0.0 {
            hull.pop();
        }
        hull.push(p);
    }
    let lower = hull.len();
    for &p in points.iter().rev().skip(1) {
        while hull.len() > lower && cross(hull[hull.len() - 2], hull[hull.len() - 1], p) <= 0.0 {
            hull.pop();
        }
        hull.push(p);
    }
    hull.pop();
    hull
}

// SVG viewports clip artwork at their edges. Intersect each support ring with
// that frame rather than rejecting an off-canvas part that is never displayed.
fn clip_to_frame(mut ring: Ring, width: f64, height: f64) -> Ring {
    for (axis, bound, keep_greater) in [
        (0, 0., true),
        (0, width, false),
        (1, 0., true),
        (1, height, false),
    ] {
        if ring.is_empty() {
            break;
        }
        let inside = |point: [f64; 2]| {
            if keep_greater {
                point[axis] >= bound
            } else {
                point[axis] <= bound
            }
        };
        let mut clipped = Vec::new();
        let mut previous = *ring.last().unwrap();
        for current in ring {
            if inside(current) != inside(previous) {
                let t = (bound - previous[axis]) / (current[axis] - previous[axis]);
                let mut intersection = [
                    previous[0] + t * (current[0] - previous[0]),
                    previous[1] + t * (current[1] - previous[1]),
                ];
                intersection[axis] = bound;
                clipped.push(intersection);
            }
            if inside(current) {
                clipped.push(current);
            }
            previous = current;
        }
        clipped.dedup();
        if clipped.first() == clipped.last() {
            clipped.pop();
        }
        ring = clipped;
    }
    ring
}

const VERIFY_PIXELS_PER_MM: f64 = 8.0;
const MAX_VERIFY_PIXELS: f64 = 4_194_304.0;
// A multi-layer Corel export can contain several large PNGs. Bound live
// decoded buffers independently from the total work of visiting those layers.
const MAX_LIVE_PNG_PIXELS: f64 = 16_777_216.0;
const MAX_TOTAL_PNG_PIXELS: f64 = 4.0 * MAX_LIVE_PNG_PIXELS;
// Covers curve sampling (0.03 mm) and thin cut-line antialiasing.
const VERIFY_EDGE_TOLERANCE_MM: f64 = 0.1;
// Customer art commonly includes several millimetres of print bleed beyond
// its red/magenta die line. Accept that bleed during cut-line verification,
// while still rejecting remote independent shapes and isolated hanging holes.
const CUT_LINE_BLEED_TOLERANCE_MM: f64 = 3.0;
const MAX_VECTOR_CROSS_CHECKS: usize = 4_194_304;
// At alpha 1/255, some PNG exporters leave isolated quantization specks in
// otherwise transparent margins. Bound their total support to 1 mm² AND 0.1%
// of visible samples; alpha 2+ and substantial faint images are never ignored.
const MAX_QUANTIZATION_NOISE_PIXELS: usize = (VERIFY_PIXELS_PER_MM * VERIFY_PIXELS_PER_MM) as usize;

struct DecodedVerifyImage<'a> {
    pixmap: tiny_skia::Pixmap,
    abs_transform: Transform,
    clip: Option<(&'a ClipPath, Transform)>,
}

#[derive(Default)]
struct RenderBudget {
    decoded_pixels: f64,
    layer_pixels: f64,
    max_layer_size: [f64; 2],
    nodes: usize,
    images: usize,
    can_direct_render: bool,
    has_visible_path: bool,
}

impl RenderBudget {
    fn reserve_png(&mut self, pixels: f64) -> bool {
        if pixels > MAX_LIVE_PNG_PIXELS || self.decoded_pixels + pixels > MAX_TOTAL_PNG_PIXELS {
            return false;
        }
        self.decoded_pixels += pixels;
        self.images += 1;
        if self.decoded_pixels > MAX_LIVE_PNG_PIXELS {
            // resvg decodes and releases each layer as it paints it.
            self.can_direct_render = false;
        }
        true
    }
}

fn simple_clip_tree(group: &Group, budget: &mut RenderBudget) -> bool {
    if group.clip_path().is_some() || group.mask().is_some() || !group.filters().is_empty() {
        return false;
    }
    for node in group.children() {
        budget.nodes += 1;
        if budget.nodes > 4096 {
            return false;
        }
        match node {
            Node::Group(child) if !simple_clip_tree(child, budget) => return false,
            Node::Text(text) if !simple_clip_tree(text.flattened(), budget) => return false,
            _ => {}
        }
    }
    true
}

fn fill_clip_group_mask(
    group: &Group,
    base_transform: Transform,
    mask: &mut tiny_skia::Mask,
) -> bool {
    if group.opacity().get() < 1.0
        || group.clip_path().is_some()
        || group.mask().is_some()
        || !group.filters().is_empty()
    {
        return false;
    }
    for node in group.children() {
        match node {
            Node::Group(child) => {
                if !fill_clip_group_mask(child, base_transform, mask) {
                    return false;
                }
            }
            Node::Path(path) => {
                if !path.is_visible() {
                    continue;
                }
                let rule = match path.fill().map(|f| f.rule()) {
                    Some(usvg::FillRule::EvenOdd) => tiny_skia::FillRule::EvenOdd,
                    _ => tiny_skia::FillRule::Winding,
                };
                mask.fill_path(
                    path.data(),
                    rule,
                    true,
                    base_transform.pre_concat(path.abs_transform()),
                );
            }
            _ => return false,
        }
    }
    true
}

fn can_verify_render<'a>(
    group: &'a Group,
    transform: Transform,
    active_clip: Option<(&'a ClipPath, Transform)>,
    exclude_black_ref: bool,
    budget: &mut RenderBudget,
    decoded_images: &mut Vec<DecodedVerifyImage<'a>>,
) -> bool {
    if group.opacity().get() == 0.0 {
        return true;
    }
    // Filters, masks, patterns and embedded SVGs can allocate additional
    // offscreen surfaces. Unknown costs keep the existing safe footprint.
    if !group.filters().is_empty() || group.mask().is_some() {
        return false;
    }
    let mut next_clip = active_clip;
    if group.should_isolate() {
        let Some(bounds) = group.abs_layer_bounding_box().transform(transform) else {
            return false;
        };
        // Isolated group, clip mask and clipping scratch image. Accumulating
        // all groups is conservative even when their lifetimes do not overlap.
        let mut clip = group.clip_path();
        let mut clips = 0;
        while let Some(value) = clip {
            clips += 1;
            if clips > 4 || !simple_clip_tree(value.root(), budget) {
                return false;
            }
            clip = value.clip_path();
        }
        // Imported groups can retain distant, clipped-away paths from the
        // original sheet. resvg 0.45 bounds every isolated surface to its
        // max_bbox (five canvas widths/heights), even for nested groups.
        budget.layer_pixels += (bounds.width().ceil() as f64 + 4.0).min(budget.max_layer_size[0])
            * (bounds.height().ceil() as f64 + 4.0).min(budget.max_layer_size[1])
            * (1.0 + clips as f64 * 2.0);
        if budget.layer_pixels > MAX_VERIFY_PIXELS * 4.0 {
            return false;
        }
        // Single simple clip with opaque normal blend can be drawn directly with
        // our already-decoded PNG pixmap, avoiding a second full PNG decode.
        if clips == 1
            && active_clip.is_none()
            && group.opacity().get() == 1.0
            && group.blend_mode() == usvg::BlendMode::Normal
        {
            if let Some(single_clip) = group.clip_path() {
                next_clip = Some((single_clip, group.abs_transform()));
            }
        } else {
            budget.can_direct_render = false;
        }
    }
    for node in group.children() {
        budget.nodes += 1;
        if budget.nodes > 4096 {
            return false;
        }
        match node {
            Node::Group(child) => {
                if !can_verify_render(
                    child,
                    transform,
                    next_clip,
                    exclude_black_ref,
                    budget,
                    decoded_images,
                ) {
                    return false;
                }
            }
            Node::Text(text) => {
                budget.can_direct_render = false;
                if !can_verify_render(
                    text.flattened(),
                    transform,
                    next_clip,
                    exclude_black_ref,
                    budget,
                    decoded_images,
                ) {
                    return false;
                }
            }
            Node::Path(path) if path.is_visible() => {
                if exclude_black_ref && is_black_reference_path(path) {
                    continue;
                }
                budget.has_visible_path = true;
                if path
                    .fill()
                    .is_some_and(|fill| matches!(fill.paint(), usvg::Paint::Pattern(_)))
                    || path
                        .stroke()
                        .is_some_and(|stroke| matches!(stroke.paint(), usvg::Paint::Pattern(_)))
                {
                    return false;
                }
                // Vector paths are already mathematically proven inside `candidate`,
                // except thick strokes that could extend past VERIFY_EDGE_TOLERANCE_MM.
                if let Some(stroke) = path.stroke() {
                    let pt = transform.pre_concat(path.abs_transform());
                    let scale = pt.sx.hypot(pt.ky).max(pt.kx.hypot(pt.sy));
                    let stroke_mm = (stroke.width().get() * scale) as f64 / VERIFY_PIXELS_PER_MM;
                    if stroke_mm > VERIFY_EDGE_TOLERANCE_MM * 1.5 {
                        budget.can_direct_render = false;
                    }
                }
            }
            Node::Image(image) if image.is_visible() => {
                let pixels = image.size().width() as f64 * image.size().height() as f64;
                if !budget.reserve_png(pixels) {
                    return false;
                }
                if !budget.can_direct_render {
                    decoded_images.clear();
                }
                // Validate every PNG, even when rendering one layer at a time:
                // resvg alone could silently omit a corrupt layer.
                let usvg::ImageKind::PNG(data) = image.kind() else {
                    return false;
                };
                let Ok(pixmap) = tiny_skia::Pixmap::decode_png(data) else {
                    return false;
                };
                if pixmap.width() != image.size().width() as u32
                    || pixmap.height() != image.size().height() as u32
                {
                    budget.can_direct_render = false;
                } else if budget.can_direct_render {
                    decoded_images.push(DecodedVerifyImage {
                        pixmap,
                        abs_transform: image.abs_transform(),
                        clip: next_clip,
                    });
                }
            }
            _ => {}
        }
    }
    true
}

fn rendered_artwork_fits(
    tree: &usvg::Tree,
    outline: &Ring,
    width_mm: f64,
    height_mm: f64,
    exclude_black_ref: bool,
    edge_tolerance_mm: f64,
    pixels_per_mm: f64,
) -> Option<bool> {
    let width = (width_mm * pixels_per_mm).ceil();
    let height = (height_mm * pixels_per_mm).ceil();
    if !width.is_finite()
        || !height.is_finite()
        || width < 1.0
        || height < 1.0
        || width * height > MAX_VERIFY_PIXELS
        || width > 8192.0
        || height > 8192.0
    {
        return Some(false);
    }
    let transform = Transform::from_scale(
        (width_mm * pixels_per_mm) as f32 / tree.size().width(),
        (height_mm * pixels_per_mm) as f32 / tree.size().height(),
    );
    let mut budget = RenderBudget {
        can_direct_render: true,
        max_layer_size: [width * 5.0, height * 5.0],
        ..Default::default()
    };
    let mut decoded_images = Vec::new();
    if !can_verify_render(
        tree.root(),
        transform,
        None,
        exclude_black_ref,
        &mut budget,
        &mut decoded_images,
    ) || budget.images == 0
    {
        return None;
    }
    let Some(mut artwork) = tiny_skia::Pixmap::new(width as u32, height as u32) else {
        return Some(false);
    };
    let mut direct_ok = budget.can_direct_render && decoded_images.len() == budget.images;
    if direct_ok {
        let paint = tiny_skia::PixmapPaint {
            quality: tiny_skia::FilterQuality::Bilinear,
            ..Default::default()
        };
        for item in &decoded_images {
            let clip_mask = if let Some((clip_path, referring)) = item.clip {
                let Some(mut mask) = tiny_skia::Mask::new(width as u32, height as u32) else {
                    direct_ok = false;
                    break;
                };
                let clip_tx = transform
                    .pre_concat(referring)
                    .pre_concat(clip_path.transform());
                if !fill_clip_group_mask(clip_path.root(), clip_tx, &mut mask) {
                    direct_ok = false;
                    break;
                }
                Some(mask)
            } else {
                None
            };
            artwork.draw_pixmap(
                0,
                0,
                item.pixmap.as_ref(),
                &paint,
                transform.pre_concat(item.abs_transform),
                clip_mask.as_ref(),
            );
        }
    }
    // Release full-res decoded PNG buffers before allocating the coverage pixmap.
    drop(decoded_images);
    if !direct_ok {
        artwork.fill(tiny_skia::Color::TRANSPARENT);
        resvg::render(tree, transform, &mut artwork.as_mut());
    }
    let mut builder = tiny_skia::PathBuilder::new();
    for (index, point) in outline.iter().enumerate() {
        let x = (point[0] * pixels_per_mm) as f32;
        let y = (point[1] * pixels_per_mm) as f32;
        if index == 0 {
            builder.move_to(x, y);
        } else {
            builder.line_to(x, y);
        }
    }
    builder.close();
    let Some(path) = builder.finish() else {
        return Some(false);
    };
    let Some(mut coverage) = tiny_skia::Pixmap::new(width as u32, height as u32) else {
        return Some(false);
    };
    // The source renderer antialiases edges. Its boundary pixels represent an
    // intersected pixel cell, so coverage must use the same convention instead
    // of testing only a hard-edged pixel center and rejecting valid cut lines.
    let paint = tiny_skia::Paint::default();
    coverage.fill_path(
        &path,
        &paint,
        tiny_skia::FillRule::Winding,
        Transform::identity(),
        None,
    );
    coverage.stroke_path(
        &path,
        &paint,
        &tiny_skia::Stroke {
            width: (edge_tolerance_mm * 2.0 * pixels_per_mm) as f32,
            line_join: tiny_skia::LineJoin::Round,
            ..Default::default()
        },
        Transform::identity(),
        None,
    );
    if !direct_ok && exclude_black_ref {
        stroke_black_reference_paths(tree.root(), transform, &mut coverage);
    }
    if raster_coverage_fits(&artwork, &coverage) {
        return Some(true);
    }
    // If direct image-only render had zero visible bitmap pixels while visible
    // vector paths exist, fall back to full resvg render once for exact parity.
    if direct_ok
        && budget.has_visible_path
        && artwork.pixels().iter().all(|pixel| pixel.alpha() == 0)
    {
        artwork.fill(tiny_skia::Color::TRANSPARENT);
        resvg::render(tree, transform, &mut artwork.as_mut());
        if exclude_black_ref {
            stroke_black_reference_paths(tree.root(), transform, &mut coverage);
        }
        return Some(raster_coverage_fits(&artwork, &coverage));
    }
    Some(false)
}

fn raster_coverage_fits(artwork: &tiny_skia::Pixmap, coverage: &tiny_skia::Pixmap) -> bool {
    let mut visible = 0usize;
    let mut quantization_noise = 0usize;
    for (pixel, cover) in artwork.pixels().iter().zip(coverage.pixels()) {
        if pixel.alpha() > 0 {
            visible += 1;
            if cover.alpha() == 0 {
                if pixel.alpha() > 1 {
                    return false;
                }
                quantization_noise += 1;
                if quantization_noise > MAX_QUANTIZATION_NOISE_PIXELS {
                    return false;
                }
            }
        }
    }
    visible > 0 && quantization_noise <= visible / 1000
}

fn verified_vector_outline(
    tree: &usvg::Tree,
    vectors: &[Ring],
    cut_lines: &[Ring],
    fallback: &Ring,
    width_mm: f64,
    height_mm: f64,
    exclude_black_ref: bool,
) -> (Option<Ring>, f64) {
    let Some(candidate) = cut_lines.first().or_else(|| vectors.first()) else {
        return (None, 0.0);
    };
    let candidate_area = polygon_area(candidate);
    let fallback_area = polygon_area(fallback);
    let is_cut_line = !cut_lines.is_empty();
    if candidate.len() > 2048
        || candidate_area <= 1e-8
        || candidate_area >= fallback_area - 1e-6
        || (is_cut_line && candidate_area < fallback_area * 0.25)
        || candidate.len().saturating_mul(vectors.iter().map(Vec::len).sum())
            > MAX_VECTOR_CROSS_CHECKS
        || has_self_intersection(candidate)
    {
        return (None, 0.0);
    }
    let candidate_index = OuterPolyIndex::new(candidate);
    if vectors
        .iter()
        .any(|ring| ring != candidate && !candidate_index.encloses(ring))
    {
        return (None, 0.0);
    }

    let started = std::time::Instant::now();
    let tolerance = if is_cut_line {
        CUT_LINE_BLEED_TOLERANCE_MM
    } else {
        VERIFY_EDGE_TOLERANCE_MM
    };
    let verify = |pixels_per_mm| {
        rendered_artwork_fits(
            tree,
            candidate,
            width_mm,
            height_mm,
            exclude_black_ref,
            tolerance,
            pixels_per_mm,
        )
    };
    // Large clipped bitmap layers can exceed the budget at full verification
    // resolution even though the visible SVG is small. Retry within the same
    // budget by rendering fewer pixels.
    let verified = match verify(VERIFY_PIXELS_PER_MM) {
        None if is_cut_line => verify(VERIFY_PIXELS_PER_MM / 2.0).unwrap_or(false),
        result => result.unwrap_or(false),
    };
    (
        verified.then(|| candidate.clone()),
        started.elapsed().as_secs_f64() * 1000.0,
    )
}

#[cfg(test)]
pub fn extract(tree: &usvg::Tree, width_mm: f64, height_mm: f64) -> Result<Ring, String> {
    extract_profiled(tree, width_mm, height_mm).map(|(ring, _, _)| ring)
}

pub fn extract_profiled(
    tree: &usvg::Tree,
    width_mm: f64,
    height_mm: f64,
) -> Result<(Ring, f64, bool), String> {
    let mm = Transform::from_scale(
        width_mm as f32 / tree.size().width(),
        height_mm as f32 / tree.size().height(),
    );
    let exclude_black_ref = has_coexisting_black_reference_lines(tree);
    let mut rings = Vec::new();
    let mut vectors = Vec::new();
    let mut cut_lines = Vec::new();
    collect(
        tree.root(),
        mm,
        None,
        exclude_black_ref,
        &mut rings,
        &mut vectors,
        &mut cut_lines,
    )?;
    let mut rings: Vec<_> = rings
        .into_iter()
        .map(|ring| clip_to_frame(ring, width_mm, height_mm))
        // Signed area can cancel on visible self-crossing paths. Their support
        // still belongs in the envelope; never drop it and keep only a hole.
        .filter(|ring| ring.len() >= 3)
        .collect();
    rings.sort_by(|a, b| polygon_area(b).total_cmp(&polygon_area(a)));
    rings.dedup();
    let mut vectors: Vec<_> = vectors
        .into_iter()
        .map(|ring| clip_to_frame(ring, width_mm, height_mm))
        .filter(|ring| ring.len() >= 3)
        .collect();
    vectors.sort_by(|a, b| polygon_area(b).total_cmp(&polygon_area(a)));
    vectors.dedup();
    let mut cut_lines: Vec<_> = cut_lines
        .into_iter()
        .map(|ring| clip_to_frame(ring, width_mm, height_mm))
        .filter(|ring| ring.len() >= 3)
        .collect();
    cut_lines.sort_by(|a, b| polygon_area(b).total_cmp(&polygon_area(a)));
    cut_lines.dedup();
    let largest = rings
        .first()
        .ok_or("SVG 中没有可用于异形拼版的闭合路径或图片裁剪轮廓")?;
    let fallback = if largest.len() <= 2048
        && polygon_area(largest) > 1e-8
        && !has_self_intersection(largest)
        && {
            let largest_index = OuterPolyIndex::new(largest);
            rings.iter().skip(1).all(|ring| largest_index.encloses(ring))
        } {
        largest.clone()
    } else {
        convex_envelope(&rings)
    };
    // Some files omit the outer cut path but contain a clipped figure plus a
    // separate hanging-hole ring. One contour cannot represent disconnected
    // pieces: enclose all components instead of keeping only the little hole.
    // Complete enclosing cut paths keep their original concavities above.
    let (verified, verify_ms) = verified_vector_outline(
        tree,
        &vectors,
        &cut_lines,
        &fallback,
        width_mm,
        height_mm,
        exclude_black_ref,
    );
    Ok((verified.unwrap_or(fallback), verify_ms, exclude_black_ref))
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine;

    const IMAGE: &str = r#"<image width="20" height="20" href="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6rCkAAAAASUVORK5CYII="/>"#;

    fn footprint(svg: &str) -> Ring {
        let tree = usvg::Tree::from_str(svg, &usvg::Options::default()).unwrap();
        extract(&tree, 30.0, 30.0).unwrap()
    }

    /// Point-in-ring test used by the outline assertions. The production
    /// spatial index answers the same question for a sampled contour.
    fn contains(ring: &[[f64; 2]], point: [f64; 2]) -> bool {
        OuterPolyIndex::new(ring).contains(point)
    }

    fn transparent_artwork(concave: bool) -> String {
        let mut pixmap = tiny_skia::Pixmap::new(30, 30).unwrap();
        for y in 3..23 {
            for x in 3..23 {
                if !concave || x < 9 || y < 9 {
                    pixmap.pixels_mut()[y * 30 + x] =
                        tiny_skia::PremultipliedColorU8::from_rgba(255, 0, 0, 255).unwrap();
                }
            }
        }
        format!(
            r#"<image width="30" height="30" href="data:image/png;base64,{}"/>"#,
            base64::engine::general_purpose::STANDARD.encode(pixmap.encode_png().unwrap())
        )
    }

    #[test]
    fn layered_pngs_switch_to_sequential_rendering_without_exceeding_the_live_limit() {
        let mut budget = RenderBudget {
            can_direct_render: true,
            ..Default::default()
        };
        assert!(!budget.reserve_png(MAX_LIVE_PNG_PIXELS + 1.0));
        assert!(budget.reserve_png(1885.0 * 2267.0));
        assert!(budget.can_direct_render);
        assert!(budget.reserve_png(3576.0 * 4301.0));
        assert!(!budget.can_direct_render);
        assert_eq!(budget.images, 2);
        budget.decoded_pixels = MAX_TOTAL_PNG_PIXELS;
        assert!(!budget.reserve_png(1.0));
    }

    #[test]
    fn offscreen_geometry_in_a_clipped_import_does_not_inflate_the_bitmap_frame() {
        let svg = format!(
            r##"<svg xmlns="http://www.w3.org/2000/svg" width="30" height="30">
            <defs><clipPath id="frame"><rect width="30" height="30"/></clipPath></defs>
            <g clip-path="url(#frame)">{}<path d="M800 800h10v10z"/></g>
            <path d="M2 2H24V10H10V24H2Z" fill="none" stroke="red" stroke-width=".05"/></svg>"##,
            transparent_artwork(true)
        );
        let ring = footprint(&svg);
        assert!(!contains(&ring, [20., 20.]));
        assert!(contains(&ring, [5., 20.]));
    }

    #[test]
    fn transparent_image_clip_does_not_expand_a_complete_concave_cut() {
        let svg = format!(
            r##"<svg xmlns="http://www.w3.org/2000/svg" width="30" height="30"><defs><clipPath id="bitmap-frame"><rect width="30" height="30"/></clipPath></defs><g clip-path="url(#bitmap-frame)">{}</g><path id="arbitrary-cut-name" d="M2 2H24V10H10V24H2Z" fill="none" stroke="red" stroke-width=".05"/><circle cx="5" cy="5" r="1" fill="none" stroke="red" stroke-width=".05"/></svg>"##,
            transparent_artwork(true)
        );
        let ring = footprint(&svg);
        assert!(
            (polygon_area(&ring) - 288.0).abs() < 1e-5,
            "{}",
            polygon_area(&ring)
        );
        assert!(!contains(&ring, [20., 20.]));
        assert!(contains(&ring, [5., 20.]));
    }

    #[test]
    fn magenta_die_line_remains_the_footprint_when_print_bleed_extends_beyond_it() {
        let svg = format!(
            r##"<svg xmlns="http://www.w3.org/2000/svg" width="30" height="30">{}<path d="M4 4H25V25H4Z" fill="none" stroke="#E40683" stroke-width=".05"/></svg>"##,
            transparent_artwork(true)
        );
        let ring = footprint(&svg);
        assert!((polygon_area(&ring) - 441.0).abs() < 1e-5);
        assert!(!contains(&ring, [3.5, 10.0]));
        assert!(contains(&ring, [10.0, 10.0]));
    }

    #[test]
    fn missing_or_incomplete_cut_never_replaces_the_bitmap_with_a_hole() {
        for clipped in [false, true] {
            for outline in [
                r#"<circle cx="5" cy="5" r="1" fill="none" stroke="red"/>"#,
                r#"<path d="M2 2H24V10H10V24H2Z" fill="none" stroke="red" stroke-width=".05"/>"#,
            ] {
                let svg = format!(
                    r##"<svg xmlns="http://www.w3.org/2000/svg" width="30" height="30"><defs><clipPath id="bitmap-frame"><rect width="30" height="30"/></clipPath></defs><g {}>{}</g>{outline}</svg>"##,
                    if clipped {
                        r##"clip-path="url(#bitmap-frame)""##
                    } else {
                        ""
                    },
                    transparent_artwork(false)
                );
                let ring = footprint(&svg);
                assert!(
                    contains(&ring, [20., 20.]),
                    "clipped={clipped}, area={}",
                    polygon_area(&ring)
                );
            }
        }
    }

    #[test]
    fn faint_artwork_and_disconnected_vectors_are_not_silently_dropped() {
        let svg = format!(
            r#"<svg xmlns="http://www.w3.org/2000/svg" width="30" height="30"><g opacity=".01">{}</g><circle cx="5" cy="5" r="1" fill="none" stroke="red"/></svg>"#,
            transparent_artwork(false)
        );
        assert!(contains(&footprint(&svg), [20., 20.]));
        let svg = format!(
            r#"<svg xmlns="http://www.w3.org/2000/svg" width="30" height="30">{}<path d="M2 2H24V10H10V24H2Z" fill="none" stroke="red" stroke-width=".05"/><rect x="25" y="25" width="2" height="2"/></svg>"#,
            transparent_artwork(true)
        );
        assert!(contains(&footprint(&svg), [26., 26.]));
    }

    #[test]
    fn exceeding_the_render_budget_keeps_the_safe_bitmap_frame() {
        let svg = format!(
            r#"<svg xmlns="http://www.w3.org/2000/svg" width="30" height="30">{}<path d="M2 2H24V10H10V24H2Z" fill="none" stroke="red" stroke-width=".05"/></svg>"#,
            transparent_artwork(true)
        );
        let tree = usvg::Tree::from_str(&svg, &usvg::Options::default()).unwrap();
        let ring = extract(&tree, 3000.0, 3000.0).unwrap();
        assert!((polygon_area(&ring) - 9_000_000.0).abs() < 1e-5);
    }

    #[test]
    fn malformed_png_cannot_make_a_hanging_hole_look_like_the_whole_product() {
        let mut pixmap = tiny_skia::Pixmap::new(30, 30).unwrap();
        pixmap.fill(tiny_skia::Color::WHITE);
        let mut png = pixmap.encode_png().unwrap();
        let idat = png.windows(4).position(|bytes| bytes == b"IDAT").unwrap();
        png[idat + 4] ^= 0xff;
        assert!(tiny_skia::Pixmap::decode_png(&png).is_err());
        let svg = format!(
            r#"<svg xmlns="http://www.w3.org/2000/svg" width="30" height="30"><image width="30" height="30" href="data:image/png;base64,{}"/><circle cx="5" cy="5" r="1" fill="none" stroke="red"/></svg>"#,
            base64::engine::general_purpose::STANDARD.encode(png)
        );
        assert!(contains(&footprint(&svg), [20., 20.]));
    }

    #[test]
    fn alpha_quantization_noise_has_a_small_budget_but_translucent_artwork_does_not() {
        let mut artwork = tiny_skia::Pixmap::new(400, 400).unwrap();
        let mut coverage = tiny_skia::Pixmap::new(400, 400).unwrap();
        artwork.fill(tiny_skia::Color::WHITE);
        coverage.fill(tiny_skia::Color::WHITE);
        for index in 0..64 {
            artwork.pixels_mut()[index] =
                tiny_skia::PremultipliedColorU8::from_rgba(1, 0, 0, 1).unwrap();
            coverage.pixels_mut()[index] = tiny_skia::PremultipliedColorU8::TRANSPARENT;
        }
        assert!(raster_coverage_fits(&artwork, &coverage));
        artwork.pixels_mut()[0] = tiny_skia::PremultipliedColorU8::from_rgba(2, 0, 0, 2).unwrap();
        assert!(!raster_coverage_fits(&artwork, &coverage));
        artwork.pixels_mut()[0] = tiny_skia::PremultipliedColorU8::from_rgba(1, 0, 0, 1).unwrap();
        artwork.pixels_mut()[64] = tiny_skia::PremultipliedColorU8::from_rgba(1, 0, 0, 1).unwrap();
        coverage.pixels_mut()[64] = tiny_skia::PremultipliedColorU8::TRANSPARENT;
        assert!(!raster_coverage_fits(&artwork, &coverage));
        artwork.fill(tiny_skia::Color::from_rgba8(0, 0, 0, 1));
        coverage.fill(tiny_skia::Color::TRANSPARENT);
        assert!(!raster_coverage_fits(&artwork, &coverage));
    }

    #[test]
    #[ignore = "set PRINTFLOW_FOOTPRINT_JOB to a local JSON job to verify real source SVGs"]
    fn real_svg_job_preserves_available_cut_contours() {
        let input =
            std::env::var_os("PRINTFLOW_FOOTPRINT_JOB").expect("explicit source job required");
        let record: serde_json::Value =
            serde_json::from_slice(&std::fs::read(input).unwrap()).unwrap();
        let images = record["images"].as_array().unwrap();
        let mut output = Vec::new();
        let mut preserved_concave = 0;
        for (index, image) in images.iter().enumerate() {
            let started = std::time::Instant::now();
            let data = std::fs::read(image["filePath"].as_str().unwrap()).unwrap();
            let tree = usvg::Tree::from_data(&data, &crate::assets::options()).unwrap();
            let width = image["widthMm"].as_f64().unwrap();
            let height = image["heightMm"].as_f64().unwrap();
            let polygon = extract(&tree, width, height).unwrap();
            let mut supports = Vec::new();
            let mut vectors = Vec::new();
            collect(
                tree.root(),
                Transform::from_scale(
                    width as f32 / tree.size().width(),
                    height as f32 / tree.size().height(),
                ),
                None,
                false,
                &mut supports,
                &mut vectors,
                &mut Vec::new(),
            )
            .unwrap();

            let largest_vector = vectors
                .iter()
                .map(|ring| polygon_area(ring))
                .fold(0.0, f64::max);
            let area = polygon_area(&polygon);
            let matches_vector = largest_vector > 0.0 && (area - largest_vector).abs() < 0.01;
            if matches_vector
                && polygon_area(&convex_envelope(std::slice::from_ref(&polygon))) > area * 1.001
            {
                preserved_concave += 1;
            }
            eprintln!("source={index} area_mm2={area:.3} largest_vector_mm2={largest_vector:.3} preserves_vector={matches_vector} elapsed_ms={}", started.elapsed().as_millis());
            assert!(!has_self_intersection(&polygon));
            output.push(serde_json::json!({"id":image["id"], "polygon": polygon}));
        }
        let required: usize = std::env::var("PRINTFLOW_FOOTPRINT_EXPECT_CONCAVE")
            .ok()
            .and_then(|value| value.parse().ok())
            .unwrap_or(1);
        assert!(
            preserved_concave >= required,
            "retained {preserved_concave} concave vector outlines; required {required}"
        );
        if let Some(path) = std::env::var_os("PRINTFLOW_FOOTPRINT_OUTPUT") {
            std::fs::write(path, serde_json::to_vec_pretty(&output).unwrap()).unwrap();
        }
    }

    #[test]
    fn disjoint_shapes_are_both_reserved_and_complete_concave_outline_stays_concave() {
        let ring = footprint(
            r#"<svg xmlns="http://www.w3.org/2000/svg" width="30" height="30"><path d="M1 1H5V5H1Z M20 20H25V25H20Z"/></svg>"#,
        );
        for p in [[1., 1.], [5., 5.], [20., 20.], [25., 25.]] {
            assert!(contains(&ring, p));
        }
        let ring = footprint(
            r#"<svg xmlns="http://www.w3.org/2000/svg" width="30" height="30"><path d="M1 1H25V10H10V25H1Z" fill="none" stroke="red"/><circle cx="5" cy="5" r="1" fill="none" stroke="red"/></svg>"#,
        );
        assert!(contains(&ring, [5., 20.]));
        assert!(!contains(&ring, [20., 20.]));
    }

    #[test]
    fn clip_instances_apply_group_and_object_bbox_transforms_and_ignore_unused_defs() {
        let ring = footprint(&format!(
            r##"<svg xmlns="http://www.w3.org/2000/svg" width="30" height="30"><defs><clipPath id="used" transform="translate(1 2)"><path transform="translate(2 1)" d="M0 0H5V5H0Z"/></clipPath><clipPath id="unused"><rect width="30" height="30"/></clipPath></defs><g transform="translate(4 3)" clip-path="url(#used)">{IMAGE}</g><g opacity="0"><rect width="30" height="30"/></g></svg>"##
        ));
        assert!((polygon_area(&ring) - 25.).abs() < 1e-6);
        assert!(contains(&ring, [7., 6.]));
        assert!(contains(&ring, [12., 11.]));
        assert!(!contains(&ring, [1., 1.]));
        let ring = footprint(&format!(
            r##"<svg xmlns="http://www.w3.org/2000/svg" width="30" height="30"><defs><clipPath id="used" clipPathUnits="objectBoundingBox"><path d="M.25 .25H.75V.75H.25Z"/></clipPath></defs><g clip-path="url(#used)">{IMAGE}</g></svg>"##
        ));
        assert!((polygon_area(&ring) - 100.).abs() < 1e-5);
        assert!(contains(&ring, [5., 5.]));
        assert!(contains(&ring, [15., 15.]));
        assert!(!contains(&ring, [1., 1.]));
    }

    #[test]
    fn multiple_clipped_figures_never_discard_a_disconnected_piece() {
        let ring = footprint(&format!(
            r##"<svg xmlns="http://www.w3.org/2000/svg" width="30" height="30"><defs><clipPath id="used"><path d="M1 1H5V5H1Z M15 15H19V19H15Z"/></clipPath></defs><g clip-path="url(#used)">{IMAGE}</g></svg>"##
        ));
        assert!(contains(&ring, [1., 1.]));
        assert!(contains(&ring, [19., 19.]));
        assert!(polygon_area(&ring) > 32.);
    }

    #[test]
    fn viewport_clipping_and_self_crossings_never_reduce_artwork_to_a_hole() {
        let ring = footprint(
            r#"<svg xmlns="http://www.w3.org/2000/svg" width="30" height="30"><path d="M-10 -10L25 25L-10 25L25 -10Z"/><circle cx="26" cy="26" r="1"/></svg>"#,
        );
        assert!(contains(&ring, [0., 0.]));
        assert!(contains(&ring, [25., 25.]));
        assert!(contains(&ring, [0., 25.]));
        assert!(ring
            .iter()
            .all(|p| p[0] >= 0. && p[1] >= 0. && p[0] <= 30. && p[1] <= 30.));
        assert!(!has_self_intersection(&ring));
    }

    #[test]
    fn protruding_black_reference_line_is_excluded_when_red_cutline_exists() {
        for black_stroke in ["#000000", "#231815", "#231F20"] {
            let svg = format!(
                r##"<svg xmlns="http://www.w3.org/2000/svg" width="30" height="40"><path id="red-cut" d="M5 10H25V38H5Z" fill="none" stroke="#E5007F" stroke-width="0.2"/><path id="black-clip" d="M11 1H19V34H11Z" fill="none" stroke="{black_stroke}" stroke-width="0.2"/></svg>"##
            );
            let tree = usvg::Tree::from_str(&svg, &usvg::Options::default()).unwrap();
            let (ring, _, excluded) = extract_profiled(&tree, 30.0, 40.0).unwrap();
            assert!(excluded, "expected black reference stroke {black_stroke} to be excluded");
            let min_y = ring.iter().map(|p| p[1]).fold(f64::INFINITY, f64::min);
            assert!(
                (min_y - 10.0).abs() < 1e-5,
                "protruding black clip should not pull min_y up to 1.0, got {min_y}"
            );
            assert!((polygon_area(&ring) - 560.0).abs() < 1e-4);
        }
    }

    #[test]
    fn pure_black_base_without_red_cutline_is_never_excluded() {
        let svg = r##"<svg xmlns="http://www.w3.org/2000/svg" width="30" height="30"><path d="M2 2H28V20H2Z" fill="none" stroke="#000000" stroke-width="0.2"/></svg>"##;
        let tree = usvg::Tree::from_str(svg, &usvg::Options::default()).unwrap();
        let (ring, _, excluded) = extract_profiled(&tree, 30.0, 30.0).unwrap();
        assert!(!excluded);
        assert!((polygon_area(&ring) - 468.0).abs() < 1e-4);
    }
}
