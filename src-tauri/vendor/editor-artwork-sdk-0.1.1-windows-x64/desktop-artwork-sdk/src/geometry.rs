use std::{io::Cursor, sync::Arc};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use cdr_processing::process::TracedContour;
use cdr_raster::AlphaMask;
use image::{ColorType, DynamicImage, ImageFormat, ImageReader};
use quick_xml::{Reader, events::Event};
use serde::Deserialize;

use crate::{ArtworkError, GeometryParams, PreparedPng};

/// The artwork image position and physical size in the SVG coordinate system, in mm.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ArtworkPlacement {
    pub x_mm: f64,
    pub y_mm: f64,
    pub width_mm: f64,
    pub height_mm: f64,
}

#[derive(Debug)]
pub struct GeometryOutput {
    /// Standalone SVG containing the prepared source PNG and the cutline.
    pub svg: String,
    pub artwork: ArtworkPlacement,
}

/// Return geometry and placement without encoding pixels already displayed by the editor.
/// The SVG template still contains a source placeholder and is not an export.
pub fn preview_geometry(
    input: &PreparedPng,
    params: &GeometryParams,
) -> Result<(String, ArtworkPlacement), ArtworkError> {
    validate_geometry(params)?;
    let mask = artwork_alpha(input)?;
    let svg = cdr_processing::process::process(params, &mask)?;
    let artwork = parse_placement(&svg)?;
    Ok((svg, artwork))
}

#[derive(PartialEq)]
struct TraceKey {
    size_mm: [f64; 2],
    alpha_threshold: u8,
    smoothing_mm: f64,
    minimum_component_area_mm2: f64,
}

/// Reuse the transparent edge of one source image. Final outlines are still
/// rebuilt when offsets, bridges, holes or tabs change.
#[derive(Default)]
pub struct ArtworkOutlineCache {
    last: Option<(TraceKey, Arc<TracedContour>)>,
}

impl ArtworkOutlineCache {
    pub fn preview(
        &mut self,
        dimensions: (u32, u32),
        params: &GeometryParams,
        load_original: impl FnOnce() -> Result<PreparedPng, ArtworkError>,
    ) -> Result<(String, ArtworkPlacement), ArtworkError> {
        validate_geometry(params)?;
        let svg = cdr_processing::process::process_with_trace(params, dimensions, |size_mm, settings| {
            let key = TraceKey {
                size_mm,
                alpha_threshold: settings.alpha_threshold,
                smoothing_mm: settings.smoothing_mm,
                minimum_component_area_mm2: settings.minimum_component_area_mm2,
            };
            if let Some((previous, outline)) = &self.last {
                if *previous == key {
                    return Ok(Arc::clone(outline));
                }
            }

            let mask = load_original().and_then(|png| artwork_alpha(&png))
                .map_err(|error| cdr_processing::GeometryError::Processing(error.to_string()))?;
            let outline = mask.trace_contour(size_mm[0], size_mm[1], settings)
                .map(Arc::new)
                .map_err(|error| cdr_processing::GeometryError::Processing(error.to_string()))?;
            self.last = Some((key, Arc::clone(&outline)));
            Ok(outline)
        })?;
        let artwork = parse_placement(&svg)?;
        Ok((svg, artwork))
    }
}

fn artwork_alpha(input: &PreparedPng) -> Result<AlphaMask, ArtworkError> {
    let (width, height) = input.dimensions();
    AlphaMask::try_new(width, height, png_alpha(input)?)
        .map_err(|_| ArtworkError::Png("alpha dimensions"))
}

fn validate_geometry(params: &GeometryParams) -> Result<(), ArtworkError> {
    if !matches!(
        params.mode.as_str(),
        "outline" | "holes" | "outline_and_holes" | "standee" | "outline_and_standee"
    ) {
        return Err(ArtworkError::Parameter("mode"));
    }
    for hole in &params.holes {
        if ![
            hole.x,
            hole.y,
            hole.width_mm,
            hole.height_mm,
            hole.diameter_mm,
            hole.edge_clearance_mm,
            hole.step_height_mm,
        ]
        .iter()
        .all(|value| value.is_finite())
        {
            return Err(ArtworkError::Parameter("holes contain non-finite values"));
        }
    }
    Ok(())
}

/// Embed the full prepared source only for the standalone SVG.
pub fn process_geometry(
    input: &PreparedPng,
    params: &GeometryParams,
) -> Result<GeometryOutput, ArtworkError> {
    let (svg, artwork) = preview_geometry(input, params)?;
    let placeholder = "data-source-image-required=\"true\"";
    let (start, end) = svg.split_once(placeholder).ok_or(ArtworkError::Placement)?;
    let mut embedded = String::with_capacity(svg.len() + input.bytes().len().div_ceil(3) * 4);
    embedded.push_str(start);
    embedded.push_str("xlink:href=\"data:image/png;base64,");
    STANDARD.encode_string(input.bytes(), &mut embedded);
    embedded.push('"');
    embedded.push_str(end);
    Ok(GeometryOutput {
        svg: embedded,
        artwork,
    })
}

pub(crate) fn decode_png(input: &PreparedPng) -> Result<DynamicImage, ArtworkError> {
    let mut reader = ImageReader::with_format(Cursor::new(input.bytes()), ImageFormat::Png);
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(crate::MAX_EDGE);
    limits.max_image_height = Some(crate::MAX_EDGE);
    limits.max_alloc = Some(384 * 1024 * 1024);
    reader.limits(limits);
    Ok(reader.decode()?)
}

pub(crate) fn png_alpha(input: &PreparedPng) -> Result<Vec<u8>, ArtworkError> {
    let image = decode_png(input)?;
    let (width, height) = input.dimensions();
    if !image.color().has_alpha() {
        return Ok(vec![255; (width * height) as usize]);
    }
    let alpha = match image.color() {
        ColorType::La8 | ColorType::La16 => {
            image.into_luma_alpha8().pixels().map(|p| p.0[1]).collect()
        }
        _ => image.into_rgba8().pixels().map(|p| p.0[3]).collect(),
    };
    Ok(alpha)
}

#[derive(Deserialize)]
struct FinishedSize {
    image_width_mm: f64,
    image_height_mm: f64,
}

fn parse_placement(svg: &str) -> Result<ArtworkPlacement, ArtworkError> {
    let mut reader = Reader::from_str(svg);
    let mut placement = None;
    let mut finished = None;
    loop {
        match reader.read_event().map_err(|_| ArtworkError::Placement)? {
            Event::Empty(tag) | Event::Start(tag) if tag.name().as_ref() == b"image" => {
                let mut attrs = [None; 4];
                let mut is_source = false;
                for attr in tag.attributes() {
                    let attr = attr.map_err(|_| ArtworkError::Placement)?;
                    let index = match attr.key.as_ref() {
                        b"id" => {
                            is_source = attr.value.as_ref() == b"source_image";
                            continue;
                        }
                        b"x" => 0,
                        b"y" => 1,
                        b"width" => 2,
                        b"height" => 3,
                        _ => continue,
                    };
                    attrs[index] = std::str::from_utf8(&attr.value)
                        .ok()
                        .and_then(|s| s.parse().ok());
                }
                if is_source {
                    let [Some(x_mm), Some(y_mm), Some(width_mm), Some(height_mm)] = attrs else {
                        return Err(ArtworkError::Placement);
                    };
                    placement = Some(ArtworkPlacement {
                        x_mm,
                        y_mm,
                        width_mm,
                        height_mm,
                    });
                }
            }
            Event::Start(tag) if tag.name().as_ref() == b"metadata" => {
                if tag
                    .attributes()
                    .flatten()
                    .any(|a| a.key.as_ref() == b"id" && a.value.as_ref() == b"finished-size")
                {
                    let json = reader
                        .read_text(tag.name())
                        .map_err(|_| ArtworkError::Placement)?;
                    finished = Some(
                        serde_json::from_str::<FinishedSize>(&json)
                            .map_err(|_| ArtworkError::Placement)?,
                    );
                }
            }
            Event::Eof => break,
            _ => {}
        }
    }
    let mut result = placement.ok_or(ArtworkError::Placement)?;
    if let Some(size) = finished {
        result.width_mm = size.image_width_mm;
        result.height_mm = size.image_height_mm;
    }
    Ok(result)
}
