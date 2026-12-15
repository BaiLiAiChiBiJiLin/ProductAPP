use std::{
    collections::{HashMap, VecDeque},
    fs,
    io::{Cursor, Read, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard},
};

use base64::{engine::general_purpose::STANDARD, Engine as _};
use editor_artwork_sdk::{
    generate_white_ink, prepare_png, preview_geometry, process_geometry, ArtworkFormat,
    ArtworkOutlineCache, Compression, Converter, GeometryParams, Hole, HoleKind, PreparedPng,
    WhiteInkParams,
};
use image::{ImageFormat, ImageReader};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

#[derive(Default)]
pub struct Workspace(Mutex<WorkspaceState>);

#[derive(Default)]
struct WorkspaceState {
    revision: u32,
    cache: Option<tempfile::TempDir>,
    closing: bool,
    sources: HashMap<u32, Arc<Source>>,
    outline_caches: VecDeque<(u32, Arc<Mutex<ArtworkOutlineCache>>)>,
}

struct Source {
    original_path: PathBuf,
    files: tempfile::TempDir,
    dimensions: (u32, u32),
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportedArtwork {
    revision: u32,
    file_name: String,
    width_px: u32,
    height_px: u32,
    thumbnail_data_url: String,
    compressed: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditOptions {
    mode: ProcessMode,
    width_mm: f64,
    height_mm: f64,
    outline_offset_mm: f64,
    outline_shape: String,
    target_width_mm: Option<f64>,
    target_height_mm: Option<f64>,
    image_offset_x_mm: f64,
    image_offset_y_mm: f64,
    alpha_threshold: u8,
    tool_diameter_mm: f64,
    bridge_width_mm: Option<f64>,
    smoothing_mm: f64,
    stroke_width_mm: f64,
    stroke_color: String,
    tinplate_cut_offset_mm: f64,
    tinplate_bleed_offset_mm: f64,
    hole_diameter_mm: f64,
    hole_outer_diameter_mm: Option<f64>,
    hole_edge_clearance_mm: f64,
    standee_width_mm: f64,
    standee_height_mm: f64,
    standee_step_height_mm: f64,
    position: Option<Point>,
    #[serde(default)]
    holes: Vec<HoleInput>,
    #[serde(default)]
    custom_outline: Option<Vec<Vec<Vec<[f64; 2]>>>>,
    #[serde(default)]
    custom_outline_reference_size: Option<[f64; 2]>,
    white_ink: bool,
    white_ink_contract: bool,
    white_ink_contract_mm: f64,
    white_ink_opacity: f64,
    mask_revision: Option<u32>,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HoleInput {
    x: f64,
    y: f64,
    diameter_mm: f64,
    outer_diameter_mm: Option<f64>,
    edge_clearance_mm: f64,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
enum ProcessMode {
    Outline,
    RoundHole,
    Standee,
}

#[derive(Clone, Copy, Serialize, Deserialize)]
struct Point {
    x: f64,
    y: f64,
}

#[derive(Serialize)]
struct Stroke {
    path: String,
    color: String,
    width: f64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessedArtwork {
    view_box: [f64; 4],
    placement: [f64; 4],
    artwork_clip: String,
    base_outline: String,
    base_clip: String,
    base_geometry: Vec<Vec<Vec<[f64; 2]>>>,
    strokes: Vec<Stroke>,
    holes: Vec<Point>,
    white_ink_data_url: Option<String>,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ExportKind {
    Artwork,
    Cutline,
    WhiteInkBase,
    WhiteInkContracted,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Background {
    mode: BackgroundMode,
    color: String,
    end_color: String,
    angle: f64,
    x: f64,
    y: f64,
    scale: f64,
    rotation: f64,
    opacity: f64,
    image_revision: Option<u32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum BackgroundMode {
    None,
    Solid,
    Gradient,
    Image,
}

const CONVERTER: &str = "editor-artwork-converter.exe";
const PREVIEW_EDGE: u32 = 1280;

pub fn standalone_requested() -> bool {
    std::env::args_os().any(|arg| arg == "--image-edit")
}

fn converter(app: &AppHandle) -> Result<Converter, String> {
    if !cfg!(all(windows, target_arch = "x86_64")) {
        return Err("当前图稿转换器支持 Windows x64 桌面版".into());
    }
    #[cfg(debug_assertions)]
    {
        let executable = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("vendor/editor-artwork-sdk-0.1.1-windows-x64/desktop-artwork-sdk/runtime/editor-artwork-converter")
            .join(CONVERTER);
        if executable.is_file() {
            return Ok(Converter::new(executable));
        }
    }
    let executable = app
        .path()
        .resource_dir()
        .map_err(|error| error.to_string())?
        .join("order-image-editor/converter")
        .join(CONVERTER);
    if !executable.is_file() {
        return Err("图稿转换器缺失，请检查 PrintFlow 安装包".into());
    }
    Ok(Converter::new(executable))
}

fn lock_workspace(workspace: &Workspace) -> Result<MutexGuard<'_, WorkspaceState>, String> {
    workspace.0.lock().map_err(|_| "图稿工作区暂不可用".into())
}

fn workspace_files(workspace: &Workspace) -> Result<tempfile::TempDir, String> {
    let mut state = lock_workspace(workspace)?;
    if state.closing {
        return Err("图稿工作区正在关闭".into());
    }
    if state.cache.is_none() {
        state.cache = Some(
            tempfile::Builder::new()
                .prefix("printflow-order-artwork-")
                .tempdir()
                .map_err(|error| error.to_string())?,
        );
    }
    let root = state.cache.as_ref().ok_or("无法创建图稿工作区")?.path();
    tempfile::tempdir_in(root).map_err(|error| error.to_string())
}

pub fn close_workspace(app: &AppHandle) {
    let workspace = app.state::<Workspace>();
    if let Ok(mut state) = workspace.0.lock() {
        state.closing = true;
        let sources = std::mem::take(&mut state.sources);
        let outlines = std::mem::take(&mut state.outline_caches);
        let cache = state.cache.take();
        drop(state);
        drop(sources);
        drop(outlines);
        drop(cache);
    };
}

fn as_png_data_url(bytes: &[u8]) -> String {
    let mut url = String::from("data:image/png;base64,");
    STANDARD.encode_string(bytes, &mut url);
    url
}

fn build_previews(bytes: &[u8]) -> Result<(Vec<u8>, String), String> {
    let mut reader = ImageReader::with_format(Cursor::new(bytes), ImageFormat::Png);
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(12_000);
    limits.max_image_height = Some(12_000);
    limits.max_alloc = Some(384 * 1024 * 1024);
    reader.limits(limits);
    let image = reader
        .decode()
        .map_err(|error| format!("生成图稿预览失败：{error}"))?;
    let preview = if image.width().max(image.height()) > PREVIEW_EDGE {
        image.thumbnail(PREVIEW_EDGE, PREVIEW_EDGE)
    } else {
        image
    };
    let mut png = Cursor::new(Vec::new());
    preview.write_to(&mut png, ImageFormat::Png).map_err(|e| e.to_string())?;
    let mut icon = Cursor::new(Vec::new());
    preview.thumbnail(128, 128).write_to(&mut icon, ImageFormat::Png).map_err(|e| e.to_string())?;
    Ok((png.into_inner(), as_png_data_url(icon.get_ref())))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preview_preserves_aspect_ratio_and_original_pixels_for_export() {
        let mut bytes = Cursor::new(Vec::new());
        image::DynamicImage::new_rgba8(1600, 800)
            .write_to(&mut bytes, ImageFormat::Png)
            .unwrap();
        let (preview, icon) = build_previews(bytes.get_ref()).unwrap();
        assert!(icon.starts_with("data:image/png;base64,"));
        let source = Source {
            original_path: PathBuf::from("test.png"),
            files: tempfile::tempdir().unwrap(),
            dimensions: (1600, 800),
        };
        fs::write(source.files.path().join("preview.png"), preview).unwrap();
        fs::write(source.files.path().join("artwork.png"), bytes.get_ref()).unwrap();
        let converter = Converter::new("unused-for-png");
        let small = prepared_source(&converter, &source, true).unwrap();
        let original = prepared_source(&converter, &source, false).unwrap();
        assert_eq!(small.dimensions(), (1280, 640));
        assert_eq!(original.dimensions(), (1600, 800));
        assert_eq!(original.bytes(), bytes.get_ref().as_slice());
    }

    #[test]
    fn original_trace_keeps_a_thin_component_lost_in_the_canvas_bitmap() {
        let mut image = image::RgbaImage::new(2560, 1280);
        let opaque = image::Rgba([0, 0, 0, 255]);
        for y in 200..400 {
            for x in 200..400 {
                image.put_pixel(x, y, opaque);
            }
        }
        for y in 200..300 {
            image.put_pixel(800, y, opaque);
        }
        let mut original = Cursor::new(Vec::new());
        image::DynamicImage::ImageRgba8(image).write_to(&mut original, ImageFormat::Png).unwrap();
        let (canvas, _) = build_previews(original.get_ref()).unwrap();
        let converter = Converter::new("unused-for-png");
        let prepare = |bytes| converter.normalize(bytes, ArtworkFormat::Png)
            .map(|png| prepare_png(png, Compression::Disabled));
        let params = GeometryParams {
            mode: "outline".into(),
            outline_shape: "customize".into(),
            width_mm: Some(256.0),
            height_mm: Some(128.0),
            alpha_threshold: Some(200),
            outline_offset_mm: Some(0.0),
            bridge_width_mm: Some(0.0),
            tool_diameter_mm: Some(0.0),
            ..GeometryParams::default()
        };
        let (original_svg, _) = ArtworkOutlineCache::default().preview((2560, 1280), &params, || {
            prepare(original.into_inner())
        }).unwrap();
        let (canvas_svg, _) = preview_geometry(&prepare(canvas).unwrap(), &params).unwrap();
        assert_eq!(svg_preview(&original_svg, None).unwrap().base_geometry.len(), 2);
        assert_eq!(svg_preview(&canvas_svg, None).unwrap().base_geometry.len(), 1);
    }
}

fn svg_preview(svg: &str, white_ink_data_url: Option<String>) -> Result<ProcessedArtwork, String> {
    let doc = roxmltree::Document::parse(svg).map_err(|error| error.to_string())?;
    let root = doc.root_element();
    let by_id = |id| {
        root.descendants()
            .find(|node| node.attribute("id") == Some(id))
    };
    let view_box = root
        .attribute("viewBox")
        .unwrap_or_default()
        .split_ascii_whitespace()
        .map(str::parse::<f64>)
        .collect::<Result<Vec<_>, _>>()
        .ok()
        .and_then(|values| values.try_into().ok())
        .ok_or("切割线视图尺寸无效")?;
    let artwork = by_id("source_image").ok_or("切割图缺少图稿位置")?;
    let position = |key| {
        artwork
            .attribute(key)
            .and_then(|value| value.parse().ok())
            .unwrap_or_default()
    };
    let strokes = ["tinplate-bleed", "cutline", "tinplate-display"]
        .into_iter()
        .filter_map(|id| by_id(id))
        .filter_map(|node| {
            Some(Stroke {
                path: node.attribute("d")?.to_owned(),
                color: node.attribute("stroke")?.to_owned(),
                width: node.attribute("stroke-width")?.parse().ok()?,
            })
        })
        .collect();
    let artwork_clip = by_id("artwork-clip")
        .and_then(|node| node.first_element_child())
        .and_then(|node| node.attribute("d"))
        .unwrap_or_default()
        .to_owned();
    let holes = by_id("hole-positions")
        .and_then(|node| node.text())
        .map(serde_json::from_str)
        .transpose()
        .map_err(|error| error.to_string())?
        .unwrap_or_default();
    let base_geometry = by_id("base-geometry")
        .and_then(|node| node.text())
        .map(serde_json::from_str)
        .transpose()
        .map_err(|error| error.to_string())?
        .unwrap_or_default();
    let base_path = |id| {
        by_id(id)
            .and_then(|node| node.attribute("d"))
            .unwrap_or_default()
            .to_owned()
    };
    Ok(ProcessedArtwork {
        view_box,
        placement: [
            position("x"),
            position("y"),
            position("width"),
            position("height"),
        ],
        artwork_clip,
        base_outline: base_path("base-outline"),
        base_clip: base_path("base-image-clip"),
        base_geometry,
        strokes,
        holes,
        white_ink_data_url,
    })
}

fn source_entry(state: &WorkspaceState, revision: u32) -> Result<&Arc<Source>, String> {
    state
        .sources
        .get(&revision)
        .ok_or_else(|| "图稿已移除，请重新导入".into())
}

fn prepared_source(
    converter: &Converter,
    source: &Source,
    preview: bool,
) -> Result<PreparedPng, editor_artwork_sdk::ArtworkError> {
    converter
        .normalize_path(source.files.path().join(if preview { "preview.png" } else { "artwork.png" }))
        .map(|png| prepare_png(png, Compression::Disabled))
}

#[tauri::command]
pub async fn import_order_artwork(app: AppHandle, path: String) -> Result<ImportedArtwork, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let path = PathBuf::from(path);
        let format = ArtworkFormat::from_path(&path).map_err(|error| error.to_string())?;
        let original_path =
            fs::canonicalize(&path).map_err(|error| format!("打不开图稿：{error}"))?;
        let file = fs::File::open(&original_path).map_err(|error| error.to_string())?;
        let mut bytes = Vec::new();
        std::io::Read::take(file, editor_artwork_sdk::MAX_INPUT_BYTES as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(|error| error.to_string())?;
        let normalized = converter(&app)?
            .normalize(bytes, format)
            .map_err(|error| format!("导入图稿失败：{error}"))?;
        let png = prepare_png(normalized, Compression::Disabled);
        let (width_px, height_px) = png.dimensions();
        let (preview, thumbnail_data_url) = build_previews(png.bytes())?;
        let compressed = png.was_compressed();
        let workspace = app.state::<Workspace>();
        let files = workspace_files(&workspace)?;
        fs::write(files.path().join("artwork.png"), png.bytes())
            .map_err(|error| error.to_string())?;
        fs::write(files.path().join("preview.png"), preview).map_err(|e| e.to_string())?;
        drop(png);
        let mut state = lock_workspace(&workspace)?;
        if state.closing {
            return Err("图稿工作区正在关闭".into());
        }
        state.revision = state.revision.wrapping_add(1);
        let revision = state.revision;
        state.sources.insert(revision, Arc::new(Source {
            original_path,
            files,
            dimensions: (width_px, height_px),
        }));
        Ok(ImportedArtwork {
            revision,
            file_name: path
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned(),
            width_px,
            height_px,
            thumbnail_data_url,
            compressed,
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn load_order_artwork_preview(app: AppHandle, revision: u32) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let workspace = app.state::<Workspace>();
        let source = {
            let state = lock_workspace(&workspace)?;
            source_entry(&state, revision)?.clone()
        };
        let bytes =
            fs::read(source.files.path().join("preview.png")).map_err(|error| error.to_string())?;
        Ok(as_png_data_url(&bytes))
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn remove_order_artworks(app: AppHandle, revisions: Vec<u32>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let workspace = app.state::<Workspace>();
        let removed = {
            let mut state = lock_workspace(&workspace)?;
            state.outline_caches.retain(|(id, _)| !revisions.contains(id));
            revisions
                .into_iter()
                .filter_map(|revision| state.sources.remove(&revision))
                .collect::<Vec<_>>()
        };
        drop(removed);
        Ok(())
    })
    .await
    .map_err(|error| error.to_string())?
}

fn geometry_params(options: &EditOptions) -> GeometryParams {
    let kind = match options.mode {
        ProcessMode::Outline => None,
        ProcessMode::RoundHole => Some(HoleKind::Round),
        ProcessMode::Standee => Some(HoleKind::Standee),
    };
    let use_multi_holes = matches!(options.mode, ProcessMode::RoundHole) && !options.holes.is_empty();
    let holes: Vec<Hole> = if use_multi_holes {
        options
            .holes
            .iter()
            .map(|hole| {
                let edge_clearance_mm = hole
                    .outer_diameter_mm
                    .map(|outer| (outer - hole.diameter_mm) / 2.0)
                    .unwrap_or(hole.edge_clearance_mm);
                Hole {
                    kind: HoleKind::Round,
                    x: hole.x,
                    y: hole.y,
                    diameter_mm: hole.diameter_mm,
                    width_mm: 0.0,
                    height_mm: 0.0,
                    step_height_mm: options.standee_step_height_mm,
                    edge_clearance_mm,
                }
            })
            .collect()
    } else {
        options
            .position
            .zip(kind)
            .map(|(point, kind)| Hole {
                kind,
                x: point.x,
                y: point.y,
                diameter_mm: options.hole_diameter_mm,
                width_mm: options.standee_width_mm,
                height_mm: options.standee_height_mm,
                step_height_mm: options.standee_step_height_mm,
                edge_clearance_mm: options.hole_edge_clearance_mm,
            })
            .into_iter()
            .collect()
    };
    GeometryParams {
        mode: match options.mode {
            ProcessMode::Outline => "outline",
            ProcessMode::RoundHole => "outline_and_holes",
            ProcessMode::Standee => "outline_and_standee",
        }
        .into(),
        outline_shape: options.outline_shape.clone(),
        width_mm: Some(options.width_mm),
        height_mm: Some(options.height_mm),
        target_width_mm: options.target_width_mm,
        target_height_mm: options.target_height_mm,
        image_offset_x_mm: options.image_offset_x_mm,
        image_offset_y_mm: options.image_offset_y_mm,
        outline_offset_mm: Some(options.outline_offset_mm),
        alpha_threshold: Some(options.alpha_threshold),
        tool_diameter_mm: Some(options.tool_diameter_mm),
        bridge_width_mm: options.bridge_width_mm,
        smoothing_mm: Some(options.smoothing_mm),
        stroke_width_mm: Some(options.stroke_width_mm),
        stroke_color: Some(options.stroke_color.clone()),
        tinplate_cut_offset_mm: Some(options.tinplate_cut_offset_mm),
        tinplate_bleed_offset_mm: Some(options.tinplate_bleed_offset_mm),
        hole_diameter_mm: Some(options.hole_diameter_mm),
        hole_outer_diameter_mm: if matches!(options.mode, ProcessMode::RoundHole) && !use_multi_holes {
            options.hole_outer_diameter_mm
        } else {
            None
        },
        hole_edge_clearance_mm: Some(options.hole_edge_clearance_mm),
        standee_width_mm: Some(options.standee_width_mm),
        standee_height_mm: Some(options.standee_height_mm),
        standee_step_height_mm: Some(options.standee_step_height_mm),
        holes,
        custom_outline: options.custom_outline.clone(),
        custom_outline_reference_size: options.custom_outline_reference_size,
        ..GeometryParams::default()
    }
}

fn white_ink(
    app: &AppHandle,
    png: &PreparedPng,
    placement: editor_artwork_sdk::ArtworkPlacement,
    options: &EditOptions,
    preview: bool,
) -> Result<editor_artwork_sdk::WhiteInkMasks, String> {
    let mask = if let Some(id) = options.mask_revision {
        let workspace = app.state::<Workspace>();
        let source = source_entry(&*lock_workspace(&workspace)?, id)?.clone();
        Some(prepared_source(&converter(app)?, &source, preview).map_err(|error| error.to_string())?)
    } else {
        None
    };
    generate_white_ink(png, mask.as_ref(), placement, &WhiteInkParams {
        enabled: options.white_ink,
        contract: options.white_ink_contract,
        contract_mm: options.white_ink_contract_mm,
        export_opacity: options.white_ink_opacity,
    })
    .map_err(|error| format!("生成白墨失败：{error}"))?
    .ok_or_else(|| "请先开启白墨".into())
}

#[tauri::command]
pub async fn process_order_artwork(
    app: AppHandle,
    source_revision: u32,
    options: EditOptions,
) -> Result<ProcessedArtwork, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let workspace = app.state::<Workspace>();
        let (source, outline_cache) = {
            let mut state = lock_workspace(&workspace)?;
            let source = source_entry(&state, source_revision)?.clone();
            let recent = state.outline_caches.iter().position(|(id, _)| *id == source_revision);
            let (_, outline_cache) = recent
                .and_then(|index| state.outline_caches.remove(index))
                .unwrap_or_else(|| (source_revision, Arc::default()));
            state.outline_caches.push_back((source_revision, Arc::clone(&outline_cache)));
            if state.outline_caches.len() > 4 {
                state.outline_caches.pop_front();
            }
            (source, outline_cache)
        };
        let converter = converter(&app)?;
        let (template, placement) = outline_cache
            .lock()
            .map_err(|_| "巡边缓存暂不可用")?
            .preview(source.dimensions, &geometry_params(&options), || {
                prepared_source(&converter, &source, false)
            })
            .map_err(|error| format!("生成巡边预览失败：{error}"))?;
        let ink = if options.white_ink {
            let png = prepared_source(&converter, &source, true).map_err(|error| error.to_string())?;
            let masks = white_ink(&app, &png, placement, &options, true)?;
            Some(as_png_data_url(masks.contracted_png()))
        } else {
            None
        };
        svg_preview(&template, ink)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn export_order_artwork(
    app: AppHandle,
    source_revision: u32,
    options: EditOptions,
    kind: ExportKind,
    path: String,
    background: Option<Background>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let workspace = app.state::<Workspace>();
        let target = Path::new(&path);
        let canonical_target = fs::canonicalize(target).ok();
        let (source, background_image) = {
            let state = lock_workspace(&workspace)?;
            if !target.is_absolute()
                || canonical_target.as_ref().is_some_and(|target| {
                    state.sources.values().any(|source| source.original_path == *target)
                })
            {
                return Err("请选择与原文件不同的保存路径".into());
            }
            let image = background.as_ref()
                .filter(|bg| matches!(bg.mode, BackgroundMode::Image))
                .and_then(|bg| bg.image_revision)
                .map(|id| source_entry(&state, id).cloned())
                .transpose()?;
            (source_entry(&state, source_revision)?.clone(), image)
        };
        let ext = if matches!(kind, ExportKind::Cutline) { "svg" } else { "png" };
        if !target.extension().and_then(|ext| ext.to_str()).is_some_and(|v| v.eq_ignore_ascii_case(ext)) {
            return Err(format!("保存路径应以 .{ext} 结尾"));
        }
        let parent = target.parent().ok_or("保存路径无效")?;
        let mut temporary = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
        if matches!(kind, ExportKind::Artwork) {
            let mut input = fs::File::open(source.files.path().join("artwork.png")).map_err(|e| e.to_string())?;
            std::io::copy(&mut input, &mut temporary).map_err(|e| e.to_string())?;
        } else {
            // Always retrace from the full source. A batch can include never-previewed artwork.
            let png = prepared_source(&converter(&app)?, &source, false).map_err(|error| error.to_string())?;
            let params = geometry_params(&options);
            if matches!(kind, ExportKind::Cutline) {
                let geometry = process_geometry(&png, &params)
                    .map_err(|error| format!("原图巡边失败：{error}"))?;
                let svg = match background {
                    Some(bg) => superimpose_background(geometry.svg, bg, background_image.as_deref())?,
                    None => geometry.svg,
                };
                temporary.write_all(svg.as_bytes()).map_err(|e| e.to_string())?;
            } else {
                let (_, placement) = preview_geometry(&png, &params)
                    .map_err(|error| format!("计算白墨尺寸失败：{error}"))?;
                let masks = white_ink(&app, &png, placement, &options, false)?;
                let bytes = if matches!(kind, ExportKind::WhiteInkBase) {
                    masks.base_png.as_slice()
                } else {
                    masks.contracted_png()
                };
                temporary.write_all(bytes).map_err(|e| e.to_string())?;
            }
        }
        temporary.persist(target).map_err(|error| format!("保存图稿失败：{error}"))?;
        Ok(())
    })
    .await
    .map_err(|error| error.to_string())?
}

/// Use exactly the saved SVG representation, then let the normal importer
/// take ownership of its own copy before the temporary directory is dropped.
#[tauri::command]
pub async fn import_order_artwork_svg(
    app: AppHandle,
    source_revision: u32,
    options: EditOptions,
    background: Background,
    request_id: String,
) -> Result<Vec<crate::assets::Asset>, String> {
    let workspace = app.state::<Workspace>();
    let directory = workspace_files(&workspace)?;
    let path = {
        let state = lock_workspace(&workspace)?;
        let source = &source_entry(&state, source_revision)?.original_path;
        directory
            .path()
            .join(source.file_name().ok_or("图稿文件名无效")?)
            .with_extension("svg")
            .to_string_lossy()
            .into_owned()
    };
    export_order_artwork(
        app.clone(),
        source_revision,
        options,
        ExportKind::Cutline,
        path.clone(),
        Some(background),
    )
    .await?;
    crate::import_assets_from_path(app, path, "a".into(), "whole".into(), request_id, true).await
}

fn superimpose_background(
    mut svg: String,
    background: Background,
    image: Option<&Source>,
) -> Result<String, String> {
    if matches!(background.mode, BackgroundMode::None) {
        return Ok(svg);
    }
    let preview = svg_preview(&svg, None)?;
    let cutline = preview
        .strokes
        .get(if preview.strokes.len() > 1 { 1 } else { 0 })
        .ok_or("缺少用于裁切背景的轮廓")?;
    let [x, y, w, h] = preview.view_box;
    let Background {
        mode,
        color,
        end_color,
        angle,
        x: dx,
        y: dy,
        scale,
        rotation,
        opacity,
        ..
    } = background;
    let hex = |value: &str| {
        value.len() == 7
            && value.starts_with('#')
            && value.as_bytes()[1..].iter().all(u8::is_ascii_hexdigit)
    };
    if !(0.0..=1.0).contains(&opacity)
        || ![angle, dx, dy, scale, rotation]
            .into_iter()
            .all(f64::is_finite)
        || scale <= 0.0
    {
        return Err("背景参数无效".into());
    }
    let mut defs = format!("<clipPath id=\"order-image-background-clip\"><path d=\"{}\" clip-rule=\"evenodd\"/></clipPath>", cutline.path);
    let layer = match mode {
        BackgroundMode::Solid if hex(&color) => {
            format!("<rect x=\"{x}\" y=\"{y}\" width=\"{w}\" height=\"{h}\" fill=\"{color}\"/>")
        }
        BackgroundMode::Gradient if hex(&color) && hex(&end_color) => {
            let angle = angle - 180.0;
            defs.push_str(&format!("<linearGradient id=\"order-image-background-gradient\" x1=\"0\" y1=\"0\" x2=\"0\" y2=\"1\" gradientTransform=\"rotate({angle} .5 .5)\"><stop offset=\"0\" stop-color=\"{color}\"/><stop offset=\"1\" stop-color=\"{end_color}\"/></linearGradient>"));
            format!("<rect x=\"{x}\" y=\"{y}\" width=\"{w}\" height=\"{h}\" fill=\"url(#order-image-background-gradient)\"/>")
        }
        BackgroundMode::Image => {
            let source = image.ok_or("背景图片已移除")?;
            let bytes = fs::read(source.files.path().join("artwork.png"))
                .map_err(|error| error.to_string())?;
            let href = as_png_data_url(&bytes);
            let cx = x + w / 2.0;
            let cy = y + h / 2.0;
            let moved_x = cx + dx;
            let moved_y = cy + dy;
            format!("<image id=\"order-image-background-bitmap\" x=\"{x}\" y=\"{y}\" width=\"{w}\" height=\"{h}\" preserveAspectRatio=\"xMidYMid slice\" xlink:href=\"{href}\" transform=\"translate({moved_x} {moved_y}) rotate({rotation}) scale({scale}) translate({} {})\"/>", -cx, -cy)
        }
        _ => return Err("背景颜色无效".into()),
    };
    let index = svg
        .find("<image id=\"source_image\"")
        .ok_or("切割图缺少图稿图层")?;
    svg.insert_str(index, &format!("<defs>{defs}</defs><g id=\"order-image-background\" clip-path=\"url(#order-image-background-clip)\" opacity=\"{opacity}\">{layer}</g>\n"));
    Ok(svg)
}
