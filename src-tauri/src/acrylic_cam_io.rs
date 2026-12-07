use base64::Engine;
use std::path::Path;

const MAX_CAM_READ_BYTES: u64 = 64 * 1024 * 1024;
const MAX_CAM_WRITE_BYTES: usize = 128 * 1024 * 1024;

fn has_allowed_extension(path: &Path, allowed: &[&str]) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.to_ascii_lowercase())
        .is_some_and(|ext| allowed.contains(&ext.as_str()))
}

#[tauri::command]
pub async fn save_acrylic_cam_file(path: String, bytes_base64: String) -> Result<String, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("保存路径不能为空".to_string());
    }
    let target = Path::new(trimmed);
    if !has_allowed_extension(target, &["nc", "zip", "json", "txt", "gcode", "tap"]) {
        return Err("不支持的导出文件类型，仅支持 .nc / .zip / .json / .txt / .gcode / .tap".to_string());
    }

    let bytes = base64::engine::general_purpose::STANDARD
        .decode(bytes_base64.as_bytes())
        .map_err(|e| format!("导出文件内容编码无效：{e}"))?;
    if bytes.len() > MAX_CAM_WRITE_BYTES {
        return Err("导出文件过大（上限 128 MB）".to_string());
    }

    if let Some(parent) = target.parent() {
        if !parent.as_os_str().is_empty() {
            tokio::fs::create_dir_all(parent)
                .await
                .map_err(|e| format!("创建导出目录失败：{e}"))?;
        }
    }

    tokio::fs::write(target, &bytes)
        .await
        .map_err(|e| format!("写入文件失败：{e}"))?;

    Ok(target.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn read_acrylic_cam_file(path: String) -> Result<String, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("文件路径不能为空".to_string());
    }
    let target = Path::new(trimmed);
    if !has_allowed_extension(target, &["dxf", "nc", "tap", "gcode", "txt", "json"]) {
        return Err("不支持的文件格式，仅支持 .dxf / .nc / .tap / .gcode / .txt / .json".to_string());
    }

    let meta = tokio::fs::metadata(target)
        .await
        .map_err(|e| format!("无法访问文件：{e}"))?;
    if meta.len() > MAX_CAM_READ_BYTES {
        return Err("文件过大（上限 64 MB）".to_string());
    }

    let bytes = tokio::fs::read(target)
        .await
        .map_err(|e| format!("读取文件失败：{e}"))?;

    match String::from_utf8(bytes) {
        Ok(text) => Ok(text),
        Err(err) => Ok(String::from_utf8_lossy(err.as_bytes()).into_owned()),
    }
}
