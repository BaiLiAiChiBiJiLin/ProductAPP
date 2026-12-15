//! Offline artwork preparation, cutline geometry, and white-ink masks.

mod conversion;
mod geometry;
mod optimization;
mod white_ink;

pub use cdr_processing::{
    GeometryConfig, Hole, HoleKind, Request as GeometryParams, outline_shapes, tinplate,
};
pub use conversion::{ArtworkFormat, Converter, NormalizedPng};
pub use geometry::{ArtworkOutlineCache, ArtworkPlacement, GeometryOutput, preview_geometry, process_geometry};
pub use optimization::{Compression, PreparedPng, prepare_png};
pub use white_ink::{WhiteInkMasks, WhiteInkParams, generate_white_ink};

pub const MAX_INPUT_BYTES: usize = 35 * 1024 * 1024;
const MAX_CONVERTED_BYTES: usize = 12 * 1024 * 1024;
const MAX_EDGE: u32 = 12_000;
const MAX_PIXELS: u64 = 40_000_000;

#[derive(Debug, thiserror::Error)]
pub enum ArtworkError {
    #[error("Unsupported artwork format")]
    UnsupportedFormat,
    #[error("Artwork must be nonempty and no larger than 35 MiB")]
    InputSize,
    #[error(
        "Artwork must have positive dimensions within 12,000 pixels per side and 40 megapixels"
    )]
    PixelLimit,
    #[error("Invalid PNG: {0}")]
    Png(&'static str),
    #[error("Converter timed out")]
    Timeout,
    #[error("Converter error {code}: {message}")]
    Converter { code: String, message: String },
    #[error("Invalid converter response")]
    ConverterResponse,
    #[error("Invalid parameter: {0}")]
    Parameter(&'static str),
    #[error("Missing artwork placement in geometry result")]
    Placement,
    #[error(transparent)]
    Image(#[from] image::ImageError),
    #[error(transparent)]
    Geometry(#[from] cdr_processing::GeometryError),
    #[error(transparent)]
    Io(#[from] std::io::Error),
}

fn check_dimensions(width: u32, height: u32) -> Result<(), ArtworkError> {
    if width == 0
        || height == 0
        || width > MAX_EDGE
        || height > MAX_EDGE
        || u64::from(width) * u64::from(height) > MAX_PIXELS
    {
        return Err(ArtworkError::PixelLimit);
    }
    Ok(())
}
