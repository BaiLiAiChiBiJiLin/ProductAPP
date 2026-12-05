use super::{
    config::Environment,
    store::{error, Result},
};
use mysql::prelude::Queryable;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeSet, HashMap},
    fs,
    io::Write,
    path::{Component, Path, PathBuf},
};

pub const FILE: &str = "printflow-file:";
pub const TEXT: &str = "printflow-review:";
pub fn hash(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn valid_id(id: &str) -> Result<()> {
    if id.len() != 64 || !id.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err("共享资源标识无效".into());
    }
    Ok(())
}
pub fn resolve(root: &Path, relative: &str) -> Result<PathBuf> {
    let path = Path::new(relative);
    if path.is_absolute()
        || path
            .components()
            .any(|c| !matches!(c, Component::Normal(_)))
    {
        return Err("共享资源路径无效".into());
    }
    Ok(root.join(path))
}
pub fn path(conn: &mut impl Queryable, env: &Environment, reference: &str) -> Result<PathBuf> {
    let id = reference
        .strip_prefix(FILE)
        .or_else(|| reference.strip_prefix(TEXT))
        .ok_or("不是共享资源引用")?;
    valid_id(id)?;
    let relative: String = conn
        .exec_first("SELECT relative_path FROM pf_resources WHERE hash=?", (id,))
        .map_err(error)?
        .ok_or("共享资源记录不存在")?;
    let path = resolve(&env.storage_root, &relative)?;
    // A junction/symlink must not redirect reads or cleanup outside the root.
    let root = read_with_retry(||fs::canonicalize(&env.storage_root),std::thread::sleep)
        .map_err(|error|format!("共享目录不可访问：{error}"))?;
    let actual = read_with_retry(||fs::canonicalize(&path),std::thread::sleep)?;
    if !actual.starts_with(root) {
        return Err("共享图片路径超出存储目录".into());
    }
    Ok(path)
}
pub fn read(conn: &mut impl Queryable, env: &Environment, reference: &str) -> Result<Vec<u8>> {
    let bytes = read_shared(&path(conn, env, reference)?)?;
    let id = reference
        .strip_prefix(FILE)
        .or_else(|| reference.strip_prefix(TEXT))
        .unwrap();
    if hash(&bytes) != id {
        return Err("共享图片校验失败，文件可能被外部修改".into());
    }
    Ok(bytes)
}

fn read_with_retry<T>(mut read: impl FnMut()->std::io::Result<T>, mut pause: impl FnMut(std::time::Duration)) -> Result<T> {
    for attempt in 0..3 {
        match read() {
            Ok(bytes)=>return Ok(bytes),
            Err(error)=>{
                let transient = matches!(error.kind(),std::io::ErrorKind::Interrupted|std::io::ErrorKind::WouldBlock|std::io::ErrorKind::TimedOut|std::io::ErrorKind::ConnectionReset|std::io::ErrorKind::ConnectionAborted|std::io::ErrorKind::NotConnected)
                    || matches!(error.raw_os_error(),Some(32|33|53|64|121|1231));
                if transient && attempt<2 { pause(std::time::Duration::from_millis(100*(attempt+1))); continue; }
                let code = error.raw_os_error().map_or_else(||"未知".into(),|code|code.to_string());
                log::warn!(target:"printflow::shared_io","operation=read os_code={code} kind={:?} attempts={}",error.kind(),attempt+1);
                let advice = if transient { "请在共享连接恢复或文件占用解除后重试保存" }
                    else if error.kind()==std::io::ErrorKind::PermissionDenied { "请检查共享目录的读取权限后重试保存" }
                    else if error.kind()==std::io::ErrorKind::OutOfMemory || matches!(error.raw_os_error(),Some(8|14|1450|1455)) { "请在内存恢复后重试保存审核记录" }
                    else { "请检查源文件和共享目录后重试保存" };
                return Err(format!("读取共享图片失败（{:?}，系统错误 {code}），{advice}",error.kind()));
            }
        }
    }
    unreachable!()
}
fn read_shared(path: &Path) -> Result<Vec<u8>> { read_with_retry(||fs::read(path),std::thread::sleep) }

/// Immutable shared resources were hash-verified when published. Attaching a
/// review needs a valid, readable resource and its own reference, not its bytes.
pub fn check_reference(conn: &mut impl Queryable, env: &Environment, reference: &str) -> Result<String> {
    let id = reference.strip_prefix(FILE).or_else(||reference.strip_prefix(TEXT)).ok_or("不是共享资源引用")?;
    valid_id(id)?;
    let expected: u64 = conn.exec_first("SELECT bytes FROM pf_resources WHERE hash=?",(id,)).map_err(error)?.ok_or("共享资源记录不存在")?;
    let source = path(conn,env,reference)?;
    let metadata = read_with_retry(||fs::metadata(&source),std::thread::sleep)?;
    if !metadata.is_file() || (expected>0 && metadata.len()!=expected) || metadata.len()==0 { return Err("共享图片大小不符，文件可能被外部修改".into()); }
    read_with_retry(||fs::File::open(&source),std::thread::sleep)?;
    Ok(id.to_owned())
}
pub fn put(
    conn: &mut impl Queryable,
    env: &Environment,
    folder: &str,
    bytes: &[u8],
    extension: &str,
) -> Result<String> {
    if bytes.is_empty() {
        return Err("不能保存空图片资源".into());
    }
    // Raw SVG artwork must keep an SVG extension even when first encountered
    // as a back/layer string; the content ID can later be used by a main asset.
    let extension = if bytes.windows(4).any(|w| w == b"<svg") {
        "svg"
    } else {
        extension
    };
    let id = hash(bytes);
    let existing: Option<String> = conn
        .exec_first(
            "SELECT relative_path FROM pf_resources WHERE hash=? FOR UPDATE",
            (&id,),
        )
        .map_err(error)?;
    if existing.is_some() {
        if read(conn, env, &format!("{FILE}{id}"))? != bytes {
            return Err("共享资源内容冲突".into());
        }
        return Ok(id);
    }
    if !extension.bytes().all(|c| c.is_ascii_alphanumeric()) {
        return Err("资源扩展名无效".into());
    }
    let relative = format!("{folder}/{id}.{extension}");
    let destination = resolve(&env.storage_root, &relative)?;
    fs::create_dir_all(destination.parent().unwrap())
        .map_err(|_| "无法创建共享批次目录，请检查共享文件夹权限")?;
    let root = fs::canonicalize(&env.storage_root).map_err(|_| "共享目录不可访问")?;
    if !fs::canonicalize(destination.parent().unwrap())
        .map_err(|_| "共享目录不可访问")?
        .starts_with(root)
    {
        return Err("共享目录超出配置范围".into());
    }
    let staging = destination.with_extension(format!(
        "pending-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
    ));
    let written = (|| -> Result<()> {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&staging)
            .map_err(|_| "无法写入共享图片")?;
        file.write_all(bytes)
            .and_then(|_| file.sync_all())
            .map_err(|_| "共享图片写入未完成")?;
        drop(file);
        if hash(&fs::read(&staging).map_err(|_| "共享图片校验读取失败")?) != id {
            return Err("共享图片写入校验失败".into());
        }
        if destination.exists() {
            if hash(&fs::read(&destination).map_err(|_| "共享图片不可读")?) != id {
                return Err("共享图片文件冲突".into());
            }
        } else {
            fs::rename(&staging, &destination).map_err(|_| "共享图片发布失败，请重试")?;
        }
        Ok(())
    })();
    let _ = fs::remove_file(&staging);
    written?;
    conn.exec_drop("INSERT INTO pf_resources(hash,relative_path,bytes) VALUES(?,?,?) ON DUPLICATE KEY UPDATE hash=VALUES(hash)",(&id,&relative,bytes.len() as u64)).map_err(error)?;
    Ok(id)
}
pub fn file(
    conn: &mut impl Queryable,
    env: &Environment,
    folder: &str,
    path: &str,
) -> Result<String> {
    if path.starts_with(FILE) {
        read(conn, env, path)?;
        return Ok(path.into());
    }
    let source = Path::new(path);
    let bytes = fs::read(source).map_err(|_| "需归档的图片或导出文件不存在")?;
    let extension = source.extension().and_then(|s| s.to_str()).unwrap_or("bin");
    Ok(format!(
        "{FILE}{}",
        put(conn, env, folder, &bytes, extension)?
    ))
}
pub fn externalize(
    conn: &mut impl Queryable,
    env: &Environment,
    folder: &str,
    value: &mut Value,
) -> Result<()> {
    match value {
        Value::String(s) if s.starts_with(crate::staged_artwork::PREFIX) => {
            let content = crate::staged_artwork::read(s)?;
            *s = format!(
                "{TEXT}{}",
                put(conn, env, folder, content.as_bytes(), "txt")?
            );
        }
        Value::String(s)
            if !s.starts_with(TEXT)
                && !s.starts_with(FILE)
                && (s.contains("<svg") || s.starts_with("data:image/") || s.len() > 64 * 1024) =>
        {
            *s = format!("{TEXT}{}", put(conn, env, folder, s.as_bytes(), "txt")?);
        }
        Value::Object(map) => {
            let is_layout_output = map
                .get("format")
                .and_then(Value::as_str)
                .is_some_and(|format| format == "layout");
            for (key, v) in map {
                if matches!(key.as_str(), "storagePath" | "filePath" | "output") {
                    if let Some(s) = v.as_str().filter(|s| !s.is_empty() && !s.starts_with(FILE)) {
                        if key == "output" && (is_layout_output || !Path::new(s).is_absolute()) {
                            continue;
                        }
                        *v = Value::String(file(conn, env, &format!("{folder}/files"), s)?);
                    }
                } else {
                    externalize(conn, env, folder, v)?;
                }
            }
        }
        Value::Array(values) => {
            for v in values {
                externalize(conn, env, folder, v)?;
            }
        }
        _ => {}
    }
    Ok(())
}
fn collect_refs(value: &Value, include_text: bool, out: &mut BTreeSet<String>) {
    match value {
        Value::String(s) => {
            if let Some(id) = s.strip_prefix(FILE) {
                out.insert(id.to_owned());
            } else if include_text {
                if let Some(id) = s.strip_prefix(TEXT) {
                    out.insert(id.to_owned());
                }
            }
        }
        Value::Object(map) => {
            for v in map.values() {
                collect_refs(v, include_text, out);
            }
        }
        Value::Array(values) => {
            for v in values {
                collect_refs(v, include_text, out);
            }
        }
        _ => {}
    }
}

fn batch_paths(conn: &mut impl Queryable, ids: &[String]) -> Result<HashMap<String, String>> {
    let mut result = HashMap::new();
    for chunk in ids.chunks(256) {
        for id in chunk {
            valid_id(id)?;
        }
        let query = format!(
            "SELECT hash,relative_path FROM pf_resources WHERE hash IN ({})",
            vec!["?"; chunk.len()].join(",")
        );
        let params =
            mysql::Params::Positional(chunk.iter().cloned().map(mysql::Value::from).collect());
        let rows: Vec<(String, String)> = conn.exec(query, params).map_err(error)?;
        result.extend(rows);
    }
    Ok(result)
}

pub fn hydrate(
    conn: &mut impl Queryable,
    env: &Environment,
    value: &mut Value,
    texts: bool,
) -> Result<()> {
    let _ = hydrate_tracking_files(conn, env, value, texts)?;
    Ok(())
}

/// Resolves all `FILE` (and optionally `TEXT` / snapshot) references using a
/// single batched `pf_resources` lookup, returning a map from each resolved
/// file path back to its canonical `pf-file:<hash>` reference so callers such
/// as `reviews::submit` can reuse untouched original artwork without re-reading
/// or re-uploading multi-megabyte SVGs over SMB.
pub fn hydrate_tracking_files(
    conn: &mut impl Queryable,
    env: &Environment,
    value: &mut Value,
    texts: bool,
) -> Result<HashMap<String, String>> {
    let mut ids = BTreeSet::new();
    collect_refs(value, texts, &mut ids);
    let id_list: Vec<String> = ids.into_iter().collect();
    let paths = if id_list.is_empty() {
        HashMap::new()
    } else {
        batch_paths(conn, &id_list)?
    };
    let mut canonical_root: Option<PathBuf> = None;
    let mut text_cache: HashMap<String, String> = HashMap::new();
    let mut tracked_files: HashMap<String, String> = HashMap::new();

    #[allow(clippy::too_many_arguments)]
    fn walk(
        conn: &mut impl Queryable,
        env: &Environment,
        value: &mut Value,
        texts: bool,
        paths: &HashMap<String, String>,
        canonical_root: &mut Option<PathBuf>,
        text_cache: &mut HashMap<String, String>,
        tracked_files: &mut HashMap<String, String>,
    ) -> Result<()> {
        match value {
            Value::String(s)
                if texts && s.starts_with(crate::artwork_source::SNAPSHOT_PREFIX) =>
            {
                let source = crate::artwork_source::snapshot(s)?;
                let record = super::reviews::get(conn, &source.id, false)?;
                let mut refs = BTreeSet::new();
                references(&record.value, &mut refs);
                if !refs.contains(&source.resource_id) {
                    return Err("资源不属于当前审核快照".into());
                }
                *s = String::from_utf8(read(conn, env, &format!("{TEXT}{}", source.resource_id))?)
                    .map_err(|_| "审核图片编码无效")?;
            }
            Value::String(s) if s.starts_with(FILE) => {
                let id = s.strip_prefix(FILE).unwrap();
                let relative = paths.get(id).ok_or("共享资源记录不存在")?;
                let resolved = resolve(&env.storage_root, relative)?
                    .to_string_lossy()
                    .into_owned();
                tracked_files.insert(resolved.clone(), s.clone());
                *s = resolved;
            }
            Value::String(s) if texts && s.starts_with(TEXT) => {
                let id = s.strip_prefix(TEXT).unwrap().to_owned();
                let content = if let Some(cached) = text_cache.get(&id) {
                    cached.clone()
                } else {
                    let relative = paths.get(&id).ok_or("共享资源记录不存在")?;
                    let file_path = resolve(&env.storage_root, relative)?;
                    let loaded =
                        read_manifest_text(&env.storage_root, canonical_root, &id, &file_path)?;
                    text_cache.insert(id, loaded.clone());
                    loaded
                };
                *s = content;
            }
            Value::Object(map) => {
                for v in map.values_mut() {
                    walk(
                        conn,
                        env,
                        v,
                        texts,
                        paths,
                        canonical_root,
                        text_cache,
                        tracked_files,
                    )?;
                }
            }
            Value::Array(values) => {
                for v in values {
                    walk(
                        conn,
                        env,
                        v,
                        texts,
                        paths,
                        canonical_root,
                        text_cache,
                        tracked_files,
                    )?;
                }
            }
            _ => {}
        }
        Ok(())
    }

    walk(
        conn,
        env,
        value,
        texts,
        &paths,
        &mut canonical_root,
        &mut text_cache,
        &mut tracked_files,
    )?;
    Ok(tracked_files)
}

/// Opening a batch resolves resource metadata in one lookup. Main storage
/// references stay opaque so both later artwork reads and saves use `read`,
/// including canonical paths and content checks. Ownership is checked by the
/// batch caller before reaching this function.
pub fn hydrate_manifest(
    conn: &mut impl Queryable,
    env: &Environment,
    value: &mut Value,
) -> Result<()> {
    let mut canonical_root = None;
    hydrate_manifest_with(
        value,
        &env.storage_root,
        |ids| {
            let mut result = HashMap::new();
            for ids in ids.chunks(256) {
                let query = format!(
                    "SELECT hash,relative_path FROM pf_resources WHERE hash IN ({})",
                    vec!["?"; ids.len()].join(",")
                );
                let params = mysql::Params::Positional(
                    ids.iter().cloned().map(mysql::Value::from).collect(),
                );
                let rows: Vec<(String, String)> = conn.exec(query, params).map_err(error)?;
                result.extend(rows);
            }
            Ok(result)
        },
        |id, path| read_manifest_text(&env.storage_root, &mut canonical_root, id, path),
    )
}

fn read_manifest_text(
    root: &Path,
    canonical_root: &mut Option<PathBuf>,
    id: &str,
    path: &Path,
) -> Result<String> {
    if canonical_root.is_none() {
        *canonical_root = Some(read_with_retry(||fs::canonicalize(root),std::thread::sleep)
            .map_err(|error|format!("共享目录不可访问：{error}"))?);
    }
    let actual = read_with_retry(||fs::canonicalize(path),std::thread::sleep)?;
    if !actual.starts_with(canonical_root.as_ref().unwrap()) {
        return Err("共享图片路径超出存储目录".into());
    }
    let bytes = read_shared(path)?;
    if hash(&bytes) != id {
        return Err("共享图片校验失败，文件可能被外部修改".into());
    }
    String::from_utf8(bytes).map_err(|_| "审核图片内容编码无效".into())
}

fn hydrate_manifest_with(
    value: &mut Value,
    root: &Path,
    mut lookup: impl FnMut(&[String]) -> Result<HashMap<String, String>>,
    mut read_text: impl FnMut(&str, &Path) -> Result<String>,
) -> Result<()> {
    let mut ids = BTreeSet::new();
    references(value, &mut ids);
    for id in &ids {
        valid_id(id)?;
    }
    if ids.is_empty() {
        return Ok(());
    }
    let ids: Vec<String> = ids.into_iter().collect();
    let paths = lookup(&ids)?;
    let mut text_cache = HashMap::new();
    fn walk(
        value: &mut Value,
        preserve_file_reference: bool,
        root: &Path,
        paths: &HashMap<String, String>,
        text_cache: &mut HashMap<String, String>,
        read_text: &mut impl FnMut(&str, &Path) -> Result<String>,
    ) -> Result<()> {
        match value {
            Value::String(reference)
                if reference.starts_with(FILE) || reference.starts_with(TEXT) =>
            {
                let is_text = reference.starts_with(TEXT);
                let id = reference
                    .strip_prefix(FILE)
                    .or_else(|| reference.strip_prefix(TEXT))
                    .unwrap()
                    .to_owned();
                let relative = paths.get(&id).ok_or("共享资源记录不存在")?;
                let path = resolve(root, relative)?;
                if !is_text && preserve_file_reference {
                    return Ok(());
                }
                *reference = if is_text {
                    if let Some(content) = text_cache.get(&id) {
                        content.clone()
                    } else {
                        let content = read_text(&id, &path)?;
                        text_cache.insert(id, content.clone());
                        content
                    }
                } else {
                    path.to_string_lossy().into_owned()
                };
            }
            Value::Object(map) => {
                for (key, value) in map {
                    walk(
                        value,
                        key == "storagePath",
                        root,
                        paths,
                        text_cache,
                        read_text,
                    )?;
                }
            }
            Value::Array(values) => {
                for value in values {
                    walk(value, false, root, paths, text_cache, read_text)?;
                }
            }
            _ => {}
        }
        Ok(())
    }
    walk(value, false, root, &paths, &mut text_cache, &mut read_text)
}

#[cfg(test)]
mod manifest_hydration_tests {
    use super::*;
    use serde_json::json;
    use std::cell::Cell;

    #[test]
    fn eighty_four_file_references_use_one_lookup_without_opening_artwork() {
        let mut value = json!({"assets": (0..84).map(|index| json!({"id":format!("asset-{index}"), "storagePath":format!("{FILE}{index:064x}")})).collect::<Vec<_>>()});
        let lookups = Cell::new(0);
        hydrate_manifest_with(
            &mut value,
            Path::new("C:/unavailable-share"),
            |ids| {
                lookups.set(lookups.get() + 1);
                Ok(ids
                    .iter()
                    .map(|id| (id.clone(), format!("batch/assets/{id}.svg")))
                    .collect())
            },
            |_, _| panic!("opening a manifest must not read original artwork"),
        )
        .unwrap();
        assert_eq!(lookups.get(), 1);
        assert_eq!(value["assets"].as_array().unwrap().len(), 84);
        // A metadata-only save must follow the same strict resources::read
        // branch as an artwork read, rather than trusting an unchecked path.
        assert_eq!(
            value["assets"][83]["storagePath"],
            format!("{FILE}{:064x}", 83)
        );
    }

    #[test]
    fn duplicate_text_resources_are_hydrated_once_and_keep_note_content() {
        let text = "data:image/png;base64,original-note";
        let id = hash(text.as_bytes());
        let mut value = json!({"assets":[{"noteImages":[{"src":format!("{TEXT}{id}")},{"src":format!("{TEXT}{id}")}],"attributeImages":{"note":format!("{TEXT}{id}")}}]});
        let reads = Cell::new(0);
        hydrate_manifest_with(
            &mut value,
            Path::new("C:/share"),
            |ids| {
                Ok(ids
                    .iter()
                    .map(|id| (id.clone(), "notes/note.txt".into()))
                    .collect())
            },
            |_, _| {
                reads.set(reads.get() + 1);
                Ok(text.into())
            },
        )
        .unwrap();
        assert_eq!(reads.get(), 1);
        assert_eq!(value["assets"][0]["noteImages"][1]["src"], text);
        assert_eq!(value["assets"][0]["attributeImages"]["note"], text);
    }

    #[test]
    fn manifest_still_rejects_invalid_identifiers_missing_rows_and_escaping_paths() {
        let root = Path::new("C:/share");
        let mut invalid = json!({"storagePath":format!("{FILE}invalid")});
        assert!(hydrate_manifest_with(
            &mut invalid,
            root,
            |_| panic!("invalid identifiers never reach SQL"),
            |_, _| panic!()
        )
        .is_err());
        let id = "a".repeat(64);
        for relative in [None, Some("../private.svg")] {
            let mut missing = json!({"storagePath":format!("{FILE}{id}")});
            assert!(hydrate_manifest_with(
                &mut missing,
                root,
                |_| Ok(relative
                    .map(|path| HashMap::from([(id.clone(), path.into())]))
                    .unwrap_or_default()),
                |_, _| panic!()
            )
            .is_err());
        }
    }

    #[test]
    fn text_attachments_keep_content_integrity_checks() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("note.txt");
        let original = "data:image/png;base64,original-note";
        fs::write(&path, original).unwrap();
        let id = hash(original.as_bytes());
        let mut canonical_root = None;
        assert_eq!(
            read_manifest_text(root.path(), &mut canonical_root, &id, &path).unwrap(),
            original
        );
        fs::write(&path, "modified attachment").unwrap();
        assert!(
            read_manifest_text(root.path(), &mut canonical_root, &id, &path)
                .unwrap_err()
                .contains("校验失败")
        );
    }
}
pub fn references(value: &Value, ids: &mut BTreeSet<String>) {
    match value {
        Value::String(s) => {
            if let Some(id) = s.strip_prefix(FILE).or_else(|| s.strip_prefix(TEXT)) {
                ids.insert(id.into());
            }
        }
        Value::Object(map) => {
            for v in map.values() {
                references(v, ids);
            }
        }
        Value::Array(values) => {
            for v in values {
                references(v, ids);
            }
        }
        _ => {}
    }
}
pub fn update_refs(conn: &mut impl Queryable, kind: &str, id: &str, value: &Value) -> Result<()> {
    let mut refs = BTreeSet::new();
    references(value, &mut refs);
    release_refs(conn, kind, id)?;
    if refs.is_empty() {
        return Ok(());
    }
    let record_number = super::store::record_id(conn, kind, id)?;
    let ids: Vec<String> = refs.into_iter().collect();
    for resource in &ids {
        valid_id(resource)?;
    }
    for chunk in ids.chunks(256) {
        let placeholders = vec!["?"; chunk.len()].join(",");
        let params =
            mysql::Params::Positional(chunk.iter().cloned().map(mysql::Value::from).collect());
        let found: Vec<(u64, String)> = conn
            .exec(
                format!(
                    "SELECT id, hash FROM pf_resources WHERE hash IN ({placeholders}) FOR UPDATE"
                ),
                params.clone(),
            )
            .map_err(error)?;
        if found.len() != chunk.len() {
            return Err("引用了不存在的共享图片资源".into());
        }
        conn.exec_drop(
            format!("UPDATE pf_resources SET released_at=NULL WHERE hash IN ({placeholders})"),
            params,
        )
        .map_err(error)?;
        let value_placeholders = vec!["(?,?)"; found.len()].join(",");
        let mut insert_params = Vec::with_capacity(found.len() * 2);
        for (resource_id, _) in &found {
            insert_params.push(mysql::Value::from(record_number));
            insert_params.push(mysql::Value::from(*resource_id));
        }
        conn.exec_drop(
            format!(
                "INSERT INTO pf_resource_refs(record_id,resource_id) VALUES {value_placeholders}"
            ),
            mysql::Params::Positional(insert_params),
        )
        .map_err(error)?;
    }
    Ok(())
}
pub fn safe_name(name: &str) -> String {
    let name: String = name
        .chars()
        .map(|c| {
            if c.is_control() || "<>:\"/\\|?*".contains(c) {
                '_'
            } else {
                c
            }
        })
        .take(50)
        .collect();
    let name = name.trim_matches([' ', '.']);
    if name.is_empty() {
        "未命名批次".into()
    } else {
        name.into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn transient_shared_reads_retry_without_masking_permanent_errors() {
        let mut reads = 0; let mut pauses = 0;
        let data = read_with_retry(|| { reads+=1; if reads<3 { Err(std::io::Error::from_raw_os_error(32)) } else { Ok(vec![1,2,3]) } }, |_|pauses+=1).unwrap();
        assert_eq!((reads,pauses),(3,2)); assert_eq!(data,vec![1,2,3]);
        reads = 0;
        let error = read_with_retry(|| {reads+=1; Err::<Vec<u8>,_>(std::io::Error::from_raw_os_error(5))}, |_|panic!("permanent permission errors must not loop")).unwrap_err();
        assert_eq!(reads,1); assert!(error.contains("系统错误 5"));
    }
    #[test]
    fn paths_cannot_escape_root() {
        for path in ["../secret", "C:/outside", "/outside", "a/../b"] {
            assert!(resolve(Path::new("C:/share"), path).is_err());
        }
        assert_eq!(
            resolve(Path::new("C:/share"), "batch/assets/a.svg").unwrap(),
            PathBuf::from("C:/share/batch/assets/a.svg")
        );
    }
    #[test]
    fn references_cover_nested_back_artwork_and_notes() {
        let mut ids = BTreeSet::new();
        references(
            &serde_json::json!({"assets":[{"svg":"printflow-review:one","backSvg":"printflow-review:two","storagePath":"printflow-file:three","noteImages":[{"src":"printflow-review:four"}]}]}),
            &mut ids,
        );
        assert_eq!(ids.len(), 4);
    }
}

pub fn release_refs(conn: &mut impl Queryable, kind: &str, id: &str) -> Result<()> {
    let record: Option<u64> = conn
        .exec_first(
            "SELECT id FROM pf_records WHERE kind=? AND record_key=?",
            (kind, id),
        )
        .map_err(error)?;
    if let Some(record) = record {
        conn.exec_drop("UPDATE pf_resources SET released_at=CURRENT_TIMESTAMP(3) WHERE id IN (SELECT resource_id FROM pf_resource_refs WHERE record_id=?)",(record,)).map_err(error)?;
        conn.exec_drop("DELETE FROM pf_resource_refs WHERE record_id=?", (record,))
            .map_err(error)?;
    }
    Ok(())
}

// Runs after the deletion commits, still under the schema-wide write lock.
// Never delete files before commit: rollback would leave live records broken.
pub fn cleanup_deleted_batch(
    conn: &mut impl Queryable,
    env: &Environment,
    ids: &[String],
) -> Result<usize> {
    let mut removed = 0;
    for id in ids {
        valid_id(id)?;
        let relative: Option<String> = conn.exec_first(
            "SELECT relative_path FROM pf_resources r WHERE hash=? AND NOT EXISTS(SELECT 1 FROM pf_resource_refs f WHERE f.resource_id=r.id)",
            (id,),
        ).map_err(error)?;
        let Some(relative) = relative else { continue };
        let root = fs::canonicalize(&env.storage_root).map_err(|_| "共享目录不可访问")?;
        let file = resolve(&env.storage_root, &relative)?;
        match fs::canonicalize(&file) {
            Ok(actual) => {
                if !actual.starts_with(&root) {
                    return Err("清理路径超出共享目录".into());
                }
                fs::remove_file(&file).map_err(|_| "删除共享文件失败，请检查权限或文件占用")?;
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err("无法检查待删除文件".into()),
        }
        // Remove only empty ancestors inside the configured root, never a tree.
        let mut parent = file.parent();
        while let Some(dir) = parent {
            let Ok(actual) = fs::canonicalize(dir) else {
                break;
            };
            if actual == root || !actual.starts_with(&root) {
                break;
            }
            if fs::remove_dir(dir).is_err() {
                break;
            }
            parent = dir.parent();
        }
        conn.exec_drop("DELETE FROM pf_resources WHERE hash=?", (id,))
            .map_err(error)?;
        removed += 1;
    }
    Ok(removed)
}

// Called only while holding the schema-wide write lock. Retain unreferenced
// files for 24 hours so open editors and failed saves can recover.
pub fn cleanup(conn: &mut impl Queryable, env: &Environment) -> Result<Value> {
    // Resume explicitly requested deletions immediately, even after app restart.
    let pending: Vec<(String, String)> = conn.query("SELECT request_key,CAST(JSON_EXTRACT(response,'$.cleanupResources') AS CHAR) FROM pf_requests WHERE JSON_CONTAINS_PATH(response,'one','$.cleanupResources')").map_err(error)?;
    let mut removed = 0;
    for (request, ids) in pending {
        let ids: Vec<String> = serde_json::from_str(&ids).map_err(|_| "删除文件清理记录无效")?;
        removed += cleanup_deleted_batch(conn, env, &ids)?;
        conn.exec_drop(
            "UPDATE pf_requests SET response=JSON_REMOVE(response,'$.cleanupResources') WHERE request_key=?",
            (request,),
        )
        .map_err(error)?;
    }
    let rows:Vec<(String,String)>=conn.query("SELECT hash,relative_path FROM pf_resources r WHERE COALESCE(released_at,created_at)<CURRENT_TIMESTAMP(3)-INTERVAL 1 DAY AND NOT EXISTS(SELECT 1 FROM pf_resource_refs f WHERE f.resource_id=r.id)").map_err(error)?;
    let root = fs::canonicalize(&env.storage_root).map_err(|_| "共享目录不可访问")?;
    for (id, relative) in rows {
        let file = resolve(&env.storage_root, &relative)?;
        if file.exists() {
            if !fs::canonicalize(&file)
                .map_err(|_| "资源不可访问")?
                .starts_with(&root)
            {
                return Err("清理路径超出共享目录".into());
            }
            fs::remove_file(&file).map_err(|_| "清理共享文件失败，可稍后重试")?;
        }
        conn.exec_drop("DELETE FROM pf_resources WHERE hash=?", (&id,))
            .map_err(error)?;
        removed += 1;
    }
    let known: Vec<String> = conn
        .query("SELECT relative_path FROM pf_resources")
        .map_err(error)?;
    let known: BTreeSet<PathBuf> = known
        .iter()
        .map(|p| resolve(&env.storage_root, p))
        .collect::<Result<_>>()?;
    fn visit(dir: &Path, known: &BTreeSet<PathBuf>, removed: &mut usize) -> Result<()> {
        for entry in fs::read_dir(dir).map_err(|_| "无法扫描共享目录")? {
            let entry = entry.map_err(|_| "无法扫描共享目录")?;
            let ty = entry.file_type().map_err(|_| "无法读取资源类型")?;
            if ty.is_symlink() {
                continue;
            }
            let path = entry.path();
            if ty.is_dir() {
                visit(&path, known, removed)?;
                let _ = fs::remove_dir(&path);
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            let stem = name.split('.').next().unwrap_or("");
            let old = entry
                .metadata()
                .ok()
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.elapsed().ok())
                .is_some_and(|age| age.as_secs() > 86400);
            if old && valid_id(stem).is_ok() && !known.contains(&path) {
                fs::remove_file(&path).map_err(|_| "清理未完成资源失败，可稍后重试")?;
                *removed += 1;
            }
        }
        Ok(())
    }
    visit(&env.storage_root, &known, &mut removed)?;
    Ok(serde_json::json!({"removed":removed}))
}

// Listing only needs addresses. A missing SMB connection should not hide the
// cloud rows; opening artwork still uses path/read and validates the file.
pub fn manifest_paths(
    conn: &mut impl Queryable,
    env: &Environment,
    value: &mut Value,
) -> Result<()> {
    match value {
        Value::String(s) if s.starts_with(FILE) => {
            let id = s.strip_prefix(FILE).unwrap();
            valid_id(id)?;
            let relative: String = conn
                .exec_first("SELECT relative_path FROM pf_resources WHERE hash=?", (id,))
                .map_err(error)?
                .ok_or("共享资源记录不存在")?;
            *s = resolve(&env.storage_root, &relative)?
                .to_string_lossy()
                .into_owned();
        }
        Value::Object(map) => {
            for v in map.values_mut() {
                manifest_paths(conn, env, v)?;
            }
        }
        Value::Array(values) => {
            for v in values {
                manifest_paths(conn, env, v)?;
            }
        }
        _ => {}
    }
    Ok(())
}
