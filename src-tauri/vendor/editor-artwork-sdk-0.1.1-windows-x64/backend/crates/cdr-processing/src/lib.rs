//! Shared millimetre geometry engine for HTTP and browser WASM. No I/O or database access.
use cdr_domain::{ClosedPath, PathSegment, PointMm};
use cdr_raster::{
    AlphaMask, CurvedPolygon, DEFAULT_BRIDGE_WIDTH_MM, HolePlacementSettings, OutlineSettings,
    combine_positioned_hole, offset_traced_outline,
};
use geo::{
    Area, BooleanOps, BoundingRect, Buffer, Coord, LineString, MapCoords, MultiPolygon, Polygon,
    Simplify,
};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
pub mod outline_shapes;
pub mod physical_fit;
pub mod process;
pub mod tinplate;
#[derive(Debug, thiserror::Error)]
pub enum GeometryError {
    #[error("{0}")]
    BadRequest(String),
    #[error("{0}")]
    Processing(String),
}
#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct GeometryConfig {
    pub contour: Option<ContourConfig>,
    pub hole: Option<HoleConfig>,
    pub standee: Option<StandeeConfig>,
}
#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct Request {
    pub mode: String,
    pub outline_shape: String,
    pub image_offset_x_mm: f64,
    pub image_offset_y_mm: f64,
    pub width_mm: Option<f64>,
    pub height_mm: Option<f64>,
    pub target_width_mm: Option<f64>,
    pub target_height_mm: Option<f64>,
    pub outline_offset_mm: Option<f64>,
    pub tinplate_cut_offset_mm: Option<f64>,
    pub tinplate_bleed_offset_mm: Option<f64>,
    pub alpha_threshold: Option<u8>,
    pub tool_diameter_mm: Option<f64>,
    pub bridge_width_mm: Option<f64>,
    pub smoothing_mm: Option<f64>,
    pub stroke_width_mm: Option<f64>,
    pub stroke_color: Option<String>,
    pub hole_diameter_mm: Option<f64>,
    pub hole_outer_diameter_mm: Option<f64>,
    pub hole_edge_clearance_mm: Option<f64>,
    pub standee_width_mm: Option<f64>,
    pub standee_height_mm: Option<f64>,
    pub standee_step_height_mm: Option<f64>,
    pub holes: Vec<Hole>,
    pub editor_config: Option<GeometryConfig>,
    #[serde(default)]
    pub custom_outline: Option<Vec<Vec<Vec<[f64; 2]>>>>,
    #[serde(default)]
    pub custom_outline_reference_size: Option<[f64; 2]>,
}
#[derive(Debug, Deserialize, Serialize, Clone, Copy, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum HoleKind {
    #[default]
    Round,
    Standee,
}

#[derive(Debug, Deserialize, Serialize, Clone, Copy)]
pub struct Hole {
    #[serde(default)]
    pub kind: HoleKind,
    pub x: f64,
    pub y: f64,
    #[serde(default)]
    pub diameter_mm: f64,
    #[serde(default)]
    pub width_mm: f64,
    #[serde(default)]
    pub height_mm: f64,
    #[serde(default = "default_standee_step_height")]
    pub step_height_mm: f64,
    #[serde(default = "default_clearance")]
    pub edge_clearance_mm: f64,
}

impl Hole {
    fn is_disabled(&self) -> bool {
        self.kind == HoleKind::Round && self.diameter_mm == 0.0
    }
}

pub fn default_clearance() -> f64 {
    2.0
}

pub fn default_standee_step_height() -> f64 {
    4.0
}

// Leave a visible overlap at the contour/standee contact. Exact tangency can
// rasterise as a hairline seam even though polygon union reports one ring.
pub const STANDEE_CONTACT_OVERLAP_MM: f64 = 0.2;
pub const STANDEE_CORNER_RADIUS_MM: f64 = 2.0;

pub fn standee_minimum_height(step_height: f64) -> f64 {
    step_height + STANDEE_CORNER_RADIUS_MM * 2.0
}

#[derive(Debug, Deserialize, Serialize, Clone, Default)]
#[serde(default)]
pub struct ContourConfig {
    /// Missing switches stay enabled for existing configurations.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shapes: Option<BTreeMap<String, bool>>,
    #[serde(alias = "outline_offset")]
    pub outline_offset_mm: Option<f64>,
    #[serde(alias = "outline_offset_presets")]
    pub outline_offset_presets_mm: Vec<f64>,
    #[serde(default)]
    pub presets: Vec<ContourPreset>,
    #[serde(default)]
    pub default_preset_id: Option<String>,
    pub stroke_width_mm: Option<f64>,
    pub stroke_color: Option<String>,
    pub alpha_threshold: Option<u8>,
    pub tool_diameter_mm: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bridge_width_mm: Option<f64>,
    pub smoothing_mm: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tinplate_cut_offset_mm: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tinplate_bleed_offset_mm: Option<f64>,
}

#[derive(Debug, Deserialize, Serialize, Clone, Default)]
#[serde(default)]
pub struct ContourPreset {
    pub id: Option<String>,
    pub name: String,
    #[serde(alias = "value", alias = "offset_mm")]
    pub value_mm: f64,
}

#[derive(Debug, Deserialize, Serialize, Clone, Default)]
#[serde(default)]
pub struct HoleConfig {
    pub presets: Vec<HolePreset>,
    pub default_preset_id: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub position_presets: Vec<HolePositionPreset>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_position_preset_id: Option<String>,
    #[serde(alias = "diameter")]
    pub diameter_mm: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub outer_diameter_mm: Option<f64>,
    #[serde(alias = "clearance", alias = "edge_clearance")]
    pub edge_clearance_mm: Option<f64>,
}

#[derive(Debug, Deserialize, Serialize, Clone, Default)]
#[serde(default)]
pub struct HolePositionPreset {
    pub id: Option<String>,
    pub name: String,
    #[serde(alias = "x", alias = "x_percent")]
    pub x_ratio: f64,
    #[serde(alias = "y", alias = "y_percent")]
    pub y_ratio: f64,
}

#[derive(Debug, Deserialize, Serialize, Clone, Default)]
#[serde(default)]
pub struct HolePreset {
    pub id: Option<String>,
    pub name: String,
    #[serde(alias = "diameter")]
    pub diameter_mm: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub outer_diameter_mm: Option<f64>,
    #[serde(alias = "clearance", alias = "edge_clearance")]
    pub edge_clearance_mm: f64,
}

#[derive(Debug, Deserialize, Serialize, Clone, Default)]
#[serde(default)]
pub struct StandeeConfig {
    pub presets: Vec<StandeePreset>,
    pub default_preset_id: Option<String>,
    #[serde(alias = "width")]
    pub width_mm: Option<f64>,
    #[serde(alias = "height")]
    pub height_mm: Option<f64>,
    #[serde(alias = "step_height", alias = "stepHeight")]
    pub step_height_mm: Option<f64>,
}

#[derive(Debug, Deserialize, Serialize, Clone, Default)]
#[serde(default)]
pub struct StandeePreset {
    pub id: Option<String>,
    pub name: String,
    #[serde(alias = "width")]
    pub width_mm: f64,
    #[serde(alias = "height")]
    pub height_mm: f64,
    #[serde(alias = "step_height", alias = "stepHeight")]
    pub step_height_mm: f64,
}

/// A finished SVG uses physical millimetres directly, without scaling holes or offsets.
pub fn finished_product_viewport(mut svg: String, bounds: geo::Rect<f64>) -> String {
    let start = svg.find("<svg").expect("generated SVG has a root");
    let end = start + svg[start..].find('>').unwrap() + 1;
    let mut root = svg[start..end].to_owned();
    for (name, value) in [
        ("width", format!("{:.4}mm", bounds.width())),
        ("height", format!("{:.4}mm", bounds.height())),
        (
            "viewBox",
            format!(
                "{:.4} {:.4} {:.4} {:.4}",
                bounds.min().x,
                bounds.min().y,
                bounds.width(),
                bounds.height()
            ),
        ),
        ("data-output-scale", "1".to_owned()),
    ] {
        let prefix = format!(" {name}=\"");
        let attribute = format!("{prefix}{value}\"");
        if let Some(at) = root.find(&prefix) {
            let last = at + prefix.len() + root[at + prefix.len()..].find('"').unwrap() + 1;
            root.replace_range(at..last, &attribute);
        } else {
            root.insert_str(root.len() - 1, &attribute);
        }
    }
    svg.replace_range(start..end, &root);
    svg
}

pub struct BuiltGeometry {
    pub geometry: MultiPolygon<f64>,
    pub clip_geometry: MultiPolygon<f64>,
    pub curves: Option<Vec<CurvedPolygon>>,
    pub image_offset: [f64; 2],
    pub base_geometry: Vec<Vec<Vec<[f64; 2]>>>,
    pub base_path: String,
    pub base_clip_path: String,
    pub hole_positions: Vec<Hole>,
    pub tinplate: Option<tinplate::TinplateGeometry>,
}

pub fn resolve_tinplate_offsets(request: &Request) -> Result<(f64, f64), GeometryError> {
    let contour = request
        .editor_config
        .as_ref()
        .and_then(|config| config.contour.as_ref());
    let cut = request
        .tinplate_cut_offset_mm
        .or_else(|| contour.and_then(|c| c.tinplate_cut_offset_mm))
        .unwrap_or(tinplate::DEFAULT_CUT_OFFSET_MM);
    let bleed = request
        .tinplate_bleed_offset_mm
        .or_else(|| contour.and_then(|c| c.tinplate_bleed_offset_mm))
        .unwrap_or(tinplate::DEFAULT_BLEED_OFFSET_MM);
    if ![cut, bleed].iter().all(|v| v.is_finite() && (0.0..=50.0).contains(v)) {
        return Err(GeometryError::BadRequest(
            "Tinplate offsets must be between 0 and 50 mm.".into(),
        ));
    }
    Ok((cut, bleed))
}

pub fn resolve_bridge_width_mm(
    requested: Option<f64>,
    contour: Option<&ContourConfig>,
) -> Result<f64, GeometryError> {
    let width = requested
        .or_else(|| contour.and_then(|config| config.bridge_width_mm))
        .unwrap_or(DEFAULT_BRIDGE_WIDTH_MM);
    if !width.is_finite() || width < 0.0 {
        return Err(GeometryError::BadRequest(
            "bridge_width_mm must be finite and zero or greater.".into(),
        ));
    }
    Ok(width)
}

fn clamp_vec(dx: f64, dy: f64, max_len: f64) -> (f64, f64) {
    let len = dx.hypot(dy);
    if len <= max_len || len <= 1e-9 {
        (dx, dy)
    } else {
        let scale = max_len / len;
        (dx * scale, dy * scale)
    }
}

fn smooth_ring_from_nodes(raw: &[[f64; 2]]) -> Option<(LineString<f64>, ClosedPath)> {
    let mut pts: Vec<[f64; 2]> = raw
        .iter()
        .copied()
        .filter(|p| p[0].is_finite() && p[1].is_finite())
        .collect();
    if pts.len() > 1 {
        let first = pts[0];
        let last = *pts.last().unwrap();
        if (first[0] - last[0]).hypot(first[1] - last[1]) <= 1e-5 {
            pts.pop();
        }
    }
    let n = pts.len();
    if n < 3 {
        return None;
    }
    let mut segments = Vec::with_capacity(n);
    let mut sampled = Vec::with_capacity(n * 16 + 1);
    for i in 0..n {
        let p0 = pts[(i + n - 1) % n];
        let p1 = pts[i];
        let p2 = pts[(i + 1) % n];
        let p3 = pts[(i + 2) % n];
        let seg_len = (p2[0] - p1[0]).hypot(p2[1] - p1[1]);
        let max_handle = seg_len * 0.42;
        let (t1x, t1y) = clamp_vec((p2[0] - p0[0]) / 6.0, (p2[1] - p0[1]) / 6.0, max_handle);
        let (t2x, t2y) = clamp_vec((p3[0] - p1[0]) / 6.0, (p3[1] - p1[1]) / 6.0, max_handle);
        let cp1 = [p1[0] + t1x, p1[1] + t1y];
        let cp2 = [p2[0] - t2x, p2[1] - t2y];
        segments.push(PathSegment::CubicBezier {
            start: PointMm::new(p1[0], p1[1]),
            control_start: PointMm::new(cp1[0], cp1[1]),
            control_end: PointMm::new(cp2[0], cp2[1]),
            end: PointMm::new(p2[0], p2[1]),
        });
        const SAMPLES: usize = 16;
        for s in 0..SAMPLES {
            let t = s as f64 / SAMPLES as f64;
            let u = 1.0 - t;
            let u2 = u * u;
            let t2 = t * t;
            let a = u2 * u;
            let b = 3.0 * u2 * t;
            let c = 3.0 * u * t2;
            let d = t2 * t;
            sampled.push(Coord {
                x: a * p1[0] + b * cp1[0] + c * cp2[0] + d * p2[0],
                y: a * p1[1] + b * cp1[1] + c * cp2[1] + d * p2[1],
            });
        }
    }
    if let Some(first) = sampled.first().copied() {
        sampled.push(first);
    }
    let closed_path = ClosedPath::try_new(segments).ok()?;
    Some((LineString::new(sampled), closed_path))
}

fn parse_custom_outline(
    raw: &[Vec<Vec<[f64; 2]>>],
) -> Result<(MultiPolygon<f64>, Vec<CurvedPolygon>), GeometryError> {
    let mut polygons = Vec::new();
    let mut curved_polygons = Vec::new();
    for poly in raw {
        let Some(exterior_raw) = poly.first() else {
            continue;
        };
        let Some((exterior, exterior_curve)) = smooth_ring_from_nodes(exterior_raw) else {
            continue;
        };
        let mut interiors = Vec::new();
        let mut interior_curves = Vec::new();
        for ring_raw in poly.iter().skip(1) {
            if let Some((ring, curve)) = smooth_ring_from_nodes(ring_raw) {
                interiors.push(ring);
                interior_curves.push(curve);
            }
        }
        polygons.push(Polygon::new(exterior, interiors));
        curved_polygons.push(CurvedPolygon {
            exterior: exterior_curve,
            interiors: interior_curves,
        });
    }
    if polygons.is_empty() {
        return Err(GeometryError::BadRequest("自定义巡边轮廓为空或节点不足".into()));
    }
    let raw_mp = MultiPolygon::new(polygons);
    let cleaned = raw_mp.buffer(0.0);
    let valid_mp = if cleaned.0.is_empty() { raw_mp } else { cleaned };
    Ok((valid_mp, curved_polygons))
}

pub fn build_geometry(
    request: &Request,
    mask: &AlphaMask,
    width: f64,
    height: f64,
    settings: OutlineSettings,
    traced: Option<&MultiPolygon<f64>>,
    trace_size: [f64; 2],
) -> Result<BuiltGeometry, GeometryError> {
    if let Some(outline) = traced {
        return build_geometry_from_trace(request, width, height, settings, Some((outline, Some(trace_size))));
    }
    let outline = if request.outline_shape == "customize"
        && request.custom_outline.as_deref().is_none_or(|polygons| polygons.is_empty())
    {
        Some(mask.trace_contour(width, height, settings)
            .map_err(|error| GeometryError::Processing(error.to_string()))?)
    } else {
        None
    };
    build_geometry_from_trace(request, width, height, settings, outline.as_ref().map(|outline| (outline, None)))
}

fn build_geometry_from_trace(
    request: &Request,
    width: f64,
    height: f64,
    settings: OutlineSettings,
    traced: Option<(&MultiPolygon<f64>, Option<[f64; 2]>)>,
) -> Result<BuiltGeometry, GeometryError> {
    let mut tinplate_geometry: Option<tinplate::TinplateGeometry> = None;
    let mut custom_curves: Option<Vec<CurvedPolygon>> = None;
    let (mut geometry, mut clip_geometry) = if let Some(custom_raw) = request
        .custom_outline
        .as_deref()
        .filter(|polygons| !polygons.is_empty())
    {
        let (outline, curved) = parse_custom_outline(custom_raw)?;
        custom_curves = Some(curved);
        (outline.clone(), outline)
    } else if request.outline_shape == "customize" {
        let (source, fit_size) = traced
            .ok_or_else(|| GeometryError::Processing("缺少图稿轮廓".into()))?;
        let outline = if let Some(trace_size) = fit_size {
            let scaled = source.map_coords(|Coord { x, y }| Coord {
                x: x * width / trace_size[0],
                y: y * height / trace_size[1],
            });
            let filtered = MultiPolygon::new(
                scaled
                    .0
                    .into_iter()
                    .filter(|polygon| {
                        polygon.unsigned_area() >= settings.minimum_component_area_mm2
                    })
                    .collect(),
            )
            .simplify(settings.smoothing_mm);
            offset_traced_outline(&filtered, settings)
        } else {
            offset_traced_outline(source, settings)
        }
        .map_err(|e| GeometryError::Processing(e.to_string()))?;
        (outline.clone(), outline)
    } else if tinplate::is_tinplate(&request.outline_shape) {
        let (cut_offset_mm, bleed_offset_mm) = resolve_tinplate_offsets(request)?;
        let display_box = tinplate::resolve_display_box(request.target_width_mm, request.target_height_mm);
        let tp = tinplate::generate(
            &request.outline_shape,
            display_box[0],
            display_box[1],
            [width / 2.0, height / 2.0],
            cut_offset_mm,
            bleed_offset_mm,
        )
        .map_err(GeometryError::BadRequest)?;
        let cut = tp.cut.clone();
        let bleed = tp.bleed.clone();
        tinplate_geometry = Some(tp);
        (cut, bleed)
    } else {
        let inner = outline_shapes::generate(&request.outline_shape, width, height, 0.0)
            .map_err(GeometryError::BadRequest)?;
        let expanded =
            outline_shapes::generate(&request.outline_shape, width, height, settings.offset_mm)
                .map_err(GeometryError::BadRequest)?;
        (expanded, inner)
    };
    let image_offset = if request.outline_shape == "customize" {
        [0.0, 0.0]
    } else {
        let bounds = tinplate_geometry
            .as_ref()
            .and_then(|tp| tp.bleed.bounding_rect())
            .or_else(|| geometry.bounding_rect())
            .ok_or_else(|| GeometryError::Processing("Empty outline".into()))?;
        let clamp = |value: f64, min: f64, max: f64, size: f64| {
            if size > max - min + 1e-6 {
                value.clamp(max - size, min)
            } else {
                0.0
            }
        };
        [
            clamp(
                request.image_offset_x_mm,
                bounds.min().x,
                bounds.max().x,
                width,
            ),
            clamp(
                request.image_offset_y_mm,
                bounds.min().y,
                bounds.max().y,
                height,
            ),
        ]
    };
    let mut curves: Option<Vec<CurvedPolygon>> = if request.mode == "outline" {
        custom_curves.clone()
    } else {
        None
    };
    let base_geometry: Vec<Vec<Vec<[f64; 2]>>> = tinplate_geometry
        .as_ref()
        .map(|tp| &tp.bleed)
        .unwrap_or(&geometry)
        .iter()
        .map(|polygon| {
            std::iter::once(polygon.exterior())
                .chain(polygon.interiors().iter())
                .map(|ring| ring.0.iter().map(|p| [p.x, p.y]).collect::<Vec<_>>())
                .collect::<Vec<_>>()
        })
        .collect::<Vec<_>>();
    let mut base_path = String::new();
    if let Some(curved) = custom_curves.as_deref() {
        for poly in curved {
            curve_path(&mut base_path, &poly.exterior);
        }
    } else {
        for polygon in &geometry.0 {
            ring(&mut base_path, polygon.exterior());
        }
    }
    let mut base_clip_path = String::new();
    for polygon in &clip_geometry.0 {
        ring(&mut base_clip_path, polygon.exterior());
        for interior in polygon.interiors() {
            ring(&mut base_clip_path, interior);
        }
    }
    let hole_config = request
        .editor_config
        .as_ref()
        .and_then(|config| config.hole.as_ref());
    let standee_config = request
        .editor_config
        .as_ref()
        .and_then(|config| config.standee.as_ref());
    let (config_hole_diameter, config_hole_clearance) = hole_defaults(hole_config);
    let (config_hole_x_ratio, config_hole_y_ratio) = hole_position_defaults(hole_config);
    let (config_standee_width, config_standee_height, config_standee_step_height) =
        standee_defaults(standee_config);
    let requested_holes = request
        .holes
        .iter()
        .copied()
        .map(|mut hole| {
            if hole.kind == HoleKind::Round {
                validate_outer_diameter(Some(hole.diameter_mm), request.hole_outer_diameter_mm)?;
                if let Some(outer) = request.hole_outer_diameter_mm {
                    hole.edge_clearance_mm = (outer - hole.diameter_mm) / 2.0;
                }
            }
            Ok(hole)
        })
        .collect::<Result<Vec<_>, GeometryError>>()?;
    let mut hole_positions = Vec::new();
    match request.mode.as_str() {
        "outline" => {}
        "holes" | "outline_and_holes" => {
            if requested_holes.is_empty() {
                let hole_settings = HolePlacementSettings {
                    diameter_mm: request
                        .hole_diameter_mm
                        .or(config_hole_diameter)
                        .unwrap_or(3.5),
                    edge_clearance_mm: request
                        .hole_outer_diameter_mm
                        .map(|outer| {
                            (outer
                                - request
                                    .hole_diameter_mm
                                    .or(config_hole_diameter)
                                    .unwrap_or(3.5))
                                / 2.0
                        })
                        .or(request.hole_edge_clearance_mm)
                        .or(config_hole_clearance)
                        .unwrap_or(2.0),
                    smoothing_mm: settings.smoothing_mm,
                };
                let combined = combine_positioned_hole(
                    &geometry,
                    hole_settings,
                    config_hole_x_ratio,
                    config_hole_y_ratio,
                )
                .map_err(|e| GeometryError::Processing(e.to_string()))?;
                geometry = combined.geometry;
                curves = combined.curved_geometry;
                if let Some(center) = combined.hole_center {
                    let hole = Hole {
                        kind: HoleKind::Round,
                        x: center.x(),
                        y: center.y(),
                        diameter_mm: hole_settings.diameter_mm,
                        width_mm: 0.0,
                        height_mm: 0.0,
                        step_height_mm: default_standee_step_height(),
                        edge_clearance_mm: hole_settings.edge_clearance_mm,
                    };
                    clip_geometry =
                        apply_image_holes(&clip_geometry, &[hole], &request.outline_shape)
                            .map_err(GeometryError::Processing)?;
                    hole_positions.push(hole);
                }
            } else {
                geometry =
                    apply_holes(&geometry, &requested_holes).map_err(GeometryError::BadRequest)?;
                clip_geometry =
                    apply_image_holes(&clip_geometry, &requested_holes, &request.outline_shape)
                        .map_err(GeometryError::BadRequest)?;
                hole_positions.extend(
                    requested_holes
                        .iter()
                        .copied()
                        .filter(|hole| !hole.is_disabled()),
                );
            }
        }
        "standee" | "outline_and_standee" => {
            if requested_holes.is_empty() {
                let bounds = geometry
                    .bounding_rect()
                    .ok_or_else(|| GeometryError::Processing("无法定位立牌插口".into()))?;
                let hole = snap_standee_to_outline(
                    &geometry,
                    Hole {
                        kind: HoleKind::Standee,
                        x: (bounds.min().x + bounds.max().x) / 2.0,
                        y: bounds.max().y
                            + request
                                .standee_height_mm
                                .or(config_standee_height)
                                .unwrap_or(5.5)
                                / 2.0
                            - 1.0,
                        diameter_mm: 0.0,
                        width_mm: request
                            .standee_width_mm
                            .or(config_standee_width)
                            .unwrap_or(15.6),
                        height_mm: request
                            .standee_height_mm
                            .or(config_standee_height)
                            .unwrap_or(5.5),
                        step_height_mm: request
                            .standee_step_height_mm
                            .or(config_standee_step_height)
                            .unwrap_or_else(default_standee_step_height),
                        edge_clearance_mm: request
                            .hole_edge_clearance_mm
                            .or(config_hole_clearance)
                            // A zero circular-hole margin must not collapse the standee shoulders.
                            .filter(|value| *value != 0.0)
                            .unwrap_or(2.0),
                    },
                );
                geometry = apply_hole(&geometry, hole).map_err(GeometryError::BadRequest)?;
                clip_geometry =
                    apply_hole(&clip_geometry, hole).map_err(GeometryError::BadRequest)?;
                hole_positions.push(hole);
            } else {
                for mut hole in requested_holes.iter().copied() {
                    if hole.kind == HoleKind::Round {
                        validate_outer_diameter(
                            Some(hole.diameter_mm),
                            request.hole_outer_diameter_mm,
                        )?;
                        if let Some(outer) = request.hole_outer_diameter_mm {
                            hole.edge_clearance_mm = (outer - hole.diameter_mm) / 2.0;
                        }
                    }
                    let hole = snap_standee_to_outline(&geometry, hole);
                    geometry = apply_hole(&geometry, hole).map_err(GeometryError::BadRequest)?;
                    clip_geometry =
                        apply_hole(&clip_geometry, hole).map_err(GeometryError::BadRequest)?;
                    if !hole.is_disabled() {
                        hole_positions.push(hole);
                    }
                }
            }
        }
        other => {
            return Err(GeometryError::BadRequest(format!(
                "unsupported mode: {other}"
            )));
        }
    }
    Ok(BuiltGeometry {
        geometry,
        clip_geometry,
        curves,
        image_offset,
        base_geometry,
        base_path,
        base_clip_path,
        hole_positions,
        tinplate: tinplate_geometry,
    })
}

pub fn contour_defaults(config: Option<&ContourConfig>) -> Option<f64> {
    let Some(config) = config else {
        return None;
    };
    let preset = config
        .default_preset_id
        .as_deref()
        .and_then(|id| {
            config
                .presets
                .iter()
                .find(|item| item.id.as_deref() == Some(id))
        })
        .or_else(|| config.presets.first());
    preset
        .map(|value| value.value_mm)
        .or(config.outline_offset_mm)
        .or_else(|| config.outline_offset_presets_mm.first().copied())
}

pub fn hole_defaults(config: Option<&HoleConfig>) -> (Option<f64>, Option<f64>) {
    let Some(config) = config else {
        return (None, None);
    };
    let preset = config
        .default_preset_id
        .as_deref()
        .and_then(|id| {
            config
                .presets
                .iter()
                .find(|item| item.id.as_deref() == Some(id))
        })
        .or_else(|| config.presets.first());
    let diameter = preset.map(|value| value.diameter_mm).or(config.diameter_mm);
    let outer = preset
        .and_then(|value| value.outer_diameter_mm)
        .or(config.outer_diameter_mm);
    let clearance = outer
        .zip(diameter)
        .map(|(outer, inner)| (outer - inner) / 2.0)
        .or_else(|| {
            preset
                .map(|value| value.edge_clearance_mm)
                .or(config.edge_clearance_mm)
        });
    (diameter, clearance)
}

pub fn validate_outer_diameter(
    inner: Option<f64>,
    outer: Option<f64>,
) -> Result<(), GeometryError> {
    if let Some(outer) = outer {
        if !outer.is_finite() || outer < 0.0 || outer < inner.unwrap_or(0.0) {
            return Err(GeometryError::BadRequest(
                "外孔径必须大于或等于中心孔径。".into(),
            ));
        }
    }
    Ok(())
}

pub fn hole_position_defaults(config: Option<&HoleConfig>) -> (f64, f64) {
    let Some(config) = config else {
        return (0.5, 0.0);
    };
    let preset = config
        .default_position_preset_id
        .as_deref()
        .and_then(|id| {
            config
                .position_presets
                .iter()
                .find(|item| item.id.as_deref() == Some(id))
        })
        .or_else(|| {
            config.position_presets.iter().find(|item| {
                matches!(
                    item.id.as_deref(),
                    Some("hole-position-top-center") | Some("top-center")
                )
            })
        })
        .or_else(|| config.position_presets.first());
    preset
        .map(|value| (value.x_ratio, value.y_ratio))
        .unwrap_or((0.5, 0.0))
}

pub fn default_hole_position_presets() -> Vec<HolePositionPreset> {
    vec![
        HolePositionPreset {
            id: Some("hole-position-top".into()),
            name: "顶部".into(),
            x_ratio: 0.5,
            y_ratio: 0.07,
        },
        HolePositionPreset {
            id: Some("hole-position-top-center".into()),
            name: "顶部居中".into(),
            x_ratio: 0.5,
            y_ratio: 0.13,
        },
        HolePositionPreset {
            id: Some("hole-position-bottom-center".into()),
            name: "底部居中".into(),
            x_ratio: 0.5,
            y_ratio: 0.87,
        },
    ]
}

pub fn standee_defaults(config: Option<&StandeeConfig>) -> (Option<f64>, Option<f64>, Option<f64>) {
    let Some(config) = config else {
        return (None, None, None);
    };
    let preset = config
        .default_preset_id
        .as_deref()
        .and_then(|id| {
            config
                .presets
                .iter()
                .find(|item| item.id.as_deref() == Some(id))
        })
        .or_else(|| config.presets.first());
    (
        preset.map(|value| value.width_mm).or(config.width_mm),
        preset.map(|value| value.height_mm).or(config.height_mm),
        preset
            .map(|value| value.step_height_mm)
            .or(config.step_height_mm),
    )
}

pub fn apply_hole(outline: &MultiPolygon<f64>, hole: Hole) -> Result<MultiPolygon<f64>, String> {
    apply_holes(outline, &[hole])
}

pub fn apply_holes(
    outline: &MultiPolygon<f64>,
    holes: &[Hole],
) -> Result<MultiPolygon<f64>, String> {
    combine_holes(outline, holes, true)
}

pub fn apply_image_holes(
    clip: &MultiPolygon<f64>,
    holes: &[Hole],
    shape: &str,
) -> Result<MultiPolygon<f64>, String> {
    // Shape artwork stays inside its original inner boundary. The added round
    // support is cuttable material, but must not extend the printable region.
    combine_holes(clip, holes, shape == "customize")
}

pub fn combine_holes(
    outline: &MultiPolygon<f64>,
    holes: &[Hole],
    include_round_support: bool,
) -> Result<MultiPolygon<f64>, String> {
    let mut supported = outline.clone();
    let mut openings = MultiPolygon::new(Vec::new());
    for hole in holes {
        let (support, opening) = hole_shapes(outline, *hole)?;
        if hole.is_disabled() {
            continue;
        }
        if include_round_support || hole.kind == HoleKind::Standee {
            supported = supported.union(&support);
        }
        if let Some(opening) = opening {
            openings = openings.union(&opening);
        }
    }
    // A later support must never fill an earlier opening. Subtract the combined
    // openings only after all supports have been merged, regardless of order.
    Ok(if openings.0.is_empty() {
        supported
    } else {
        supported.difference(&openings)
    })
}

pub fn hole_shapes(
    outline: &MultiPolygon<f64>,
    hole: Hole,
) -> Result<(MultiPolygon<f64>, Option<MultiPolygon<f64>>), String> {
    if hole.kind == HoleKind::Standee {
        if !hole.x.is_finite()
            || !hole.y.is_finite()
            || !hole.width_mm.is_finite()
            || hole.width_mm <= 0.0
            || !hole.height_mm.is_finite()
            || hole.height_mm <= 0.0
            || !hole.step_height_mm.is_finite()
            || hole.step_height_mm <= 0.0
            || !hole.edge_clearance_mm.is_finite()
            || hole.edge_clearance_mm <= 0.0
        {
            return Err("立牌插口坐标、宽度、高度和边距必须是有效正数".into());
        }
        let tab = standee_tab_for_outline(outline, hole);
        return Ok((tab, None));
    }
    if !hole.x.is_finite()
        || !hole.y.is_finite()
        || !hole.diameter_mm.is_finite()
        || hole.diameter_mm < 0.0
        || !hole.edge_clearance_mm.is_finite()
        || hole.edge_clearance_mm < 0.0
    {
        return Err(
            "hole coordinates must be finite; diameter and clearance must be non-negative finite numbers".into(),
        );
    }
    if hole.is_disabled() {
        return Ok((MultiPolygon::new(Vec::new()), None));
    }
    let center = Coord {
        x: hole.x,
        y: hole.y,
    };
    let support = circle(center, hole.diameter_mm / 2.0 + hole.edge_clearance_mm);
    let opening = circle(center, hole.diameter_mm / 2.0);
    Ok((support, Some(opening)))
}

pub fn snap_standee_to_outline(outline: &MultiPolygon<f64>, mut hole: Hole) -> Hole {
    if hole.kind != HoleKind::Standee
        || ![
            hole.x,
            hole.y,
            hole.width_mm,
            hole.height_mm,
            hole.step_height_mm,
            hole.edge_clearance_mm,
        ]
        .iter()
        .all(|value| value.is_finite())
        || [
            hole.width_mm,
            hole.height_mm,
            hole.step_height_mm,
            hole.edge_clearance_mm,
        ]
        .iter()
        .any(|value| *value <= 0.0)
    {
        return hole;
    }
    let Some(bounds) = outline.bounding_rect() else {
        return hole;
    };
    let shoulder = hole.width_mm / 2.0 + hole.edge_clearance_mm;
    let (left, right) = (bounds.min().x + shoulder, bounds.max().x - shoulder);
    hole.x = if left <= right {
        hole.x.clamp(left, right)
    } else {
        (bounds.min().x + bounds.max().x) / 2.0
    };
    let small_bottom = bounds.max().y + hole.step_height_mm;
    let minimum = hole
        .height_mm
        .max(standee_minimum_height(hole.step_height_mm));
    let mut contact = bottom_y_in_range(outline, hole.x - shoulder, hole.x + shoulder);
    if contact.is_none() {
        let mut positions: Vec<f64> = outline
            .0
            .iter()
            .flat_map(|polygon| polygon.exterior().0.iter())
            .flat_map(|point| [point.x - shoulder + 0.2, point.x + shoulder - 0.2])
            .filter(|x| *x >= left && *x <= right)
            .collect();
        positions.sort_by(|a, b| (a - hole.x).abs().total_cmp(&(b - hole.x).abs()));
        for x in positions {
            if let Some(value) = bottom_y_in_range(outline, x - shoulder, x + shoulder) {
                hole.x = x;
                contact = Some(value);
                break;
            }
        }
    }
    let contact = contact.unwrap_or(bounds.min().y);
    let overlap = hole.edge_clearance_mm.min(1.0);
    let mut heights = vec![
        minimum.max(small_bottom - contact + overlap),
        minimum.max(small_bottom - bounds.min().y + overlap),
    ];
    heights.sort_by(f64::total_cmp);
    let interiors: usize = outline
        .0
        .iter()
        .map(|polygon| polygon.interiors().len())
        .sum();
    for height in heights {
        hole.height_mm = height;
        hole.y = small_bottom - height / 2.0;
        let merged = outline.union(&standee_tab_for_outline(outline, hole));
        let joined = merged.0.len() <= outline.0.len();
        let merged_interiors: usize = merged
            .0
            .iter()
            .map(|polygon| polygon.interiors().len())
            .sum();
        if joined && merged_interiors <= interiors {
            return hole;
        }
    }
    hole
}

pub fn bottom_y_in_range(outline: &MultiPolygon<f64>, min_x: f64, max_x: f64) -> Option<f64> {
    // Sample the complete shoulder span instead of relying only on the
    // centre scanline. When either shoulder overlaps a bottom notch, the wide
    // step must bridge it immediately or the live preview leaves a gap until
    // the handle is moved fully into the notch.
    let sample_count = 17usize;
    let mut sample_xs = Vec::<f64>::with_capacity(sample_count + 64);
    for index in 0..sample_count {
        let t = index as f64 / (sample_count - 1) as f64;
        sample_xs.push(min_x + (max_x - min_x) * t);
    }
    for polygon in outline {
        for segment in polygon.exterior().0.windows(2) {
            let [a, b] = segment else { continue };
            for x in [a.x, b.x, (a.x + b.x) / 2.0] {
                if x >= min_x && x <= max_x {
                    sample_xs.push(x);
                }
            }
        }
    }
    sample_xs.sort_by(f64::total_cmp);
    sample_xs.dedup_by(|a, b| (*a - *b).abs() < 1e-9);
    let mut sampled_contact: Option<f64> = None;
    for sample_x in sample_xs {
        let mut hits = Vec::<f64>::new();
        for polygon in outline {
            for segment in polygon.exterior().0.windows(2) {
                let [a, b] = segment else { continue };
                let x0 = a.x;
                let x1 = b.x;
                if (x0 - x1).abs() < f64::EPSILON {
                    if (sample_x - x0).abs() < 1e-9 {
                        hits.push(a.y);
                        hits.push(b.y);
                    }
                    continue;
                }
                let left = x0.min(x1);
                let right = x0.max(x1);
                if sample_x < left || sample_x > right {
                    continue;
                }
                let t = (sample_x - x0) / (x1 - x0);
                hits.push(a.y + (b.y - a.y) * t);
            }
        }
        if let Some(bottom) = hits.into_iter().max_by(f64::total_cmp) {
            sampled_contact = Some(sampled_contact.map_or(bottom, |value| value.min(bottom)));
        }
    }
    if let Some(contact_y) = sampled_contact {
        return Some(contact_y);
    }

    let mut best_group: Option<(f64, f64)> = None;
    for polygon in outline {
        let ring = &polygon.exterior().0;
        let mut spans = Vec::<(usize, f64, f64)>::new();
        for (index, segment) in ring.windows(2).enumerate() {
            let [a, b] = segment else { continue };
            let x0 = a.x;
            let x1 = b.x;
            if (x0 - x1).abs() < f64::EPSILON {
                if x0 >= min_x && x0 <= max_x {
                    spans.push((index, a.y.min(b.y), a.y.max(b.y)));
                }
                continue;
            }
            let left = min_x.max(x0.min(x1));
            let right = max_x.min(x0.max(x1));
            if left > right {
                continue;
            }
            let left_t = (left - x0) / (x1 - x0);
            let right_t = (right - x0) / (x1 - x0);
            let left_y = a.y + (b.y - a.y) * left_t;
            let right_y = a.y + (b.y - a.y) * right_t;
            spans.push((index, left_y.min(right_y), left_y.max(right_y)));
        }

        if spans.is_empty() {
            continue;
        }
        let mut groups = Vec::<Vec<(usize, f64, f64)>>::new();
        for span in spans {
            let consecutive = groups
                .last()
                .and_then(|group| group.last())
                .is_some_and(|previous| span.0 == previous.0 + 1);
            if consecutive {
                groups.last_mut().expect("group exists").push(span);
            } else {
                groups.push(vec![span]);
            }
        }

        // A ring can wrap around between its last and first segment. Merge
        // those two groups so a bottom contour is treated as one run.
        let segment_count = ring.len().saturating_sub(1);
        if groups.len() > 1 {
            let first_starts_at_zero = groups
                .first()
                .and_then(|group| group.first())
                .is_some_and(|span| span.0 == 0);
            let last_ends_at_ring_end = groups
                .last()
                .and_then(|group| group.last())
                .is_some_and(|span| span.0 + 1 == segment_count);
            if first_starts_at_zero && last_ends_at_ring_end {
                let first = groups.remove(0);
                let mut last = groups.pop().expect("last group exists");
                last.extend(first);
                groups.push(last);
            }
        }

        for group in groups {
            let group_min_y = group
                .iter()
                .map(|span| span.1)
                .fold(f64::INFINITY, f64::min);
            let group_max_y = group
                .iter()
                .map(|span| span.2)
                .fold(f64::NEG_INFINITY, f64::max);
            if best_group
                .as_ref()
                .map_or(true, |(_, best_max_y)| group_max_y > *best_max_y)
            {
                best_group = Some((group_min_y, group_max_y));
            }
        }
    }
    // When the center scanline misses entirely (for example, two separate
    // bottom supports), bridge at their lowest contour.
    best_group.map(|(_, group_max_y)| group_max_y)
}

pub fn push_quarter_arc(
    points: &mut Vec<Coord<f64>>,
    center_x: f64,
    center_y: f64,
    radius: f64,
    start: f64,
    end: f64,
) {
    for index in 1..=6 {
        let angle = start + (end - start) * index as f64 / 6.0;
        points.push(Coord {
            x: center_x + radius * angle.cos(),
            y: center_y + radius * angle.sin(),
        });
    }
}

pub fn standee_tab_with_shoulders(
    hole: Hole,
    left_shoulder: f64,
    right_shoulder: f64,
    large_bottom: f64,
) -> MultiPolygon<f64> {
    let half = hole.width_mm / 2.0;
    let radius = STANDEE_CORNER_RADIUS_MM;
    let lower_height = hole.step_height_mm;
    let height = hole.height_mm.max(standee_minimum_height(lower_height));
    let small_bottom = large_bottom + lower_height;
    let top = small_bottom - height;
    let mut points = vec![
        Coord {
            x: hole.x - left_shoulder,
            y: top,
        },
        Coord {
            x: hole.x + right_shoulder,
            y: top,
        },
        Coord {
            x: hole.x + right_shoulder,
            y: large_bottom - radius,
        },
    ];
    push_quarter_arc(
        &mut points,
        hole.x + right_shoulder - radius,
        large_bottom - radius,
        radius,
        0.0,
        std::f64::consts::FRAC_PI_2,
    );
    points.push(Coord {
        x: hole.x + half,
        y: large_bottom,
    });
    points.push(Coord {
        x: hole.x + half,
        y: small_bottom - radius,
    });
    push_quarter_arc(
        &mut points,
        hole.x + half - radius,
        small_bottom - radius,
        radius,
        0.0,
        std::f64::consts::FRAC_PI_2,
    );
    points.push(Coord {
        x: hole.x - half + radius,
        y: small_bottom,
    });
    push_quarter_arc(
        &mut points,
        hole.x - half + radius,
        small_bottom - radius,
        radius,
        std::f64::consts::FRAC_PI_2,
        std::f64::consts::PI,
    );
    points.push(Coord {
        x: hole.x - half,
        y: large_bottom,
    });
    points.push(Coord {
        x: hole.x - left_shoulder + radius,
        y: large_bottom,
    });
    push_quarter_arc(
        &mut points,
        hole.x - left_shoulder + radius,
        large_bottom - radius,
        radius,
        std::f64::consts::FRAC_PI_2,
        std::f64::consts::PI,
    );
    points.push(points[0]);
    MultiPolygon::from(Polygon::new(LineString::new(points), vec![]))
}

pub fn standee_tab(hole: Hole) -> MultiPolygon<f64> {
    let half = hole.width_mm / 2.0;
    let default_shoulder = half + hole.edge_clearance_mm;
    let large_bottom = hole.y + hole.height_mm / 2.0 - hole.step_height_mm;
    standee_tab_with_shoulders(hole, default_shoulder, default_shoulder, large_bottom)
}

pub fn standee_tab_for_outline(outline: &MultiPolygon<f64>, hole: Hole) -> MultiPolygon<f64> {
    let half = hole.width_mm / 2.0;
    let shoulder = half + hole.edge_clearance_mm;
    let (left, right) = (shoulder, shoulder);
    let large_bottom = outline
        .bounding_rect()
        .map(|bounds| bounds.max().y)
        .unwrap_or(hole.y + hole.height_mm / 2.0 - hole.step_height_mm);
    standee_tab_with_shoulders(hole, left.max(half), right.max(half), large_bottom)
}

pub fn circle(center: Coord<f64>, radius: f64) -> MultiPolygon<f64> {
    let mut points = (0..48)
        .map(|i| {
            let a = std::f64::consts::TAU * i as f64 / 48.0;
            Coord {
                x: center.x + radius * a.cos(),
                y: center.y + radius * a.sin(),
            }
        })
        .collect::<Vec<_>>();
    points.push(points[0]);
    MultiPolygon::from(Polygon::new(LineString::new(points), vec![]))
}

pub fn rectangle(center: Coord<f64>, width: f64, height: f64) -> MultiPolygon<f64> {
    let half_w = width / 2.0;
    let half_h = height / 2.0;
    let points = vec![
        Coord {
            x: center.x - half_w,
            y: center.y - half_h,
        },
        Coord {
            x: center.x + half_w,
            y: center.y - half_h,
        },
        Coord {
            x: center.x + half_w,
            y: center.y + half_h,
        },
        Coord {
            x: center.x - half_w,
            y: center.y + half_h,
        },
        Coord {
            x: center.x - half_w,
            y: center.y - half_h,
        },
    ];
    MultiPolygon::from(Polygon::new(LineString::new(points), vec![]))
}

/// Convert an alpha plane to a white RGB PNG while retaining its alpha.

pub fn svg(
    geometry: &MultiPolygon<f64>,
    clip_geometry: &MultiPolygon<f64>,
    curves: Option<&[CurvedPolygon]>,
    image_data: &str,
    image_width: f64,
    image_height: f64,
    stroke_width_mm: f64,
    stroke_color: &str,
    image_offset: [f64; 2],
) -> String {
    svg_with_white_ink(
        geometry,
        clip_geometry,
        curves,
        image_data,
        image_width,
        image_height,
        stroke_width_mm,
        stroke_color,
        image_offset,
        None,
    )
}

/// Render the processed artwork and, when requested, a white-ink raster layer.
/// The legacy `svg` helper above intentionally delegates here with no layer so
/// existing geometry tests continue to exercise exactly the same markup.
pub fn svg_with_white_ink(
    geometry: &MultiPolygon<f64>,
    clip_geometry: &MultiPolygon<f64>,
    curves: Option<&[CurvedPolygon]>,
    image_data: &str,
    image_width: f64,
    image_height: f64,
    stroke_width_mm: f64,
    stroke_color: &str,
    image_offset: [f64; 2],
    white_ink: Option<&WhiteInkSvg<'_>>,
) -> String {
    svg_with_white_ink_and_tinplate(
        geometry,
        clip_geometry,
        curves,
        image_data,
        image_width,
        image_height,
        stroke_width_mm,
        stroke_color,
        image_offset,
        white_ink,
        None,
    )
}

pub fn svg_with_white_ink_and_tinplate(
    geometry: &MultiPolygon<f64>,
    clip_geometry: &MultiPolygon<f64>,
    curves: Option<&[CurvedPolygon]>,
    image_data: &str,
    image_width: f64,
    image_height: f64,
    stroke_width_mm: f64,
    stroke_color: &str,
    image_offset: [f64; 2],
    white_ink: Option<&WhiteInkSvg<'_>>,
    tinplate: Option<&tinplate::TinplateGeometry>,
) -> String {
    let rect = tinplate
        .and_then(|tp| tp.bleed.bounding_rect())
        .unwrap_or_else(|| geometry.bounding_rect().expect("geometry has bounds"));
    let margin = 1.0 + stroke_width_mm / 2.0;
    let [image_x, image_y] = image_offset;
    let min_x = rect.min().x.min(0.0).min(image_x) - margin;
    let min_y = rect.min().y.min(0.0).min(image_y) - margin;
    let width = rect.max().x.max(image_width).max(image_x + image_width) + margin - min_x;
    let height = rect.max().y.max(image_height).max(image_y + image_height) + margin - min_y;
    let mut d = String::new();
    for (index, polygon) in geometry.iter().enumerate() {
        if let Some(curve) = curves.and_then(|items| items.get(index)) {
            curve_path(&mut d, &curve.exterior);
            for interior in &curve.interiors {
                curve_path(&mut d, interior);
            }
        } else {
            ring(&mut d, polygon.exterior());
            for interior in polygon.interiors() {
                ring(&mut d, interior);
            }
        }
    }
    let mut clip_d = String::new();
    for polygon in clip_geometry {
        ring(&mut clip_d, polygon.exterior());
        for interior in polygon.interiors() {
            ring(&mut clip_d, interior);
        }
    }
    let white_defs = white_ink
        .map(|ink| {
            format!(
        r##"    <mask id="white-ink-mask" maskUnits="userSpaceOnUse" x="{x:.4}" y="{y:.4}" width="{w:.4}" height="{h:.4}" mask-type="alpha">
      <image
        id="white-ink-base" href="data:image/png;base64,{base}" x="{x:.4}" y="{y:.4}" width="{w:.4}" height="{h:.4}" preserveAspectRatio="none"/>
    </mask>
    <mask id="white-ink-contracted-mask" maskUnits="userSpaceOnUse" x="{x:.4}" y="{y:.4}" width="{w:.4}" height="{h:.4}" mask-type="alpha">
      <image
        id="white-ink-contracted" href="data:image/png;base64,{contracted}" x="{x:.4}" y="{y:.4}" width="{w:.4}" height="{h:.4}" preserveAspectRatio="none"/>
    </mask>
"##,
                w = ink.width,
                h = ink.height,
                x = ink.x,
                y = ink.y,
                base = ink.base_data,
                contracted = ink.contracted_data,
            )
        })
        .unwrap_or_default();
    let white_layer = white_ink
        .map(|ink| {
            let mask_id = if ink.contract {
                "white-ink-contracted-mask"
            } else {
                "white-ink-mask"
            };
            format!(
                r##"  <g id="White Ink" opacity="{opacity:.4}">
    <image
      id="white_ink_image" href="data:image/png;base64,{data}" x="{x:.4}" y="{y:.4}" width="{w:.4}" height="{h:.4}" preserveAspectRatio="none" clip-path="url(#artwork-clip)" mask="url(#{mask})"/>
  </g>
"##,
                opacity = ink.export_opacity,
                data = if ink.contract {
                    ink.contracted_data
                } else {
                    ink.base_data
                },
                x = ink.x,
                y = ink.y,
                w = ink.width,
                h = ink.height,
                mask = mask_id,
            )
        })
        .unwrap_or_default();
    let source_attribute = if image_data.is_empty() {
        "data-source-image-required=\"true\"".to_owned()
    } else {
        format!("xlink:href=\"data:image/png;base64,{image_data}\"")
    };
    let outline_strokes = if let Some(tp) = tinplate {
        let mut bleed_d = String::new();
        for polygon in &tp.bleed {
            ring(&mut bleed_d, polygon.exterior());
            for interior in polygon.interiors() {
                ring(&mut bleed_d, interior);
            }
        }
        let mut display_d = String::new();
        for polygon in &tp.display {
            ring(&mut display_d, polygon.exterior());
            for interior in polygon.interiors() {
                ring(&mut display_d, interior);
            }
        }
        format!(
            r##"  <path id="tinplate-bleed" d="{bleed_d}" fill="none" fill-rule="evenodd" stroke="#00A651" stroke-width="{stroke_width_mm}"/>
  <path id="cutline" d="{d}" fill="none" fill-rule="evenodd" stroke="#0000FF" stroke-width="{stroke_width_mm}"/>
  <path id="tinplate-display" d="{display_d}" fill="none" fill-rule="evenodd" stroke="#FF0000" stroke-width="{stroke_width_mm}"/>"##
        )
    } else {
        format!(
            r##"  <path id="cutline" d="{d}" fill="none" fill-rule="evenodd" stroke="{stroke_color}" stroke-width="{stroke_width_mm}"/>"##
        )
    };
    format!(
        r##"<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" version="1.1" xml:space="preserve" width="{width:.4}mm" height="{height:.4}mm" viewBox="{min_x:.4} {min_y:.4} {width:.4} {height:.4}">
  <defs>
    <clipPath id="artwork-clip" clipPathUnits="userSpaceOnUse">
      <path d="{clip_d}" fill="white" fill-rule="evenodd" clip-rule="evenodd"/>
    </clipPath>
{white_defs}  
  </defs>
{white_layer}  
  <image id="source_image" {source_attribute} x="{image_x}" y="{image_y}" width="{image_width:.4}" height="{image_height:.4}" preserveAspectRatio="none" clip-path="url(#artwork-clip)"/>
{outline_strokes}
</svg>
"##
    )
}

pub struct WhiteInkSvg<'a> {
    pub base_data: &'a str,
    pub contracted_data: &'a str,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub contract: bool,
    pub export_opacity: f64,
}

pub fn curve_path(output: &mut String, path: &ClosedPath) {
    if let Some(first) = path.segments().first() {
        let start = first.start();
        output.push_str(&format!("M{:.4} {:.4}", start.x, start.y));
        for segment in path.segments() {
            match segment {
                PathSegment::Line { end, .. } => {
                    output.push_str(&format!("L{:.4} {:.4}", end.x, end.y))
                }
                PathSegment::CubicBezier {
                    control_start,
                    control_end,
                    end,
                    ..
                } => output.push_str(&format!(
                    "C{:.4} {:.4} {:.4} {:.4} {:.4} {:.4}",
                    control_start.x, control_start.y, control_end.x, control_end.y, end.x, end.y
                )),
            }
        }
        output.push('Z');
    }
}

pub fn ring(output: &mut String, ring: &LineString<f64>) {
    if let Some(first) = ring.0.first() {
        output.push_str(&format!("M{:.4} {:.4}", first.x, first.y));
        for point in ring.0.iter().skip(1) {
            output.push_str(&format!("L{:.4} {:.4}", point.x, point.y));
        }
        output.push('Z');
    }
}
