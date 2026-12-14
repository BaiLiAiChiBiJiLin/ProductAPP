//! Tinplate badge 3-line contour templates (display, cut, bleed).
//! Curves are extracted from the reference CDR templates and parameterized
//! so the Red display ring scales to the ordered size while Blue cut and
//! Green bleed rings expand by fixed millimetre offsets.
use geo::{Area, BooleanOps, BoundingRect, Buffer, Coord, LineString, MultiPolygon, Polygon, Simplify, Validation};
use std::f64::consts::{PI, TAU};

pub const DEFAULT_CUT_OFFSET_MM: f64 = 6.0;
pub const DEFAULT_BLEED_OFFSET_MM: f64 = 1.5;
pub const DEFAULT_DISPLAY_SIZE_MM: f64 = 58.0;

pub fn resolve_display_box(target_width_mm: Option<f64>, target_height_mm: Option<f64>) -> [f64; 2] {
    match (target_width_mm, target_height_mm) {
        (Some(w), Some(h)) if w.is_finite() && h.is_finite() && w > 0.0 && h > 0.0 => [w, h],
        _ => [DEFAULT_DISPLAY_SIZE_MM, DEFAULT_DISPLAY_SIZE_MM],
    }
}

pub const TINPLATE_PRESETS: &[(&str, &str)] = &[
    ("tinplate-circle", "circle"),
    ("tinplate-oval", "oval"),
    ("tinplate-rectangle", "rectangle"),
    ("tinplate-heart", "heart"),
    ("tinplate-cat", "cat"),
];

const HEART_RED_PATH: &str = "M 29.0705 -1.6584 C 28.7436 -0.6165 28.5528 -0.1297 28.027 0.924 C 26.9541 3.0741 25.3073 5.3783 23.8231 7.3217 C 20.5603 11.5935 17.5808 14.9561 13.3048 18.324 C 10.0488 20.8885 6.1323 23.3581 2.3861 25.1282 C 1.2076 25.6851 -0.7091 25.6894 -1.9731 25.2249 C -5.2179 24.0324 -10.8573 20.2514 -13.3849 18.2405 C -13.9437 17.7959 -14.4867 17.3419 -15.0289 16.8773 C -18.966 13.4844 -23.1596 8.6576 -25.994 4.2825 C -29.2769 -0.7845 -30.8136 -5.3218 -29.5609 -11.4158 C -29.2773 -12.7957 -28.7068 -14.1653 -28.0265 -15.3879 C -25.0424 -20.751 -20.1351 -23.9988 -14.4284 -24.8606 C -13.0403 -25.0702 -10.111 -24.7883 -8.7211 -24.4533 C -6.8711 -24.0073 -5.621 -23.4644 -3.841 -22.733 C -1.6356 -21.8269 0.76 -21.6762 3.0234 -22.4636 C 6.874 -23.8032 7.8735 -24.7372 12.2745 -24.778 C 15.632 -24.8092 18.1586 -24.1934 21.0993 -22.598 C 22.8436 -21.6518 25.2806 -19.424 26.4122 -17.8549 C 30.0209 -12.8508 30.9179 -7.5454 29.0705 -1.6584 Z";
const CAT_RED_PATH: &str = "M -28.291 -2.0217 C -28.0988 -4.3601 -27.7655 -5.9295 -26.551 -10.2134 C -25.6113 -13.5284 -25.6481 -13.3226 -25.6592 -15.2025 C -25.6644 -16.0793 -25.697 -17.2533 -25.7316 -17.8114 C -25.8797 -20.1936 -25.974 -22.5056 -26.0075 -24.5728 C -26.1013 -30.3682 -22.0256 -28.6638 -17.4369 -27.9319 C -15.8659 -27.6814 -13.5585 -27.389 -12.567 -27.315 C -11.0154 -27.1991 -10.3953 -27.2976 -4.2713 -28.6327 C -1.5276 -29.2312 1.0114 -29.3444 3.7922 -28.7116 C 4.8201 -28.4777 7.2958 -27.9525 8.7181 -27.6668 C 10.6133 -27.286 11.2696 -27.2234 12.4296 -27.3132 C 13.4508 -27.3922 15.8287 -27.6963 17.4645 -27.9571 C 20.2457 -28.4003 25.803 -30.3314 25.8859 -25.8424 C 25.8965 -25.2676 25.8756 -23.9885 25.8387 -23 C 25.653 -18.0279 25.6661 -13.7277 25.8689 -13.0573 C 25.9221 -12.882 26.1219 -12.3472 26.3131 -11.8689 C 27.4658 -8.9855 28.2959 -5.4464 28.512 -2.4939 C 28.588 -1.4556 28.5459 2.3663 28.4501 3.1175 C 27.8101 8.1401 26.1608 12.5199 23.433 16.4405 C 21.8677 18.6666 18.8923 22.0493 16.6513 23.5349 C 11.9804 26.6316 6.6087 28.8633 0.2558 28.8633 C -3.6437 28.8633 -7.0375 28.2002 -9.8386 27.0958 C -15.1142 25.0158 -18.6987 21.8061 -22.3637 17.5753 C -24.3192 15.3181 -25.786 11.962 -26.7684 9.1576 C -28.053 5.4902 -28.5541 1.8623 -28.291 -2.0217 Z";

pub struct TinplateGeometry {
    pub display: MultiPolygon<f64>,
    pub cut: MultiPolygon<f64>,
    pub bleed: MultiPolygon<f64>,
    pub cut_offset_mm: f64,
    pub bleed_offset_mm: f64,
}

pub fn is_tinplate(shape: &str) -> bool {
    TINPLATE_PRESETS.iter().any(|(id, _)| *id == shape)
}

fn ellipse_polygon(cx: f64, cy: f64, rx: f64, ry: f64, segments: usize) -> MultiPolygon<f64> {
    let mut points = Vec::with_capacity(segments + 1);
    for i in 0..segments {
        let angle = TAU * i as f64 / segments as f64;
        points.push(Coord {
            x: cx + rx * angle.cos(),
            y: cy + ry * angle.sin(),
        });
    }
    points.push(points[0]);
    MultiPolygon::from(Polygon::new(LineString::new(points), vec![]))
}

fn rounded_rect_polygon(cx: f64, cy: f64, width: f64, height: f64) -> MultiPolygon<f64> {
    let hw = width / 2.0;
    let hh = height / 2.0;
    // Match reference 42.8814 x 70 mm CDR rounded rectangle corner radius (9 mm).
    let r = (width.min(height) * (9.0 / 42.8814)).min(width.min(height) * 0.45);
    let corners = [
        (cx + hw - r, cy - hh + r, -PI / 2.0, 0.0),
        (cx + hw - r, cy + hh - r, 0.0, PI / 2.0),
        (cx - hw + r, cy + hh - r, PI / 2.0, PI),
        (cx - hw + r, cy - hh + r, PI, 1.5 * PI),
    ];
    let steps = 32;
    let mut points = Vec::with_capacity(corners.len() * (steps + 1) + 1);
    for (kx, ky, start, end) in corners {
        for i in 0..=steps {
            let angle = start + (end - start) * (i as f64 / steps as f64);
            points.push(Coord {
                x: kx + r * angle.cos(),
                y: ky + r * angle.sin(),
            });
        }
    }
    points.push(points[0]);
    MultiPolygon::from(Polygon::new(LineString::new(points), vec![]))
}

fn capsule_slit(
    tip: Coord<f64>,
    dir: Coord<f64>,
    length: f64,
    half_width: f64,
) -> Polygon<f64> {
    let norm = (dir.x * dir.x + dir.y * dir.y).sqrt().max(1e-9);
    let ux = dir.x / norm;
    let uy = dir.y / norm;
    let px = -uy;
    let py = ux;
    // Tip center sits `half_width` outward from the rounded tip edge so the
    // semicircle end never passes closer than `tip` to the Red display ring.
    let tip_center = Coord {
        x: tip.x + ux * half_width,
        y: tip.y + uy * half_width,
    };
    let end_center = Coord {
        x: tip.x + ux * length,
        y: tip.y + uy * length,
    };
    let base_angle = uy.atan2(ux);
    let mut points = Vec::with_capacity(28);
    // Semicircle around tip_center pointing back toward `tip` (angles base_angle + pi/2 .. base_angle + 3*pi/2).
    let arc_steps = 16;
    for i in 0..=arc_steps {
        let angle = base_angle + PI / 2.0 + PI * (i as f64 / arc_steps as f64);
        points.push(Coord {
            x: tip_center.x + half_width * angle.cos(),
            y: tip_center.y + half_width * angle.sin(),
        });
    }
    points.push(Coord {
        x: end_center.x - px * half_width,
        y: end_center.y - py * half_width,
    });
    points.push(Coord {
        x: end_center.x + px * half_width,
        y: end_center.y + py * half_width,
    });
    points.push(points[0]);
    Polygon::new(LineString::new(points), vec![])
}

fn fill_interiors(mp: MultiPolygon<f64>) -> MultiPolygon<f64> {
    let holes: Vec<Polygon<f64>> = mp
        .0
        .iter()
        .flat_map(|p| p.interiors().iter().map(|ring| Polygon::new(ring.clone(), vec![])))
        .collect();
    if holes.is_empty() {
        mp
    } else {
        mp.union(&MultiPolygon::new(holes))
    }
}

pub fn generate(
    shape: &str,
    box_width: f64,
    box_height: f64,
    center: [f64; 2],
    cut_offset_mm: f64,
    bleed_offset_mm: f64,
) -> Result<TinplateGeometry, String> {
    if ![box_width, box_height, cut_offset_mm, bleed_offset_mm, center[0], center[1]]
        .iter()
        .all(|v| v.is_finite())
        || box_width <= 0.0
        || box_height <= 0.0
        || cut_offset_mm < 0.0
        || bleed_offset_mm < 0.0
    {
        return Err("Tinplate dimensions must be positive and offsets must be non-negative.".into());
    }
    if !is_tinplate(shape) {
        return Err(format!("unsupported tinplate outline_shape: {shape}"));
    }

    let cx = center[0];
    let cy = center[1];

    // Display polygon (Red) and optional scale transform metadata for slits.
    let (display, ref_transform): (MultiPolygon<f64>, Option<(f64, Coord<f64>)>) = match shape {
        "tinplate-circle" => {
            let d = box_width.min(box_height);
            (ellipse_polygon(cx, cy, d / 2.0, d / 2.0, 192), None)
        }
        "tinplate-oval" => {
            let (w, h) = if (box_width - box_height).abs() / box_width.max(box_height) < 0.01 {
                let s = (box_width / 45.0).min(box_height / 65.0);
                (45.0 * s, 65.0 * s)
            } else {
                (box_width, box_height)
            };
            (ellipse_polygon(cx, cy, w / 2.0, h / 2.0, 192), None)
        }
        "tinplate-rectangle" => {
            let (w, h) = if (box_width - box_height).abs() / box_width.max(box_height) < 0.01 {
                let s = (box_width / 42.8814).min(box_height / 70.0);
                (42.8814 * s, 70.0 * s)
            } else {
                (box_width, box_height)
            };
            (rounded_rect_polygon(cx, cy, w, h), None)
        }
        "tinplate-heart" | "tinplate-cat" => {
            let raw_path = if shape == "tinplate-heart" {
                HEART_RED_PATH
            } else {
                CAT_RED_PATH
            };
            let raw_points = crate::outline_shapes::flatten(raw_path)?;
            let simplified = MultiPolygon::from(Polygon::new(LineString::new(raw_points), vec![]))
                .simplify(0.01);
            let bounds = simplified.bounding_rect().ok_or("Empty tinplate outline")?;
            let scale = (box_width / bounds.width()).min(box_height / bounds.height());
            let ref_center = bounds.center();
            let mut points = simplified.0[0].exterior().0.clone();
            for pt in &mut points {
                pt.x = (pt.x - ref_center.x) * scale + cx;
                pt.y = (pt.y - ref_center.y) * scale + cy;
            }
            (
                MultiPolygon::from(Polygon::new(LineString::new(points), vec![])),
                Some((scale, ref_center)),
            )
        }
        _ => unreachable!(),
    };

    if !display.is_valid() || display.unsigned_area() <= 0.0 {
        return Err(format!("Invalid tinplate display geometry: {shape}"));
    }

    let base_cut = if cut_offset_mm == 0.0 {
        display.clone()
    } else {
        fill_interiors(display.buffer(cut_offset_mm))
    };
    if base_cut.0.is_empty() || !base_cut.is_valid() {
        return Err(format!("Unable to offset tinplate cut outline: {shape}"));
    }

    let cut = if cut_offset_mm > 0.5 {
        match (shape, ref_transform) {
            ("tinplate-heart", Some((scale, ref_center))) => {
                let cut_bounds = base_cut.bounding_rect().unwrap();
                let valley_y = (-21.96 - ref_center.y) * scale + cy;
                let tip_clearance = 0.4_f64.min(cut_offset_mm * 0.2);
                let tip = Coord {
                    x: cx,
                    y: valley_y - tip_clearance,
                };
                let length = (tip.y - (cut_bounds.min().y - 2.0)).max(cut_offset_mm + 2.0);
                let hw = 0.5_f64.min(cut_offset_mm * 0.25);
                let slit = MultiPolygon::from(capsule_slit(
                    tip,
                    Coord { x: 0.0, y: -1.0 },
                    length,
                    hw,
                ));
                base_cut.difference(&slit)
            }
            ("tinplate-cat", Some((scale, ref_center))) => {
                let tip_clearance = 0.8_f64.min(cut_offset_mm * 0.25);
                let hw = 0.48_f64.min(cut_offset_mm * 0.25);
                let length = cut_offset_mm + 6.0;
                let specs: [((f64, f64), (f64, f64)); 4] = [
                    ((-10.8, -27.3), (-0.168, -0.986)),
                    ((10.8, -27.3), (0.168, -0.986)),
                    ((-25.8, -12.6), (-0.996, -0.084)),
                    ((25.8, -12.6), (0.996, -0.084)),
                ];
                let slits = MultiPolygon::new(
                    specs
                        .into_iter()
                        .map(|((ax, ay), (dx, dy))| {
                            let norm = (dx * dx + dy * dy).sqrt();
                            let ux = dx / norm;
                            let uy = dy / norm;
                            let anchor_x = (ax - ref_center.x) * scale + cx;
                            let anchor_y = (ay - ref_center.y) * scale + cy;
                            let tip = Coord {
                                x: anchor_x + ux * tip_clearance,
                                y: anchor_y + uy * tip_clearance,
                            };
                            capsule_slit(tip, Coord { x: ux, y: uy }, length, hw)
                        })
                        .collect(),
                );
                base_cut.difference(&slits)
            }
            _ => base_cut,
        }
    } else {
        base_cut
    };

    if cut.0.is_empty() || !cut.is_valid() {
        return Err(format!("Invalid tinplate cut geometry after slits: {shape}"));
    }

    let total_bleed = cut_offset_mm + bleed_offset_mm;
    let bleed = if total_bleed == 0.0 {
        display.clone()
    } else {
        fill_interiors(display.buffer(total_bleed))
    };
    if bleed.0.is_empty() || !bleed.is_valid() {
        return Err(format!("Unable to offset tinplate bleed outline: {shape}"));
    }

    Ok(TinplateGeometry {
        display,
        cut,
        bleed,
        cut_offset_mm,
        bleed_offset_mm,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use geo::Contains;

    #[test]
    fn all_five_tinplate_presets_are_valid_closed_and_concentric() {
        assert_eq!(TINPLATE_PRESETS.len(), 5);
        let sizes = [
            (32.0, 32.0),
            (58.0, 58.0),
            (76.0, 76.0),
            (45.0, 65.0),
            (63.0, 93.0),
            (43.0, 70.0),
            (55.0, 85.0),
            (60.0, 50.5),
            (57.0, 58.0),
            (100.0, 100.0),
        ];
        for (shape, _) in TINPLATE_PRESETS {
            for (w, h) in sizes {
                let g = generate(shape, w, h, [50.0, 60.0], 6.0, 1.5)
                    .unwrap_or_else(|e| panic!("{shape} {w}x{h}: {e}"));
                for (name, poly) in [("display", &g.display), ("cut", &g.cut), ("bleed", &g.bleed)] {
                    assert_eq!(poly.0.len(), 1, "{shape} {w}x{h} {name} ring count");
                    assert!(poly.is_valid(), "{shape} {w}x{h} {name} valid");
                    assert!(poly.0[0].interiors().is_empty(), "{shape} {w}x{h} {name} interiors");
                    assert_eq!(
                        poly.0[0].exterior().0.first(),
                        poly.0[0].exterior().0.last(),
                        "{shape} {w}x{h} {name} closed"
                    );
                }
                let db = g.display.bounding_rect().unwrap();
                let bb = g.bleed.bounding_rect().unwrap();
                assert!((db.center().x - 50.0).abs() < 1e-6);
                assert!((db.center().y - 60.0).abs() < 1e-6);
                assert!((bb.center().x - 50.0).abs() < 0.05);
                assert!((bb.center().y - 60.0).abs() < 0.05);
                assert!(g.bleed.unsigned_area() > g.cut.unsigned_area());
                assert!(g.cut.unsigned_area() > g.display.unsigned_area());
            }
        }
    }

    #[test]
    fn fixed_mm_offsets_do_not_scale_with_display_diameter() {
        for diameter in [32.0, 76.0] {
            let g = generate("tinplate-circle", diameter, diameter, [0.0, 0.0], 6.0, 1.5).unwrap();
            let db = g.display.bounding_rect().unwrap();
            let cb = g.cut.bounding_rect().unwrap();
            let bb = g.bleed.bounding_rect().unwrap();
            assert!((db.width() - diameter).abs() < 1e-4);
            assert!((cb.width() - (diameter + 12.0)).abs() < 0.05);
            assert!((bb.width() - (diameter + 15.0)).abs() < 0.05);
        }
    }

    #[test]
    fn heart_and_cat_preserve_crimp_slits_on_cut_ring_only() {
        let heart = generate("tinplate-heart", 60.0, 50.4933, [0.0, 0.0], 6.0, 1.5).unwrap();
        let heart_slit_probe = Coord { x: 0.0, y: -25.0 };
        assert!(!heart.display.contains(&heart_slit_probe));
        assert!(!heart.cut.contains(&heart_slit_probe));
        assert!(heart.bleed.contains(&heart_slit_probe));

        let cat = generate("tinplate-cat", 56.9101, 58.0, [0.0, 0.0], 6.0, 1.5).unwrap();
        let cat_probes = [
            Coord { x: -11.3, y: -30.3 },
            Coord { x: 11.3, y: -30.3 },
            Coord { x: -29.8, y: -12.9 },
            Coord { x: 29.8, y: -12.9 },
        ];
        for probe in cat_probes {
            assert!(!cat.display.contains(&probe), "cat display contains {probe:?}");
            assert!(!cat.cut.contains(&probe), "cat cut contains {probe:?}");
            assert!(cat.bleed.contains(&probe), "cat bleed missing {probe:?}");
        }
    }
}
