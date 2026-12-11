use std::{
    collections::HashMap,
    fs,
    io::{Cursor, Read, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard},
};

use base64::{engine::general_purpose::STANDARD, Engine as _};
use editor_artwork_sdk::{
    generate_white_ink, prepare_png, process_geometry, ArtworkFormat, Compression, Converter,
    GeometryParams, Hole, HoleKind, PreparedPng, WhiteInkParams,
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
    sources: HashMap<u32, Entry>,
}

struct Entry {
    source: Arc<Source>,
    output: Option<Arc<Output>>,
}

struct Source {
    original_path: PathBuf,
    files: tempfile::TempDir,
}

struct Output {
    revision: u32,
    files: tempfile::TempDir,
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
    white_ink: bool,
    white_ink_contract: bool,
    white_ink_contract_mm: f64,
    white_ink_opacity: f64,
    mask_revision: Option<u32>,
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
    revision: u32,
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
const PREVIEW_EDGE: u32 = 960;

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
            .join("vendor/editor-artwork-sdk-0.1.0-windows-x64/desktop-artwork-sdk/runtime/editor-artwork-converter")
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
        let cache = state.cache.take();
        drop(state);
        drop(sources);
        drop(cache);
    };
}

fn as_png_data_url(bytes: &[u8]) -> String {
    let mut url = String::from("data:image/png;base64,");
    STANDARD.encode_string(bytes, &mut url);
    url
}

fn preview_png(bytes: &[u8], edge: u32) -> Result<String, String> {
    let mut reader = ImageReader::with_format(Cursor::new(bytes), ImageFormat::Png);
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(12_000);
    limits.max_image_height = Some(12_000);
    limits.max_alloc = Some(384 * 1024 * 1024);
    reader.limits(limits);
    let image = reader
        .decode()
        .map_err(|error| format!("生成图稿预览失败：{error}"))?;
    let thumbnail = if image.width().max(image.height()) > edge {
        image.thumbnail(edge, edge)
    } else {
        image
    };
    let mut png = Cursor::new(Vec::new());
    thumbnail
        .write_to(&mut png, ImageFormat::Png)
        .map_err(|error| error.to_string())?;
    Ok(as_png_data_url(png.get_ref()))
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
        revision: 0,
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

fn source_entry(state: &WorkspaceState, revision: u32) -> Result<&Entry, String> {
    state
        .sources
        .get(&revision)
        .ok_or_else(|| "图稿已移除，请重新导入".into())
}

fn prepared_source(converter: &Converter, source: &Source) -> Result<PreparedPng, String> {
    converter
        .normalize_path(source.files.path().join("artwork.png"))
        .map(|png| prepare_png(png, Compression::Disabled))
        .map_err(|error| error.to_string())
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
        let png = prepare_png(normalized, Compression::Lossless);
        let (width_px, height_px) = png.dimensions();
        let thumbnail_data_url = preview_png(png.bytes(), 96)?;
        let compressed = png.was_compressed();
        let workspace = app.state::<Workspace>();
        let files = workspace_files(&workspace)?;
        fs::write(files.path().join("artwork.png"), png.bytes())
            .map_err(|error| error.to_string())?;
        drop(png);
        let mut state = lock_workspace(&workspace)?;
        if state.closing {
            return Err("图稿工作区正在关闭".into());
        }
        state.revision = state.revision.wrapping_add(1);
        let revision = state.revision;
        state.sources.insert(
            revision,
            Entry {
                source: Arc::new(Source {
                    original_path,
                    files,
                }),
                output: None,
            },
        );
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
            source_entry(&state, revision)?.source.clone()
        };
        let bytes =
            fs::read(source.files.path().join("artwork.png")).map_err(|error| error.to_string())?;
        preview_png(&bytes, PREVIEW_EDGE)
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

#[tauri::command]
pub async fn process_order_artwork(
    app: AppHandle,
    source_revision: u32,
    options: EditOptions,
) -> Result<ProcessedArtwork, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let workspace = app.state::<Workspace>();
        let (source, mask) = {
            let state = lock_workspace(&workspace)?;
            let source = source_entry(&state, source_revision)?.source.clone();
            let mask = options
                .mask_revision
                .filter(|_| options.white_ink)
                .map(|id| source_entry(&state, id).map(|entry| entry.source.clone()))
                .transpose()?;
            (source, mask)
        };
        let kind = match options.mode {
            ProcessMode::Outline => None,
            ProcessMode::RoundHole => Some(HoleKind::Round),
            ProcessMode::Standee => Some(HoleKind::Standee),
        };
        let holes = options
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
            .collect();
        let params = GeometryParams {
            mode: match options.mode {
                ProcessMode::Outline => "outline",
                ProcessMode::RoundHole => "outline_and_holes",
                ProcessMode::Standee => "outline_and_standee",
            }
            .into(),
            outline_shape: options.outline_shape,
            width_mm: Some(options.width_mm),
            height_mm: Some(options.height_mm),
            target_width_mm: options.target_width_mm,
            target_height_mm: options.target_height_mm,
            image_offset_x_mm: options.image_offset_x_mm,
            image_offset_y_mm: options.image_offset_y_mm,
            outline_offset_mm: Some(options.outline_offset_mm),
            alpha_threshold: Some(options.alpha_threshold),
            tool_diameter_mm: Some(options.tool_diameter_mm),
            smoothing_mm: Some(options.smoothing_mm),
            stroke_width_mm: Some(options.stroke_width_mm),
            stroke_color: Some(options.stroke_color),
            tinplate_cut_offset_mm: Some(options.tinplate_cut_offset_mm),
            tinplate_bleed_offset_mm: Some(options.tinplate_bleed_offset_mm),
            hole_diameter_mm: Some(options.hole_diameter_mm),
            hole_outer_diameter_mm: if matches!(options.mode, ProcessMode::RoundHole) {
                options.hole_outer_diameter_mm
            } else {
                None
            },
            hole_edge_clearance_mm: Some(options.hole_edge_clearance_mm),
            standee_width_mm: Some(options.standee_width_mm),
            standee_height_mm: Some(options.standee_height_mm),
            standee_step_height_mm: Some(options.standee_step_height_mm),
            holes,
            ..GeometryParams::default()
        };
        let converter = converter(&app)?;
        let png = prepared_source(&converter, &source)?;
        let geometry =
            process_geometry(&png, &params).map_err(|error| format!("生成切割线失败：{error}"))?;
        let mask = mask
            .as_deref()
            .map(|mask| prepared_source(&converter, mask))
            .transpose()?;
        let white_ink = generate_white_ink(
            &png,
            mask.as_ref(),
            geometry.artwork,
            &WhiteInkParams {
                enabled: options.white_ink,
                contract: options.white_ink_contract,
                contract_mm: options.white_ink_contract_mm,
                export_opacity: options.white_ink_opacity,
            },
        )
        .map_err(|error| format!("生成白墨失败：{error}"))?;
        let files = workspace_files(&workspace)?;
        fs::write(files.path().join("cutline.svg"), &geometry.svg)
            .map_err(|error| error.to_string())?;
        let white_ink_data_url = white_ink
            .as_ref()
            .map(|ink| {
                fs::write(files.path().join("white-ink.png"), &ink.base_png)
                    .map_err(|error| error.to_string())?;
                if options.white_ink_contract && options.white_ink_contract_mm > 0.0 {
                    fs::write(
                        files.path().join("white-ink-contracted.png"),
                        ink.contracted_png(),
                    )
                    .map_err(|error| error.to_string())?;
                }
                preview_png(ink.contracted_png(), PREVIEW_EDGE)
            })
            .transpose()?;
        let mut preview = svg_preview(&geometry.svg, white_ink_data_url)?;
        let old = {
            let mut state = lock_workspace(&workspace)?;
            state.revision = state.revision.wrapping_add(1);
            preview.revision = state.revision;
            state
                .sources
                .get_mut(&source_revision)
                .ok_or("图稿已移除")?
                .output
                .replace(Arc::new(Output {
                    revision: preview.revision,
                    files,
                }))
        };
        drop(old);
        Ok(preview)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn export_order_artwork(
    app: AppHandle,
    source_revision: u32,
    revision: u32,
    kind: ExportKind,
    path: String,
    background: Option<Background>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let workspace = app.state::<Workspace>();
        let target = Path::new(&path);
        let canonical_target = fs::canonicalize(target).ok();
        let (source, output, background_image) = {
            let state = lock_workspace(&workspace)?;
            if !target.is_absolute()
                || canonical_target.as_ref().is_some_and(|target| {
                    state
                        .sources
                        .values()
                        .any(|entry| entry.source.original_path == *target)
                })
            {
                return Err("请选择与原文件不同的保存路径".into());
            }
            let entry = source_entry(&state, source_revision)?;
            let image = background
                .as_ref()
                .and_then(|bg| bg.image_revision)
                .map(|id| source_entry(&state, id).map(|entry| entry.source.clone()))
                .transpose()?;
            (entry.source.clone(), entry.output.clone(), image)
        };
        let (file, ext) = match kind {
            ExportKind::Artwork if revision == source_revision => {
                (source.files.path().join("artwork.png"), "png")
            }
            ExportKind::Artwork => return Err("图稿已变更".into()),
            _ => {
                let output = output
                    .as_ref()
                    .filter(|output| output.revision == revision)
                    .ok_or("加工预览已变更，请重新生成")?;
                let dir = output.files.path();
                match kind {
                    ExportKind::Cutline => (dir.join("cutline.svg"), "svg"),
                    ExportKind::WhiteInkBase => (dir.join("white-ink.png"), "png"),
                    ExportKind::WhiteInkContracted => {
                        let contracted = dir.join("white-ink-contracted.png");
                        (
                            if contracted.is_file() {
                                contracted
                            } else {
                                dir.join("white-ink.png")
                            },
                            "png",
                        )
                    }
                    ExportKind::Artwork => unreachable!(),
                }
            }
        };
        if !target
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|value| value.eq_ignore_ascii_case(ext))
        {
            return Err(format!("保存路径应以 .{ext} 结尾"));
        }
        let parent = target.parent().ok_or_else(|| "保存路径无效".to_string())?;
        let mut temporary =
            tempfile::NamedTempFile::new_in(parent).map_err(|error| error.to_string())?;
        if let (ExportKind::Cutline, Some(background)) = (
            kind,
            background.filter(|background| !matches!(background.mode, BackgroundMode::None)),
        ) {
            let svg = fs::read_to_string(&file).map_err(|error| error.to_string())?;
            let composed = superimpose_background(svg, background, background_image.as_deref())?;
            temporary
                .write_all(composed.as_bytes())
                .map_err(|error| error.to_string())?;
        } else {
            let mut input =
                fs::File::open(&file).map_err(|error| format!("读取导出内容失败：{error}"))?;
            std::io::copy(&mut input, &mut temporary).map_err(|error| error.to_string())?;
        }
        temporary
            .persist(target)
            .map_err(|error| format!("保存图稿失败：{error}"))?;
        Ok(())
    })
    .await
    .map_err(|error| error.to_string())?
}

fn superimpose_background(
    mut svg: String,
    background: Background,
    image: Option<&Source>,
) -> Result<String, String> {
    if matches!(background.mode, BackgroundMode::None)
        || (matches!(background.mode, BackgroundMode::Image) && image.is_none())
    {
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
            format!("<image x=\"{x}\" y=\"{y}\" width=\"{w}\" height=\"{h}\" preserveAspectRatio=\"xMidYMid slice\" xlink:href=\"{href}\" transform=\"translate({moved_x} {moved_y}) rotate({rotation}) scale({scale}) translate({} {})\"/>", -cx, -cy)
        }
        _ => return Err("背景颜色无效".into()),
    };
    let index = svg
        .find("<image id=\"source_image\"")
        .ok_or("切割图缺少图稿图层")?;
    svg.insert_str(index, &format!("<defs>{defs}</defs><g id=\"order-image-background\" clip-path=\"url(#order-image-background-clip)\" opacity=\"{opacity}\">{layer}</g>\n"));
    Ok(svg)
}
