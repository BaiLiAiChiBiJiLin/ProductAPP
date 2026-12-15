//! Browser entry point. The HTTP service uses the same build_geometry and SVG helpers.
use std::sync::Arc;

use super::*;

pub type TracedContour = MultiPolygon<f64>;

pub fn process(request: &Request, mask: &AlphaMask) -> Result<String, GeometryError> {
    process_with_trace(request, (mask.width(), mask.height()), |size, settings| {
        mask.trace_contour(size[0], size[1], settings)
            .map(Arc::new)
            .map_err(|error| GeometryError::Processing(error.to_string()))
    })
}

/// The caller can reuse the alpha trace for identical dimensions and settings.
pub fn process_with_trace(
    request: &Request,
    pixel: (u32, u32),
    trace: impl FnOnce([f64; 2], OutlineSettings) -> Result<Arc<TracedContour>, GeometryError>,
) -> Result<String, GeometryError> {
    let bad = |message: &str| GeometryError::BadRequest(message.into());
    let width = request
        .width_mm
        .filter(|v| v.is_finite() && *v > 0.0)
        .ok_or_else(|| bad("Physical width must be positive."))?;
    let height = request
        .height_mm
        .filter(|v| v.is_finite() && *v > 0.0)
        .ok_or_else(|| bad("Physical height must be positive."))?;
    if !outline_shapes::supported(&request.outline_shape) {
        return Err(bad("Unsupported outline shape."));
    }
    let offset = request.outline_offset_mm.unwrap_or(2.0);
    let tool = request.tool_diameter_mm.unwrap_or(2.0);
    let smoothing = request.smoothing_mm.unwrap_or(0.02);
    let stroke = request.stroke_width_mm.unwrap_or(0.076);
    let color = request.stroke_color.as_deref().unwrap_or("#FF0000");
    if ![
        offset,
        tool,
        smoothing,
        stroke,
        request.image_offset_x_mm,
        request.image_offset_y_mm,
    ]
    .iter()
    .all(|v| v.is_finite())
        || tool < 0.0
        || smoothing < 0.0
        || stroke <= 0.0
        || stroke > 10.0
    {
        return Err(bad("Invalid outline settings."));
    }
    if color.len() != 7
        || !color.starts_with('#')
        || !color[1..].bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err(bad("Invalid stroke color."));
    }
    validate_outer_diameter(request.hole_diameter_mm, request.hole_outer_diameter_mm)?;
    let settings = OutlineSettings {
        alpha_threshold: request.alpha_threshold.unwrap_or(127),
        offset_mm: offset,
        tool_diameter_mm: tool,
        bridge_width_mm: resolve_bridge_width_mm(
            request.bridge_width_mm,
            request.editor_config.as_ref().and_then(|config| config.contour.as_ref()),
        )?,
        smoothing_mm: smoothing,
        minimum_component_area_mm2: 0.02,
    };
    let target = match (request.target_width_mm, request.target_height_mm) {
        (None, None) => None,
        (Some(w), Some(h)) if w.is_finite() && h.is_finite() && w > 0.0 && h > 0.0 => Some([w, h]),
        _ => return Err(bad("Target width and height must both be positive.")),
    };
    let needs_trace = request.outline_shape == "customize"
        && request.custom_outline.as_deref().is_none_or(|polygons| polygons.is_empty());
    let (width, height, built, scale) = if tinplate::is_tinplate(&request.outline_shape) {
        let (cut_offset_mm, bleed_offset_mm) = resolve_tinplate_offsets(request)?;
        let display_target = tinplate::resolve_display_box(request.target_width_mm, request.target_height_mm);
        let probe = tinplate::generate(
            &request.outline_shape,
            display_target[0],
            display_target[1],
            [0.0, 0.0],
            cut_offset_mm,
            bleed_offset_mm,
        )
        .map_err(GeometryError::BadRequest)?;
        let bleed_rect = probe
            .bleed
            .bounding_rect()
            .ok_or_else(|| bad("Empty tinplate bleed outline."))?;
        let px_w = f64::from(pixel.0);
        let px_h = f64::from(pixel.1);
        let cover = (bleed_rect.width() / px_w).max(bleed_rect.height() / px_h);
        let img_w = px_w * cover;
        let img_h = px_h * cover;
        let mut candidate = request.clone();
        candidate.image_offset_x_mm *= img_w / width;
        candidate.image_offset_y_mm *= img_h / height;
        for hole in &mut candidate.holes {
            hole.x *= img_w / width;
            hole.y *= img_h / height;
        }
        let built = build_geometry_from_trace(&candidate, img_w, img_h, settings, None)?;
        (img_w, img_h, built, img_w / width)
    } else if let Some(target) = target {
        let seed = (target[0] / pixel.0 as f64).min(target[1] / pixel.1 as f64);
        let initial = [pixel.0 as f64 * seed, pixel.1 as f64 * seed];
        let traced = if needs_trace {
            Some(trace(initial, OutlineSettings {
                smoothing_mm: 0.0,
                minimum_component_area_mm2: 0.0,
                ..settings
            })?)
        } else {
            None
        };
        let (scale, built) = physical_fit::fit_image(target, |scale| {
            let w = initial[0] * scale;
            let h = initial[1] * scale;
            let mut candidate = request.clone();
            candidate.image_offset_x_mm *= w / width;
            candidate.image_offset_y_mm *= h / height;
            for hole in &mut candidate.holes {
                hole.x *= w / width;
                hole.y *= h / height;
            }
            if let Some(custom) = &mut candidate.custom_outline {
                let [ref_w, ref_h] = candidate
                    .custom_outline_reference_size
                    .filter(|size| size[0].is_finite() && size[1].is_finite() && size[0] > 0.0 && size[1] > 0.0)
                    .unwrap_or([width, height]);
                let sx = w / ref_w;
                let sy = h / ref_h;
                for poly in custom.iter_mut() {
                    for ring in poly.iter_mut() {
                        for point in ring.iter_mut() {
                            point[0] *= sx;
                            point[1] *= sy;
                        }
                    }
                }
            }
            let built = build_geometry_from_trace(
                &candidate, w, h, settings, traced.as_deref().map(|outline| (outline, Some(initial))),
            )?;
            let bounds = built
                .geometry
                .bounding_rect()
                .ok_or_else(|| bad("Empty finished outline."))?;
            let size = [bounds.width(), bounds.height()];
            Ok((built, size))
        })?;
        (
            initial[0] * scale,
            initial[1] * scale,
            built,
            initial[0] * scale / width,
        )
    } else {
        let traced = if needs_trace {
            Some(trace([width, height], settings)?)
        } else {
            None
        };
        let built = build_geometry_from_trace(
            request, width, height, settings, traced.as_deref().map(|outline| (outline, None)),
        )?;
        (width, height, built, 1.0)
    };
    let outline_bounds = built.geometry.bounding_rect().ok_or_else(|| bad("Empty finished outline."))?;
    let mut document = svg_with_white_ink_and_tinplate(
        &built.geometry,
        &built.clip_geometry,
        built.curves.as_deref(),
        "",
        width,
        height,
        stroke,
        color,
        built.image_offset,
        None,
        built.tinplate.as_ref(),
    );
    // PrintFlow reads the SVG root as the physical size even when no target
    // was entered. Exclude preview padding and transparent source margins.
    let viewport = built.tinplate.as_ref()
        .and_then(|tp| tp.bleed.bounding_rect())
        .unwrap_or(outline_bounds);
    document = finished_product_viewport(document, viewport);
    let tinplate_meta = if let Some(tp) = built.tinplate.as_ref() {
        let display_bounds = tp.display.bounding_rect().unwrap();
        let cut_bounds = tp.cut.bounding_rect().unwrap();
        let bleed_bounds = tp.bleed.bounding_rect().unwrap();
        format!(
            "<metadata id=\"tinplate-meta\">{}</metadata>",
            serde_json::json!({
                "version": 1,
                "cut_offset_mm": tp.cut_offset_mm,
                "bleed_offset_mm": tp.bleed_offset_mm,
                "display_width_mm": display_bounds.width(),
                "display_height_mm": display_bounds.height(),
                "cut_width_mm": cut_bounds.width(),
                "cut_height_mm": cut_bounds.height(),
                "bleed_width_mm": bleed_bounds.width(),
                "bleed_height_mm": bleed_bounds.height(),
            })
        )
    } else {
        String::new()
    };
    let finished = if let Some(target) = target {
        if let Some(tp) = built.tinplate.as_ref() {
            let display_bounds = tp.display.bounding_rect().unwrap();
            let cut_bounds = tp.cut.bounding_rect().unwrap();
            let bleed_bounds = tp.bleed.bounding_rect().unwrap();
            format!(
                "<metadata id=\"finished-size\">{}</metadata>",
                serde_json::json!({
                    "version": 1,
                    "width_mm": display_bounds.width(),
                    "height_mm": display_bounds.height(),
                    "image_width_mm": width,
                    "image_height_mm": height,
                    "image_scale": scale,
                    "target_width_mm": target[0],
                    "target_height_mm": target[1],
                    "outline_offset_mm": tp.cut_offset_mm,
                    "cut_width_mm": cut_bounds.width(),
                    "cut_height_mm": cut_bounds.height(),
                    "bleed_width_mm": bleed_bounds.width(),
                    "bleed_height_mm": bleed_bounds.height(),
                    "tinplate": true,
                })
            )
        } else {
            let bounds = outline_bounds;
            format!(
                "<metadata id=\"finished-size\">{}</metadata>",
                serde_json::json!({ "version":1,"width_mm":bounds.width(),"height_mm":bounds.height(),"image_width_mm":width,"image_height_mm":height,"image_scale":scale,"target_width_mm":target[0],"target_height_mm":target[1],"outline_offset_mm":offset })
            )
        }
    } else {
        String::new()
    };
    let metadata = format!(
        "<metadata id=\"hole-positions\">{}</metadata><metadata id=\"base-geometry\">{}</metadata>{tinplate_meta}{finished}<metadata id=\"outline-shape\">{}</metadata><defs><path id=\"base-outline\" d=\"{}\"/><path id=\"base-image-clip\" d=\"{}\"/></defs></svg>",
        serde_json::to_string(&built.hole_positions).unwrap(),
        serde_json::to_string(&built.base_geometry).unwrap(),
        request.outline_shape,
        built.base_path,
        built.base_clip_path
    );
    Ok(document.replacen("</svg>", &metadata, 1))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn automatic_viewport_does_not_include_stroke_padding() {
        let mask = AlphaMask::try_new(100, 80, vec![255; 8000]).unwrap();
        let mut request = Request {
            mode: "outline".into(),
            outline_shape: "rectangle".into(),
            width_mm: Some(50.0),
            height_mm: Some(40.0),
            ..Request::default()
        };
        let first = process(&request, &mask).unwrap();
        request.stroke_width_mm = Some(1.0);
        let second = process(&request, &mask).unwrap();
        assert_eq!(first.split("<defs>").next(), second.split("<defs>").next());
        assert!(first.contains("data-output-scale=\"1\""));
    }

    #[test]
    fn tinplate_process_emits_three_layers_and_display_finished_size() {
        let mask = AlphaMask::try_new(100, 80, vec![255; 8000]).unwrap();
        let req = Request {
            mode: "outline".into(),
            outline_shape: "tinplate-heart".into(),
            width_mm: Some(50.0),
            height_mm: Some(40.0),
            target_width_mm: Some(60.0),
            target_height_mm: Some(50.4933),
            tinplate_cut_offset_mm: Some(6.0),
            tinplate_bleed_offset_mm: Some(1.5),
            ..Request::default()
        };
        let svg = process(&req, &mask).unwrap();
        assert!(svg.contains("id=\"tinplate-bleed\""));
        assert!(svg.contains("stroke=\"#00A651\""));
        assert!(svg.contains("id=\"cutline\""));
        assert!(svg.contains("stroke=\"#0000FF\""));
        assert!(svg.contains("id=\"tinplate-display\""));
        assert!(svg.contains("stroke=\"#FF0000\""));
        assert!(svg.contains("<metadata id=\"tinplate-meta\">"));
        assert!(svg.contains("<metadata id=\"finished-size\">"));
        assert!(svg.contains("\"tinplate\":true"));
        assert!(svg.contains("\"target_width_mm\":60.0"));
    }

    #[test]
    fn tinplate_defaults_to_58mm_when_target_dimensions_are_omitted() {
        let mask = AlphaMask::try_new(100, 80, vec![255; 8000]).unwrap();
        let first_req = Request {
            mode: "outline".into(),
            outline_shape: "tinplate-circle".into(),
            width_mm: Some(100.0),
            height_mm: Some(100.0),
            ..Request::default()
        };
        let first_svg = process(&first_req, &mask).unwrap();
        let meta_prefix = "<metadata id=\"tinplate-meta\">";
        let start = first_svg.find(meta_prefix).unwrap() + meta_prefix.len();
        let end = start + first_svg[start..].find("</metadata>").unwrap();
        let first_meta: serde_json::Value = serde_json::from_str(&first_svg[start..end]).unwrap();
        assert!((first_meta["display_width_mm"].as_f64().unwrap() - 58.0).abs() < 1e-4);
        assert!((first_meta["display_height_mm"].as_f64().unwrap() - 58.0).abs() < 1e-4);

        let second_req = Request {
            mode: "outline".into(),
            outline_shape: "tinplate-circle".into(),
            width_mm: Some(first_meta["bleed_width_mm"].as_f64().unwrap() * 100.0 / 80.0),
            height_mm: Some(first_meta["bleed_height_mm"].as_f64().unwrap()),
            ..Request::default()
        };
        let second_svg = process(&second_req, &mask).unwrap();
        let s2 = second_svg.find(meta_prefix).unwrap() + meta_prefix.len();
        let e2 = s2 + second_svg[s2..].find("</metadata>").unwrap();
        let second_meta: serde_json::Value = serde_json::from_str(&second_svg[s2..e2]).unwrap();
        assert!((second_meta["display_width_mm"].as_f64().unwrap() - 58.0).abs() < 1e-4);
        assert!((second_meta["display_height_mm"].as_f64().unwrap() - 58.0).abs() < 1e-4);
    }
}
