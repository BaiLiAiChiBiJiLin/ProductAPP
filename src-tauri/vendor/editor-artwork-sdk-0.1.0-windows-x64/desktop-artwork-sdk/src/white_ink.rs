use image::{ExtendedColorType, ImageEncoder, codecs::png::PngEncoder};

use crate::{
    ArtworkError, ArtworkPlacement, PreparedPng,
    geometry::{decode_png, png_alpha},
};

#[derive(Debug, Clone, Copy)]
pub struct WhiteInkParams {
    pub enabled: bool,
    pub contract: bool,
    pub contract_mm: f64,
    /// Opacity to use when placing the mask in the export. The PNG is the raw mask.
    pub export_opacity: f64,
}

impl Default for WhiteInkParams {
    fn default() -> Self {
        Self {
            enabled: true,
            contract: true,
            contract_mm: 0.1,
            export_opacity: 0.38,
        }
    }
}

#[derive(Debug)]
pub struct WhiteInkMasks {
    pub base_png: Vec<u8>,
    contracted_png: Option<Vec<u8>>,
    pub artwork: ArtworkPlacement,
    pub contract_mm: f64,
    pub export_opacity: f64,
}

impl WhiteInkMasks {
    pub fn contracted_png(&self) -> &[u8] {
        self.contracted_png.as_deref().unwrap_or(&self.base_png)
    }
}

/// Generate masks using the artwork's finished SVG placement, or an explicit placement in mm.
pub fn generate_white_ink(
    input: &PreparedPng,
    custom_mask: Option<&PreparedPng>,
    artwork: ArtworkPlacement,
    params: &WhiteInkParams,
) -> Result<Option<WhiteInkMasks>, ArtworkError> {
    if params.enabled || params.contract {
        if !(0.0..=1.0).contains(&params.export_opacity) {
            return Err(ArtworkError::Parameter(
                "export_opacity must be between 0 and 1",
            ));
        }
        if !(0.0..=5.0).contains(&params.contract_mm) {
            return Err(ArtworkError::Parameter(
                "contract_mm must be between 0 and 5",
            ));
        }
    }
    if !params.enabled {
        return Ok(None);
    }
    if ![
        artwork.x_mm,
        artwork.y_mm,
        artwork.width_mm,
        artwork.height_mm,
    ]
    .iter()
    .all(|v| v.is_finite())
        || artwork.width_mm <= 0.0
        || artwork.height_mm <= 0.0
    {
        return Err(ArtworkError::Parameter(
            "white-ink placement must have positive physical dimensions",
        ));
    }
    let (width, height) = input.dimensions();
    let alpha = if let Some(custom_mask) = custom_mask {
        if custom_mask.dimensions() != (width, height) {
            return Err(ArtworkError::Parameter(
                "custom mask dimensions must match the artwork",
            ));
        }
        let decoded = decode_png(custom_mask)?.into_rgba8();
        if decoded
            .pixels()
            .any(|p| p.0[3] > 0 && p.0[..3] != [0, 0, 0])
        {
            return Err(ArtworkError::Parameter(
                "custom mask must use black on a transparent background",
            ));
        }
        decoded.pixels().map(|p| p.0[3]).collect()
    } else {
        png_alpha(input)?
    };
    let contract_mm = if params.contract {
        params.contract_mm
    } else {
        0.0
    };
    let base_png = encode_white_png(width, height, &alpha)?;
    let contracted_png = if contract_mm > 0.0 {
        let contracted = erode_alpha(
            &alpha,
            width,
            height,
            artwork.width_mm,
            artwork.height_mm,
            contract_mm,
        );
        Some(encode_white_png(width, height, &contracted)?)
    } else {
        None
    };
    Ok(Some(WhiteInkMasks {
        base_png,
        contracted_png,
        artwork,
        contract_mm,
        export_opacity: params.export_opacity,
    }))
}

fn encode_white_png(width: u32, height: u32, alpha: &[u8]) -> Result<Vec<u8>, ArtworkError> {
    let mut rgba = Vec::with_capacity(alpha.len() * 4);
    for &value in alpha {
        rgba.extend_from_slice(&[255, 255, 255, value]);
    }
    let mut output = Vec::new();
    PngEncoder::new(&mut output).write_image(&rgba, width, height, ExtendedColorType::Rgba8)?;
    Ok(output)
}

// Snapshot of the Editor HTTP service's white-ink contraction algorithm.
/// Erode an alpha mask by a physical distance using a two-pass chamfer
/// distance transform. Transparent holes and islands remain transparent.
fn erode_alpha(
    alpha: &[u8],
    width: u32,
    height: u32,
    physical_width_mm: f64,
    physical_height_mm: f64,
    contract_mm: f64,
) -> Vec<u8> {
    if contract_mm <= 0.0 || width == 0 || height == 0 {
        return alpha.to_vec();
    }
    let width_usize = width as usize;
    let height_usize = height as usize;
    if alpha.len() != width_usize.saturating_mul(height_usize) {
        return alpha.to_vec();
    }
    let px = physical_width_mm / f64::from(width);
    let py = physical_height_mm / f64::from(height);
    if !px.is_finite() || !py.is_finite() || px <= 0.0 || py <= 0.0 {
        return alpha.to_vec();
    }
    let diagonal = px.hypot(py);
    let mut distances = vec![f64::INFINITY; alpha.len()];
    for y in 0..height_usize {
        for x in 0..width_usize {
            let index = y * width_usize + x;
            if alpha[index] == 0 {
                distances[index] = 0.0;
                continue;
            }
            if x == 0 {
                distances[index] = distances[index].min(px);
            }
            if x + 1 == width_usize {
                distances[index] = distances[index].min(px);
            }
            if y == 0 {
                distances[index] = distances[index].min(py);
            }
            if y + 1 == height_usize {
                distances[index] = distances[index].min(py);
            }
            if x > 0 {
                distances[index] = distances[index].min(distances[index - 1] + px);
            }
            if y > 0 {
                distances[index] = distances[index].min(distances[index - width_usize] + py);
                if x > 0 {
                    distances[index] =
                        distances[index].min(distances[index - width_usize - 1] + diagonal);
                }
                if x + 1 < width_usize {
                    distances[index] =
                        distances[index].min(distances[index - width_usize + 1] + diagonal);
                }
            }
        }
    }
    for y in (0..height_usize).rev() {
        for x in (0..width_usize).rev() {
            let index = y * width_usize + x;
            if x + 1 < width_usize {
                distances[index] = distances[index].min(distances[index + 1] + px);
            }
            if y + 1 < height_usize {
                distances[index] = distances[index].min(distances[index + width_usize] + py);
                if x > 0 {
                    distances[index] =
                        distances[index].min(distances[index + width_usize - 1] + diagonal);
                }
                if x + 1 < width_usize {
                    distances[index] =
                        distances[index].min(distances[index + width_usize + 1] + diagonal);
                }
            }
        }
    }
    alpha
        .iter()
        .enumerate()
        .map(|(index, value)| {
            if *value == 0 || distances[index] <= contract_mm {
                0
            } else {
                *value
            }
        })
        .collect()
}
