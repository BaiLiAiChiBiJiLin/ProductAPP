use crate::GeometryError;

const TOLERANCE_MM: f64 = 0.001;

/// Find the largest image scale that fits, rebuilding fixed-size features for
/// each measurement. Finished cutlines, holes and tool widths are never scaled.
pub fn fit_image<T>(
    target: [f64; 2],
    build: impl FnMut(f64) -> Result<(T, [f64; 2]), GeometryError>,
) -> Result<(f64, T), GeometryError> {
    fit_image_with_error(target, build)
}

pub fn fit_image_with_error<T, E: From<GeometryError>>(
    target: [f64; 2],
    mut build: impl FnMut(f64) -> Result<(T, [f64; 2]), E>,
) -> Result<(f64, T), E> {
    let fits = |size: [f64; 2]| size[0] <= target[0] && size[1] <= target[1];
    let fills = |size: [f64; 2]| {
        fits(size) && (target[0] - size[0]).min(target[1] - size[1]) < TOLERANCE_MM
    };
    let (initial, size) = build(1.0)?;
    if fills(size) {
        return Ok((1.0, initial));
    }
    let ratio = (target[0] / size[0]).min(target[1] / size[1]);
    let mut best = if fits(size) {
        Some((1.0, initial))
    } else {
        None
    };
    let mut upper = 1.0;
    if best.is_some() {
        upper = (ratio * 1.02).max(1.1);
        for _ in 0..24 {
            let (item, size) = build(upper)?;
            if !fits(size) {
                break;
            }
            if fills(size) {
                return Ok((upper, item));
            }
            best = Some((upper, item));
            upper *= 2.0;
        }
    } else {
        let mut scale = (ratio * 0.98).min(0.9);
        for _ in 0..24 {
            let (item, size) = build(scale).map_err(|_| E::from(GeometryError::BadRequest("The selected size is too small for the configured hole, cutline offset or standee tab.".into())))?;
            if fits(size) {
                best = Some((scale, item));
                break;
            }
            upper = scale;
            scale *= 0.5;
        }
    }
    let Some((mut lower, mut result)) = best else {
        return Err(E::from(GeometryError::BadRequest("The selected size is too small for the configured hole, cutline offset or standee tab.".into())));
    };
    for _ in 0..26 {
        let scale = (lower + upper) / 2.0;
        let (item, size) = build(scale)?;
        if fits(size) {
            lower = scale;
            result = item;
            if fills(size) {
                break;
            }
        } else {
            upper = scale;
        }
    }
    Ok((lower, result))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_fixed_padding_and_fills_the_limiting_axis() {
        let (scale, size) = fit_image([63.5, 63.5], |s| {
            let size = [100.0 * s + 4.0, 80.0 * s + 11.0];
            Ok((size, size))
        })
        .unwrap();
        assert!((scale - 0.595).abs() < 0.00002);
        assert!(size[0] <= 63.5 && size[1] <= 63.5);
        assert!((63.5 - size[0]).abs() < TOLERANCE_MM);
    }

    #[test]
    fn can_enlarge_a_small_silhouette_without_enlarging_features() {
        let (scale, size) = fit_image([60.0, 80.0], |s| {
            let size = [20.0 * s + 4.0, 10.0 * s + 7.0];
            Ok((size, size))
        })
        .unwrap();
        assert!((scale - 2.8).abs() < 0.0001);
        assert!((size[0] - 60.0).abs() < TOLERANCE_MM);
        assert!((size[1] - (10.0 * scale + 7.0)).abs() < 1e-8);
    }
}
