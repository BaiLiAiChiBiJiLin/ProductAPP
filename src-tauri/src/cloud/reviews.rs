use super::{
    config::Environment,
    resources, review_snapshot::{self,Artwork},
    store::{self, required, text, Record, Result, SessionUser},
};
use mysql::prelude::Queryable;
use serde_json::{json, Value};

pub fn memory() -> Result<rusqlite::Connection> {
    let db = rusqlite::Connection::open_in_memory().map_err(|e| e.to_string())?;
    db.execute_batch("CREATE TABLE assets(id TEXT PRIMARY KEY,payload TEXT NOT NULL); CREATE TABLE batches(id TEXT PRIMARY KEY,saved_at TEXT,payload TEXT,metadata TEXT); CREATE TABLE batch_asset_directories(batch_id TEXT PRIMARY KEY,directory TEXT NOT NULL UNIQUE); CREATE TABLE app_settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);").map_err(|e|e.to_string())?;
    crate::shared_transfers::store::ensure_store(&db)?;
    crate::schematic_review::ensure_store(&db)?;
    Ok(db)
}
pub(super) fn expand_local(db: &rusqlite::Connection, id: &str, value: &mut Value) -> Result<()> {
    match value {
        Value::String(s) if s.starts_with(resources::TEXT) => {
            *s = String::from_utf8(crate::schematic_review::load_resource(
                db,
                id,
                s.strip_prefix(resources::TEXT).unwrap(),
            )?)
            .map_err(|_| "审核资源编码错误")?;
        }
        Value::Object(map) => {
            for v in map.values_mut() {
                expand_local(db, id, v)?;
            }
        }
        Value::Array(values) => {
            for v in values {
                expand_local(db, id, v)?;
            }
        }
        _ => {}
    }
    Ok(())
}
pub fn job_id(id: &str) -> String {
    format!("job-{}", &resources::hash(id.as_bytes())[..32])
}
pub fn get(conn: &mut impl Queryable, id: &str, lock: bool) -> Result<Record> {
    store::read(conn, "review", id, lock)?.ok_or("示意图审核记录不存在".into())
}
pub fn save(
    conn: &mut impl Queryable,
    env: &Environment,
    args: &Value,
    expected: u64,
) -> Result<Value> {
    let mut value = args["record"].clone();
    let id = required(&value, "id")?.to_owned();
    let old = store::read(conn, "review", &id, true)?;
    store::check_version(old.as_ref(), expected)?;
    if let Some(job) = store::read(conn, "job", &job_id(&id), true)? {
        if text(&job.value, "status") != "returned" {
            return Err("此审核已进入生产拼版，请先退回后再编辑".into());
        }
    }
    if let Some(old) = &old {
        value["paymentStatus"] = old.value["paymentStatus"].clone();
    }
    let mut summary = serde_json::to_value(crate::schematic_review::review_summary(&value,None)?).map_err(|e|e.to_string())?;
    let source_batch = store::read(conn, "batch", text(&value, "sourceBatchId"), false)?;
    let folder =
        if let Some(batch) = &source_batch {
            text(&batch.value, "directory").to_owned()
        } else {
            format!("审核_{}", &resources::hash(id.as_bytes())[..16])
        };
    let mut checked = std::collections::BTreeSet::new();
    let mut snapshots = std::collections::HashMap::new();
    review_snapshot::prepare(&mut value,|artwork| {
        let reference = match artwork {
            Artwork::Reference(reference)=>reference.to_owned(),
            Artwork::Snapshot(text)=>{
                let source = crate::artwork_source::snapshot(text)?;
                if !snapshots.contains_key(&source.id) {
                    let record = get(conn,&source.id,false)?;
                    let mut refs = std::collections::BTreeSet::new(); resources::references(&record.value,&mut refs);
                    snapshots.insert(source.id.clone(),refs);
                }
                if !snapshots[&source.id].contains(&source.resource_id) { return Err("资源不属于当前审核快照".into()); }
                format!("{}{}",resources::TEXT,source.resource_id)
            },
            Artwork::Svg(text)=>{
                let content = if text.starts_with(crate::staged_artwork::PREFIX) { crate::staged_artwork::read(text)? } else { text.to_owned() };
                if content.is_empty() { return Err("示意图图片内容为空".into()); }
                format!("{}{}",resources::TEXT,resources::put(conn,env,&format!("{folder}/assets"),content.as_bytes(),"svg")?)
            },
            Artwork::File { path, asset }=>{
                // A queued review can outlive its batch upload's temp files.
                // Reuse only that exact saved artwork, with the same ID and
                // source geometry; replacements and readable files take priority.
                let saved = std::fs::metadata(path).err().and_then(|error| {
                    let asset = serde_json::from_value::<crate::assets::Asset>(asset.clone()).ok()?;
                    super::batches::recovery_reference(&asset,source_batch.as_ref().map(|batch|&batch.value),error.kind())
                });
                match saved {
                    Some(reference)=>reference,
                    None=>resources::file(conn,env,&format!("{folder}/assets"),path)?,
                }
            },
        };
        let hash = reference.strip_prefix(resources::TEXT).or_else(||reference.strip_prefix(resources::FILE)).ok_or("不是共享资源引用")?;
        if checked.insert(hash.to_owned()) { resources::check_reference(conn,env,&reference)?; }
        Ok(hash.to_owned())
    })?;
    resources::externalize(conn, env, &format!("{folder}/reviews"), &mut value)?;
    let mut refs = std::collections::BTreeSet::new(); resources::references(&value,&mut refs);
    for hash in refs { if checked.insert(hash.clone()) { resources::check_reference(conn,env,&format!("{}{hash}",resources::TEXT))?; } }
    value["paymentStatus"] = summary["paymentStatus"].clone();
    summary["output"] = value["output"].clone();
    summary["returned"] = json!(false);
    store::write(conn, "review", &id, None, expected + 1, &value, &summary)?;
    Ok(json!({"version":expected+1}))
}
pub fn load(conn: &mut impl Queryable, env: &Environment, user: &SessionUser, id: &str) -> Result<Value> {
    let record = get(conn, id, false)?;
    let mut value = record.value;
    resources::hydrate(conn, env, &mut value, false)?;
    value["version"] = json!(record.version);
    // Public editing must not grant write access to another user's private batch,
    // except for verified super admins.
    let owned = store::read(conn, "batch", text(&value, "sourceBatchId"), false)?
        .is_some_and(|b| user.is_admin || b.owner.as_deref() == Some(&user.id));
    value["detachedFromBatch"] = json!(!owned);
    Ok(value)
}
pub fn resource(
    conn: &mut impl Queryable,
    env: &Environment,
    id: &str,
    resource: &str,
) -> Result<Value> {
    let record = get(conn, id, false)?;
    let mut refs = std::collections::BTreeSet::new();
    resources::references(&record.value, &mut refs);
    if !refs.contains(resource) {
        return Err("资源不属于当前审核快照".into());
    }
    Ok(json!(resources::read(
        conn,
        env,
        &format!("{}{resource}", resources::TEXT)
    )?))
}
pub fn payment(conn: &mut impl Queryable, id: &str, status: &str) -> Result<Value> {
    if !matches!(status, "paid" | "unpaid") {
        return Err("付款状态无效".into());
    }
    let mut record = get(conn, id, true)?;
    record.value["paymentStatus"] = json!(status);
    record.summary["paymentStatus"] = json!(status);
    // Payment is independent from the artwork revision; re-export preserves it.
    store::write(
        conn,
        "review",
        id,
        None,
        record.version,
        &record.value,
        &record.summary,
    )?;
    if let Some(mut job) = store::read(conn, "job", &job_id(id), true)? {
        job.value["paymentStatus"] = json!(status);
        job.summary["paymentStatus"] = json!(status);
        store::write(
            conn,
            "job",
            &job_id(id),
            None,
            job.version,
            &job.value,
            &job.summary,
        )?;
    }
    Ok(Value::Null)
}
pub fn delete(conn: &mut impl Queryable, id: &str, expected: u64) -> Result<Value> {
    let record = get(conn, id, true)?;
    store::check_version(Some(&record), expected)?;
    if let Some(job) = store::read(conn, "job", &job_id(id), true)? {
        if text(&job.value, "status") != "returned" {
            return Err("请先将生产任务退回，再删除审核记录".into());
        }
        store::remove(conn, "job", &job_id(id))?;
    }
    store::remove(conn, "review", id)?;
    Ok(Value::Null)
}

pub fn submit(
    conn: &mut impl Queryable,
    env: &Environment,
    id: &str,
    status: &str,
    expected: u64,
) -> Result<Value> {
    let mut review = get(conn, id, true)?;
    store::check_version(Some(&review), expected)?;
    let jobid = job_id(id);
    let old = store::read(conn, "job", &jobid, true)?;
    if let Some(job) = &old {
        if text(&job.value, "status") != "returned" {
            return Ok(job.summary.clone());
        }
    }
    if !matches!(status, "paid" | "unpaid") {
        return Err("付款状态无效".into());
    }
    let mut snapshot = review.value.clone();
    // production_images() only consumes original file storagePath, physical dimensions,
    // attributes, and notes — never inline asset.svg, item.backSvg, display, or output.
    // Removing those unused fields from this temporary clone avoids downloading hundreds
    // of MB of SVG text over SMB while keeping the exact untouched original SVG file
    // referenced via `pf-file:<sha256>`.
    if let Some(assets) = snapshot["assets"].as_array_mut() {
        for asset in assets {
            if let Some(obj) = asset.as_object_mut() {
                obj.remove("svg");
            }
        }
    }
    if let Some(pages) = snapshot["pages"].as_array_mut() {
        for page in pages {
            if let Some(items) = page["items"].as_array_mut() {
                for item in items {
                    if let Some(obj) = item.as_object_mut() {
                        obj.remove("backSvg");
                    }
                }
            }
        }
    }
    if let Some(obj) = snapshot.as_object_mut() {
        obj.remove("display");
        obj.remove("output");
    }
    let known_file_refs = resources::hydrate_tracking_files(conn, env, &mut snapshot, true)?;
    let db = memory()?;
    let mut canonical_dirs: std::collections::HashMap<std::path::PathBuf, String> =
        std::collections::HashMap::new();
    for asset in snapshot["assets"].as_array().into_iter().flatten() {
        let path = std::path::Path::new(text(asset, "storagePath"));
        let parent = path.parent().ok_or("原图路径无效")?;
        if !canonical_dirs.contains_key(parent) {
            let directory = std::fs::canonicalize(parent)
                .map_err(|_| "共享图片不可访问")?
                .to_string_lossy()
                .replace(r"\\?\UNC\", r"\\")
                .trim_start_matches(r"\\?\")
                .to_owned();
            // Reuse the existing dimension and original-file validation exactly.
            db.execute(
                "INSERT OR IGNORE INTO batch_asset_directories(batch_id,directory) VALUES(?1,?2)",
                rusqlite::params![&directory, &directory],
            )
            .map_err(|e| e.to_string())?;
            canonical_dirs.insert(parent.to_path_buf(), directory);
        }
        db.execute(
            "INSERT OR REPLACE INTO assets(id,payload) VALUES(?1,?2)",
            rusqlite::params![text(asset, "id"), asset.to_string()],
        )
        .map_err(|e| e.to_string())?;
    }
    let version = old.as_ref().map_or(1, |r| r.version + 1);
    let temporary = tempfile::tempdir().map_err(|_| "无法创建生产临时目录")?;
    let directory = temporary.path().to_path_buf();
    let images = crate::production_imposition::production_images(&db, id, &snapshot, &directory)?;
    let images = serde_json::to_value(images).map_err(|_| "生产图片格式错误")?;
    let local_sources: Vec<(std::path::PathBuf, u64, f64, f64)> = images
        .as_array()
        .map(|arr| {
            arr.iter()
                .map(|img| {
                    let p = std::path::PathBuf::from(
                        img.get("filePath").and_then(|v| v.as_str()).unwrap_or(""),
                    );
                    let len = if p.as_os_str().is_empty() {
                        0
                    } else {
                        std::fs::metadata(&p).map(|m| m.len()).unwrap_or(0)
                    };
                    let w = img.get("widthMm").and_then(|v| v.as_f64()).unwrap_or(0.0);
                    let h = img.get("heightMm").and_then(|v| v.as_f64()).unwrap_or(0.0);
                    (p, len, w, h)
                })
                .collect()
        })
        .unwrap_or_default();
    let mut job = json!({"id":jobid,"sourceReviewId":id,"customerName":snapshot["metadata"]["customerName"],"output":review.value["output"],"submittedAt":store::now(),"paymentStatus":status,"status":"pending","imageCount":images.as_array().unwrap().len(),"images":images});
    // Notes/accessory paths produced by the local domain converter become shared references,
    // while original high-res SVGs already stored in pf_resources reuse their exact `pf-file:<sha256>`.
    externalize_images_with_known(conn, env, &jobid, &mut job["images"], &known_file_refs)?;
    resources::externalize(conn, env, &format!("生产资源/{jobid}"), &mut job)?;
    let mut summary = job.clone();
    summary.as_object_mut().unwrap().remove("images");
    store::write(conn, "job", &jobid, None, version, &job, &summary)?;
    review.value["paymentStatus"] = json!(status);
    review.summary["paymentStatus"] = json!(status);
    review.summary["impositionJobId"] = json!(jobid);
    review.summary["impositionStatus"] = json!("pending");
    review.summary["returned"] = json!(false);
    store::write(
        conn,
        "review",
        id,
        None,
        review.version,
        &review.value,
        &review.summary,
    )?;
    if let Some(ext_images) = job["images"].as_array() {
        let prewarm_items: Vec<_> = local_sources
            .into_iter()
            .zip(ext_images.iter())
            .filter_map(|((local_path, len, w, h), ext)| {
                let hash = ext
                    .get("filePath")?
                    .as_str()?
                    .strip_prefix(resources::FILE)?;
                if len > 0 && hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()) {
                    Some((local_path, hash.to_ascii_lowercase(), len, w, h))
                } else {
                    None
                }
            })
            .collect();
        let shared_cache_dir = crate::imposition_tasks::shared_tasks_base_dir(&env.storage_root)
            .join("imposition-tasks")
            .join("outline-cache-v1");
        crate::imposition_algorithms::spawn_outline_prewarm_from_local(
            temporary,
            prewarm_items,
            shared_cache_dir,
        );
    }
    Ok(summary)
}
pub(super) fn externalize_images(
    conn: &mut impl Queryable,
    env: &Environment,
    folder: &str,
    v: &mut Value,
) -> Result<()> {
    externalize_images_with_known(conn, env, folder, v, &std::collections::HashMap::new())
}
fn externalize_images_with_known(
    conn: &mut impl Queryable,
    env: &Environment,
    folder: &str,
    v: &mut Value,
    known_file_refs: &std::collections::HashMap<String, String>,
) -> Result<()> {
    match v {
        Value::Object(map) => {
            for (key, value) in map {
                if key == "attributeImages" {
                    for image in value
                        .as_object_mut()
                        .into_iter()
                        .flat_map(|o| o.values_mut())
                    {
                        if let Some(path) = image
                            .as_str()
                            .filter(|p| std::path::Path::new(p).is_absolute())
                        {
                            let reference = if let Some(existing) = known_file_refs.get(path) {
                                existing.clone()
                            } else {
                                resources::file(conn, env, &format!("生产资源/{folder}"), path)?
                            };
                            *image = Value::String(reference);
                        }
                    }
                } else if matches!(key.as_str(), "filePath" | "noteImage" | "src") {
                    if let Some(path) = value
                        .as_str()
                        .filter(|p| std::path::Path::new(p).is_absolute())
                    {
                        let reference = if let Some(existing) = known_file_refs.get(path) {
                            existing.clone()
                        } else {
                            resources::file(conn, env, &format!("生产资源/{folder}"), path)?
                        };
                        *value = Value::String(reference);
                    }
                } else {
                    externalize_images_with_known(conn, env, folder, value, known_file_refs)?;
                }
            }
        }
        Value::Array(values) => {
            for value in values {
                externalize_images_with_known(conn, env, folder, value, known_file_refs)?;
            }
        }
        _ => {}
    }
    Ok(())
}
pub fn change_job(
    conn: &mut impl Queryable,
    args: &Value,
    expected: u64,
    returning: bool,
) -> Result<Value> {
    let id = required(args, if returning { "id" } else { "jobId" })?;
    let mut job = store::read(conn, "job", id, true)?.ok_or("生产拼版记录不存在")?;
    store::check_version(Some(&job), expected)?;
    let current_status = text(&job.value, "status");
    if current_status != "pending" {
        if current_status == "imposing" || current_status == "completed" {
            return Err(if returning {
                "该订单处于拼版中或已完成拼版，请先取消拼版任务后再回退".into()
            } else {
                "只有待拼版记录可以修改图片数量".into()
            });
        }
        return Err("生产任务已经退回，请刷新列表".into());
    }
    if returning {
        job.value["status"] = json!("returned");
        job.summary["status"] = json!("returned");
        let review_id = text(&job.value, "sourceReviewId");
        let mut review = get(conn, review_id, true)?;
        review.summary["returned"] = json!(true);
        if let Some(summary) = review.summary.as_object_mut() {
            summary.remove("impositionJobId");
            summary.remove("impositionStatus");
        }
        store::write(
            conn,
            "review",
            review_id,
            None,
            review.version,
            &review.value,
            &review.summary,
        )?;
    } else {
        let quantity = args["quantity"]
            .as_u64()
            .filter(|q| *q <= 10_000)
            .ok_or("QT 数量必须在 0 至 10000 之间")?;
        let ids = if let Some(ids) = args["imageIds"].as_array() {
            ids.clone()
        } else {
            vec![args["imageId"].clone()]
        };
        let images = job.value["images"]
            .as_array_mut()
            .ok_or("生产图片记录不完整")?;
        if ids.is_empty()
            || ids
                .iter()
                .any(|id| !images.iter().any(|img| &img["id"] == id))
        {
            return Err("生产图片不存在，修改未保存".into());
        }
        for image in images {
            if ids.contains(&image["id"]) {
                image["attributes"]["QT"] = json!(quantity.to_string());
            }
        }
    }
    store::write(
        conn,
        "job",
        id,
        None,
        expected + 1,
        &job.value,
        &job.summary,
    )?;
    job.value["version"] = json!(expected + 1);
    Ok(job.value)
}
