use std::io::Cursor;

use crate::{ArtworkError, MAX_INPUT_BYTES, NormalizedPng, check_dimensions};

const PNG_SIGNATURE: &[u8] = b"\x89PNG\r\n\x1a\n";
const MAX_RAW_BYTES: usize = 160 * 1024 * 1024;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum Compression {
    #[default]
    Lossless,
    Disabled,
}

/// A normalized PNG after the compression stage. Use this value for geometry and white ink.
#[derive(Debug)]
pub struct PreparedPng {
    bytes: Vec<u8>,
    dimensions: (u32, u32),
    compressed: bool,
}

impl PreparedPng {
    pub fn bytes(&self) -> &[u8] {
        &self.bytes
    }

    pub fn dimensions(&self) -> (u32, u32) {
        self.dimensions
    }

    pub fn was_compressed(&self) -> bool {
        self.compressed
    }
}

/// Keep the original PNG when optimization cannot safely produce a smaller image.
pub fn prepare_png(normalized: NormalizedPng, compression: Compression) -> PreparedPng {
    let NormalizedPng { bytes, dimensions } = normalized;
    let optimized = match compression {
        Compression::Lossless => optimize(&bytes),
        Compression::Disabled => None,
    };
    PreparedPng {
        compressed: optimized.is_some(),
        bytes: optimized.unwrap_or(bytes),
        dimensions,
    }
}

pub(crate) struct Png<'a> {
    pub(crate) dimensions: (u32, u32),
    chunks: Vec<&'a [u8]>,
}

fn chunk_type(chunk: &[u8]) -> &[u8] {
    &chunk[4..8]
}

impl<'a> Png<'a> {
    pub(crate) fn parse(bytes: &'a [u8]) -> Result<Self, ArtworkError> {
        if bytes.len() < 33 || bytes.len() > MAX_INPUT_BYTES || !bytes.starts_with(PNG_SIGNATURE) {
            return Err(ArtworkError::Png("signature or size"));
        }
        if &bytes[8..16] != b"\x00\x00\x00\x0dIHDR" {
            return Err(ArtworkError::Png("missing IHDR"));
        }
        let dimensions = (
            u32::from_be_bytes(bytes[16..20].try_into().unwrap()),
            u32::from_be_bytes(bytes[20..24].try_into().unwrap()),
        );
        check_dimensions(dimensions.0, dimensions.1)?;
        let mut remaining = &bytes[8..];
        let mut chunks = Vec::new();
        let mut has_idat = false;
        while remaining.len() >= 12 {
            let length = u32::from_be_bytes(remaining[..4].try_into().unwrap()) as usize;
            let end = length
                .checked_add(12)
                .ok_or(ArtworkError::Png("chunk length"))?;
            let chunk = remaining
                .get(..end)
                .ok_or(ArtworkError::Png("truncated chunk"))?;
            let crc = u32::from_be_bytes(chunk[end - 4..].try_into().unwrap());
            if crc32fast::hash(&chunk[4..end - 4]) != crc {
                return Err(ArtworkError::Png("checksum mismatch"));
            }
            match chunk_type(chunk) {
                b"IHDR" if !chunks.is_empty() => return Err(ArtworkError::Png("duplicate IHDR")),
                b"IDAT" => has_idat = true,
                _ => {}
            }
            chunks.push(chunk);
            if chunk_type(chunk) == b"IEND" {
                if !has_idat || length != 0 || remaining.len() != end {
                    break;
                }
                return Ok(Self { dimensions, chunks });
            }
            remaining = &remaining[end..];
        }
        Err(ArtworkError::Png("incomplete image"))
    }
}

fn optimize(source: &[u8]) -> Option<Vec<u8>> {
    let original = Png::parse(source).ok()?;
    if original.chunks.iter().any(|chunk| {
        matches!(
            chunk_type(chunk),
            b"acTL" | b"fcTL" | b"fdAT" | b"caBX" | b"dSIG" | b"iDOT"
        )
    }) {
        return None;
    }
    let options = oxipng::Options {
        interlace: None,
        optimize_alpha: false,
        bit_depth_reduction: false,
        color_type_reduction: false,
        palette_reduction: false,
        grayscale_reduction: false,
        max_decompressed_size: Some(MAX_RAW_BYTES),
        ..oxipng::Options::from_preset(1)
    };
    let encoded = oxipng::optimize_from_memory(source, &options).ok()?;
    if encoded.len() >= source.len() {
        return None;
    }
    let candidate = Png::parse(&encoded).ok()?;
    for kind in [b"IHDR", b"PLTE", b"tRNS"] {
        let before = original
            .chunks
            .iter()
            .filter(|chunk| chunk_type(chunk) == kind);
        let after = candidate
            .chunks
            .iter()
            .filter(|chunk| chunk_type(chunk) == kind);
        if !before.eq(after) {
            return None;
        }
    }
    let mut restored = Vec::with_capacity(encoded.len());
    restored.extend_from_slice(PNG_SIGNATURE);
    let mut inserted = false;
    for chunk in original.chunks {
        if chunk_type(chunk) == b"IDAT" {
            if !inserted {
                for idat in candidate
                    .chunks
                    .iter()
                    .filter(|chunk| chunk_type(chunk) == b"IDAT")
                {
                    restored.extend_from_slice(idat);
                }
                inserted = true;
            }
        } else {
            restored.extend_from_slice(chunk);
        }
    }
    (restored.len() < source.len() && same_samples(source, &restored) == Some(true))
        .then_some(restored)
}

fn same_samples(before: &[u8], after: &[u8]) -> Option<bool> {
    let mut a = png::Decoder::new(Cursor::new(before)).read_info().ok()?;
    let mut b = png::Decoder::new(Cursor::new(after)).read_info().ok()?;
    loop {
        match (a.next_interlaced_row().ok()?, b.next_interlaced_row().ok()?) {
            (Some(row_a), Some(row_b)) if row_a.data() == row_b.data() => {}
            (None, None) => {
                a.finish().ok()?;
                b.finish().ok()?;
                return Some(true);
            }
            _ => return Some(false),
        }
    }
}
