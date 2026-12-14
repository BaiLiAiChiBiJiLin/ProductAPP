//! Preset outlines share the editor's icon paths. Curves are flattened directly
//! into vector geometry, never rasterized or traced from the uploaded artwork.
use geo::{Area, BoundingRect, Buffer, Coord, LineString, MultiPolygon, Polygon, Validation};
use std::f64::consts::{PI, TAU};

pub const PRESETS: &[(&str, &str)] = &[
    ("circle", "M19.5 12a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0Z"),
    (
        "square",
        "M6.5 4.5h11a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2h-11a2 2 0 0 1-2-2v-11a2 2 0 0 1 2-2Z",
    ),
    (
        "heart",
        "M12 19s-7.5-4.5-7.5-9.1a4 4 0 0 1 7.5-2 4 4 0 0 1 7.5 2C19.5 14.5 12 19 12 19Z",
    ),
    (
        "rectangle",
        "M6 6.5h12a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2Z",
    ),
    (
        "rhombus",
        "M11 3.8a1.2 1.2 0 0 1 2 0l4.4 7.5a1.4 1.4 0 0 1 0 1.4L13 20.2a1.2 1.2 0 0 1-2 0l-4.4-7.5a1.4 1.4 0 0 1 0-1.4Z",
    ),
    (
        "clover",
        "M8.3 8.3C7.7 3 16.3 3 15.7 8.3c5.3-.6 5.3 8 0 7.4.6 5.3-8 5.3-7.4 0-5.3.6-5.3-8 0-7.4Z",
    ),
    (
        "cat",
        "M4 4.5 9 7a10 10 0 0 1 6 0l5-2.5V14a8 6.5 0 0 1-16 0Z",
    ),
    (
        "teardrop",
        "M12 4c-1.7 3.1-6 7.5-6 11a6 5 0 0 0 12 0c0-3.5-4.3-7.9-6-11Z",
    ),
    (
        "apple",
        "M12 6C9 3 4 5 4 10.5 4 16 7.6 20 12 20s8-4 8-9.5C20 5 15 3 12 6Z",
    ),
    ("oval", "M17 12a5 9 0 1 1-10 0 5 9 0 0 1 10 0Z"),
    (
        "flower",
        "M8.5 6.5c0-5 7-5 7 0 4.8-1.6 7 5.1 2.7 7.1 3 4-2.8 8.1-5.7 4.6-2.9 3.5-8.7-.6-5.7-4.6-4.3-2-2.1-8.7 1.7-7.1Z",
    ),
    (
        "diamond",
        "M11.3 4.7a1 1 0 0 1 1.4 0l6.6 6.6a1 1 0 0 1 0 1.4l-6.6 6.6a1 1 0 0 1-1.4 0l-6.6-6.6a1 1 0 0 1 0-1.4Z",
    ),
    (
        "rounded-triangle",
        "M9.4 5.7c1.2-2.3 4-2.3 5.2 0l5 9.6c1.2 2.3.1 4.2-2.5 4.2H6.9c-2.6 0-3.7-1.9-2.5-4.2Z",
    ),
    ("arch", "M3 8.5Q12 3 21 8.5l-3.5 9Q12 14 6.5 17.5Z"),
    ("semicircle", "M3 16a9 9 0 0 1 18 0Q12 14.5 3 16Z"),
    (
        "bear",
        "M6.5 8C2 7 3.5 2.5 7 4l2 2a10 10 0 0 1 6 0l2-2c3.5-1.5 5 3 .5 4A8 7 0 1 1 6.5 8Z",
    ),
    (
        "rounded-octagon",
        "M9 4Q12 1 15 4l1 1q4 0 4 4l1 1q2 2 0 4l-1 1q0 4-4 4l-1 1q-3 3-6 0l-1-1q-4 0-4-4l-1-1q-2-2 0-4l1-1q0-4 4-4Z",
    ),
    (
        "scalloped-circle",
        "M9 4q3-3 6 0 4-1 4 3 4 1 2 5 2 4-2 5 0 4-4 3-3 3-6 0-4 1-4-3-4-1-2-5-2-4 2-5 0-4 4-3Z",
    ),
    (
        "seal",
        "m12 3 3 2 3 .5.5 3 2 3-2 3-.5 3-3 .5-3 2-3-2-3-.5-.5-3-2-3 2-3 .5-3 3-.5Z",
    ),
    (
        "star",
        "m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-3-5.6 3L7.5 14 3 9.6l6.2-.9Z",
    ),
    ("triangle", "m12 4 8 15H4Z"),
    (
        "vertical-pill",
        "M10 3.5h4a2.5 2.5 0 0 1 2.5 2.5v12a2.5 2.5 0 0 1-2.5 2.5h-4A2.5 2.5 0 0 1 7.5 18V6A2.5 2.5 0 0 1 10 3.5Z",
    ),
    ("horizontal-pill", "M7 8h10a4 4 0 0 1 0 8H7a4 4 0 0 1 0-8Z"),
];

pub fn supported(shape: &str) -> bool {
    shape == "customize"
        || PRESETS.iter().any(|(id, _)| *id == shape)
        || crate::tinplate::is_tinplate(shape)
}

/// Uniformly fit the preset's actual bounds, not its 24-unit icon viewport.
/// Buffer uses the same geo round-join offset engine as raster outlines.
pub fn generate(
    shape: &str,
    width: f64,
    height: f64,
    offset: f64,
) -> Result<MultiPolygon<f64>, String> {
    if ![width, height, offset].iter().all(|v| v.is_finite())
        || width <= 0.0
        || height <= 0.0
        || offset < 0.0
    {
        return Err(
            "Preset dimensions must be positive and outline_offset_mm must be non-negative.".into(),
        );
    }
    let path = PRESETS
        .iter()
        .find(|(id, _)| *id == shape)
        .map(|(_, path)| *path)
        .ok_or_else(|| format!("unsupported outline_shape: {shape}"))?;
    let mut points = flatten(path)?;
    let polygon = Polygon::new(LineString::new(points.clone()), vec![]);
    let bounds = polygon.bounding_rect().ok_or("Empty preset outline")?;
    let scale = (width / bounds.width()).min(height / bounds.height());
    let center = bounds.center();
    for point in &mut points {
        point.x = (point.x - center.x) * scale + width / 2.0;
        point.y = (point.y - center.y) * scale + height / 2.0;
    }
    let base = MultiPolygon::from(Polygon::new(LineString::new(points), vec![]));
    if !base.is_valid() || base.unsigned_area() <= 0.0 {
        return Err(format!("Invalid preset geometry: {shape}"));
    }
    let expanded = if offset == 0.0 {
        base
    } else {
        base.buffer(offset)
    };
    if expanded.0.is_empty() || !expanded.is_valid() {
        return Err(format!("Unable to offset preset: {shape}"));
    }
    Ok(expanded)
}

#[derive(Clone, Copy)]
enum Token {
    Command(char),
    Number(f64),
}

fn tokens(path: &str) -> Result<Vec<Token>, String> {
    let bytes = path.as_bytes();
    let mut at = 0;
    let mut result = Vec::new();
    while at < bytes.len() {
        if bytes[at].is_ascii_whitespace() || bytes[at] == b',' {
            at += 1;
            continue;
        }
        if bytes[at].is_ascii_alphabetic() {
            result.push(Token::Command(bytes[at] as char));
            at += 1;
            continue;
        }
        let start = at;
        if matches!(bytes[at], b'+' | b'-') {
            at += 1;
        }
        while at < bytes.len() && bytes[at].is_ascii_digit() {
            at += 1;
        }
        if at < bytes.len() && bytes[at] == b'.' {
            at += 1;
            while at < bytes.len() && bytes[at].is_ascii_digit() {
                at += 1;
            }
        }
        if at == start {
            return Err("Invalid preset path token".into());
        }
        result.push(Token::Number(
            path[start..at]
                .parse()
                .map_err(|_| "Invalid preset coordinate")?,
        ));
    }
    Ok(result)
}

fn number(tokens: &[Token], at: &mut usize) -> Result<f64, String> {
    if let Some(Token::Number(value)) = tokens.get(*at) {
        *at += 1;
        Ok(*value)
    } else {
        Err("Missing preset path coordinate".into())
    }
}

fn point(tokens: &[Token], at: &mut usize, origin: Coord<f64>) -> Result<Coord<f64>, String> {
    Ok(Coord {
        x: number(tokens, at)? + origin.x,
        y: number(tokens, at)? + origin.y,
    })
}

pub(crate) fn flatten(path: &str) -> Result<Vec<Coord<f64>>, String> {
    let tokens = tokens(path)?;
    let mut at = 0;
    let mut command = 'M';
    let mut current = Coord { x: 0.0, y: 0.0 };
    let mut previous_control = None;
    let mut points = Vec::new();
    while at < tokens.len() {
        if let Token::Command(value) = tokens[at] {
            command = value;
            at += 1;
        }
        let origin = if command.is_ascii_lowercase() {
            current
        } else {
            Coord { x: 0.0, y: 0.0 }
        };
        let mut control = None;
        match command.to_ascii_uppercase() {
            'M' | 'L' => {
                current = point(&tokens, &mut at, origin)?;
                points.push(current);
                if command == 'm' {
                    command = 'l';
                } else if command == 'M' {
                    command = 'L';
                }
            }
            'H' => {
                current.x = number(&tokens, &mut at)? + origin.x;
                points.push(current);
            }
            'V' => {
                current.y = number(&tokens, &mut at)? + origin.y;
                points.push(current);
            }
            'C' | 'S' => {
                let first = if command.eq_ignore_ascii_case(&'S') {
                    previous_control
                        .map(|p: Coord<f64>| Coord {
                            x: 2.0 * current.x - p.x,
                            y: 2.0 * current.y - p.y,
                        })
                        .unwrap_or(current)
                } else {
                    point(&tokens, &mut at, origin)?
                };
                let second = point(&tokens, &mut at, origin)?;
                let end = point(&tokens, &mut at, origin)?;
                for step in 1..=64 {
                    let t = step as f64 / 64.0;
                    let u = 1.0 - t;
                    points.push(Coord {
                        x: u * u * u * current.x
                            + 3.0 * u * u * t * first.x
                            + 3.0 * u * t * t * second.x
                            + t * t * t * end.x,
                        y: u * u * u * current.y
                            + 3.0 * u * u * t * first.y
                            + 3.0 * u * t * t * second.y
                            + t * t * t * end.y,
                    });
                }
                current = end;
                control = Some(second);
            }
            'Q' => {
                let middle = point(&tokens, &mut at, origin)?;
                let end = point(&tokens, &mut at, origin)?;
                for step in 1..=48 {
                    let t = step as f64 / 48.0;
                    let u = 1.0 - t;
                    points.push(Coord {
                        x: u * u * current.x + 2.0 * u * t * middle.x + t * t * end.x,
                        y: u * u * current.y + 2.0 * u * t * middle.y + t * t * end.y,
                    });
                }
                current = end;
            }
            'A' => {
                let rx = number(&tokens, &mut at)?;
                let ry = number(&tokens, &mut at)?;
                let rotation = number(&tokens, &mut at)?;
                let large = number(&tokens, &mut at)? != 0.0;
                let sweep = number(&tokens, &mut at)? != 0.0;
                let end = point(&tokens, &mut at, origin)?;
                arc(&mut points, current, end, (rx, ry), rotation, large, sweep);
                current = end;
            }
            'Z' => {
                if let Some(first) = points.first().copied() {
                    points.push(first);
                }
                break;
            }
            _ => return Err(format!("Unsupported preset path command: {command}")),
        }
        previous_control = control;
    }
    points.dedup();
    if points.first() != points.last() {
        points.push(*points.first().ok_or("Empty preset path")?);
    }
    Ok(points)
}

// SVG endpoint arcs converted to center arcs before sampling, including the
// prescribed radius correction when the endpoints are more than a diameter apart.
fn arc(
    points: &mut Vec<Coord<f64>>,
    start: Coord<f64>,
    end: Coord<f64>,
    radii: (f64, f64),
    rotation: f64,
    large: bool,
    sweep: bool,
) {
    let (mut rx, mut ry) = (radii.0.abs(), radii.1.abs());
    if rx == 0.0 || ry == 0.0 || start == end {
        points.push(end);
        return;
    }
    let phi = rotation.to_radians();
    let (sin, cos) = phi.sin_cos();
    let dx = (start.x - end.x) / 2.0;
    let dy = (start.y - end.y) / 2.0;
    let x = cos * dx + sin * dy;
    let y = -sin * dx + cos * dy;
    let radii_scale = (x * x / (rx * rx) + y * y / (ry * ry)).sqrt().max(1.0);
    rx *= radii_scale;
    ry *= radii_scale;
    let denominator = rx * rx * y * y + ry * ry * x * x;
    let sign = if large == sweep { -1.0 } else { 1.0 };
    let factor = sign
        * ((rx * rx * ry * ry - denominator) / denominator)
            .max(0.0)
            .sqrt();
    let cx = factor * rx * y / ry;
    let cy = -factor * ry * x / rx;
    let center = Coord {
        x: cos * cx - sin * cy + (start.x + end.x) / 2.0,
        y: sin * cx + cos * cy + (start.y + end.y) / 2.0,
    };
    let from = ((y - cy) / ry).atan2((x - cx) / rx);
    let to = ((-y - cy) / ry).atan2((-x - cx) / rx);
    let mut delta = to - from;
    if sweep && delta < 0.0 {
        delta += TAU;
    } else if !sweep && delta > 0.0 {
        delta -= TAU;
    }
    let count = (delta.abs() / (PI / 96.0)).ceil().max(1.0) as usize;
    for step in 1..count {
        let angle = from + delta * step as f64 / count as f64;
        points.push(Coord {
            x: center.x + cos * rx * angle.cos() - sin * ry * angle.sin(),
            y: center.y + sin * rx * angle.cos() + cos * ry * angle.sin(),
        });
    }
    points.push(end);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_preset_is_valid_closed_centered_and_contain_fitted() {
        assert_eq!(PRESETS.len(), 23);
        for (shape, _) in PRESETS {
            for (width, height) in [(100.0, 80.0), (24.0, 120.0), (120.0, 24.0)] {
                let geometry = generate(shape, width, height, 0.0)
                    .unwrap_or_else(|error| panic!("{shape}: {error}"));
                assert_eq!(geometry.0.len(), 1, "{shape}");
                assert!(geometry.is_valid(), "{shape}");
                let polygon = &geometry.0[0];
                assert!(polygon.interiors().is_empty(), "{shape}");
                assert_eq!(
                    polygon.exterior().0.first(),
                    polygon.exterior().0.last(),
                    "{shape}"
                );
                assert!(geometry.unsigned_area() > 0.0, "{shape}");
                let bounds = geometry.bounding_rect().unwrap();
                assert!(
                    (bounds.center().x - width / 2.0).abs() < 1e-8
                        && (bounds.center().y - height / 2.0).abs() < 1e-8,
                    "{shape}"
                );
                assert!(
                    bounds.min().x >= -1e-8
                        && bounds.min().y >= -1e-8
                        && bounds.max().x <= width + 1e-8
                        && bounds.max().y <= height + 1e-8,
                    "{shape}"
                );
                assert!(
                    (bounds.width() - width).abs() < 1e-8
                        || (bounds.height() - height).abs() < 1e-8,
                    "{shape}"
                );
            }
        }
    }

    #[test]
    fn every_preset_offsets_outward_in_millimeters_and_stays_valid() {
        for (shape, _) in PRESETS {
            let base = generate(shape, 100.0, 80.0, 0.0).unwrap();
            let expanded = generate(shape, 100.0, 80.0, 2.0).unwrap();
            assert!(expanded.unsigned_area() > base.unsigned_area(), "{shape}");
            let a = base.bounding_rect().unwrap();
            let b = expanded.bounding_rect().unwrap();
            for delta in [
                a.min().x - b.min().x,
                a.min().y - b.min().y,
                b.max().x - a.max().x,
                b.max().y - a.max().y,
            ] {
                assert!((delta - 2.0).abs() < 0.04, "{shape}: offset {delta}");
            }
        }
    }

    #[test]
    fn circle_and_oval_keep_their_intrinsic_proportions() {
        let circle = generate("circle", 100.0, 60.0, 0.0)
            .unwrap()
            .bounding_rect()
            .unwrap();
        assert!((circle.width() - 60.0).abs() < 1e-8 && (circle.height() - 60.0).abs() < 1e-8);
        let oval = generate("oval", 100.0, 60.0, 0.0)
            .unwrap()
            .bounding_rect()
            .unwrap();
        assert!((oval.width() / oval.height() - 5.0 / 9.0).abs() < 1e-8);
    }

    #[test]
    fn rejects_unknown_shapes_and_invalid_dimensions_or_offsets() {
        assert!(supported("customize"));
        assert!(!supported("not-a-shape"));
        assert!(generate("not-a-shape", 100.0, 80.0, 0.0).is_err());
        for (w, h, o) in [
            (0.0, 80.0, 0.0),
            (100.0, -1.0, 0.0),
            (100.0, 80.0, -1.0),
            (100.0, 80.0, f64::NAN),
        ] {
            assert!(generate("circle", w, h, o).is_err());
        }
    }
}
