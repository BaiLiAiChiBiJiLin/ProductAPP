//! Persistent storage for automatic imposition tasks.
//! - Shared mode (`mode = "shared"`): MySQL (`pf_imposition_tasks` +
//!   `pf_imposition_task_jobs`) + gzip JSON detail snapshots on the SMB share
//!   under `<env-root>/imposition-tasks/YYYY-MM/task_<id>/snapshot.v<n>.json.gz`.
//! - Local mode (`mode = "local"`): SQLite with identical schema + local
//!   `printflow-data/imposition-tasks/...` gzip snapshots.
//!
//! Original SVG files are never duplicated here; snapshots reference existing
//! production job images and store only normalized coordinates, layout config,
//! choices and base contour polygons for fast workspace hydration.

use flate2::{read::GzDecoder, write::GzEncoder, Compression};
use mysql::{prelude::Queryable, Params, PooledConn, Row, TxOpts, Value as MysqlValue};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::{Read, Write},
    path::{Component, Path, PathBuf},
    time::Duration,
};

type Result<T> = std::result::Result<T, String>;

const TASKS_SUBDIR: &str = "imposition-tasks";

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImpositionTaskSummary {
    pub id: u64,
    pub queue_number: u64,
    pub mode: String,
    pub stage: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_task_id: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub appended_by_task_id: Option<u64>,
    pub owner_user: String,
    pub worker_id: String,
    pub customer_count: usize,
    pub job_count: usize,
    pub base_image_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_quantity: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sheets_used: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cutting_lines: Option<usize>,
    pub active_objective: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub choices: Option<Value>,
    pub jobs: Vec<Value>,
    pub job_ids: Vec<String>,
    pub new_job_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail_relative_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail_sha256: Option<String>,
    pub version: u64,
    pub created_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notice: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListTasksQuery {
    pub page: Option<usize>,
    pub page_size: Option<usize>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListTasksResult {
    pub records: Vec<ImpositionTaskSummary>,
    pub total: usize,
    pub page: usize,
    pub page_size: usize,
    pub claimed_job_ids: Vec<String>,
    pub partial_claims: HashMap<String, Vec<String>>,
    pub running_count: usize,
    pub queued_count: usize,
    pub completed_count: usize,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateTaskInput {
    pub mode: String,
    #[serde(default)]
    pub source_task_id: Option<u64>,
    #[serde(default)]
    pub owner_user: String,
    #[serde(default)]
    pub worker_id: String,
    pub jobs: Vec<Value>,
    pub job_ids: Vec<String>,
    #[serde(default)]
    pub new_job_ids: Vec<String>,
    pub base_image_count: usize,
    #[serde(default = "default_objective")]
    pub active_objective: String,
    #[serde(default)]
    pub cancel_task_ids: Vec<u64>,
    #[serde(default)]
    pub cancel_notice: Option<String>,
}

fn default_objective() -> String {
    "combined".into()
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateTaskResult {
    pub created: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub task: Option<ImpositionTaskSummary>,
    pub cancelled_task_ids: Vec<u64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeAppendInput {
    pub task_id: u64,
    pub jobs: Vec<Value>,
    pub new_job_ids: Vec<String>,
    pub base_image_count: usize,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateTaskStatusInput {
    pub task_id: u64,
    pub stage: String,
    #[serde(default)]
    pub worker_id: Option<String>,
    #[serde(default)]
    pub started_at: Option<String>,
    #[serde(default)]
    pub finished_at: Option<String>,
    #[serde(default)]
    pub duration_ms: Option<i64>,
    #[serde(default)]
    pub base_image_count: Option<usize>,
    #[serde(default)]
    pub total_quantity: Option<usize>,
    #[serde(default)]
    pub jobs: Option<Vec<Value>>,
    #[serde(default)]
    pub job_ids: Option<Vec<String>>,
    #[serde(default)]
    pub error_message: Option<String>,
    #[serde(default)]
    pub notice: Option<String>,
    #[serde(default)]
    pub clear_error: bool,
    #[serde(default)]
    pub clear_timing: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompleteTaskInput {
    pub task_id: u64,
    pub finished_at: String,
    pub duration_ms: i64,
    pub base_image_count: usize,
    pub total_quantity: usize,
    pub sheets_used: usize,
    pub cutting_lines: usize,
    pub active_objective: String,
    pub choices: Value,
    pub jobs: Vec<Value>,
    pub job_ids: Vec<String>,
    #[serde(default)]
    pub source_task_id: Option<u64>,
    #[serde(default)]
    pub notice: Option<String>,
    pub snapshot: Value,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveTaskDetailInput {
    pub task_id: u64,
    pub expected_version: u64,
    pub sheets_used: usize,
    pub cutting_lines: usize,
    pub active_objective: String,
    pub choices: Value,
    pub snapshot: Value,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadedTaskDetail {
    pub task: ImpositionTaskSummary,
    pub snapshot: Value,
}

fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn valid_stage(stage: &str) -> Result<()> {
    match stage {
        "queued" | "running" | "completed" | "cancelled" | "failed" => Ok(()),
        _ => Err(format!("无效的任务阶段：{stage}")),
    }
}

fn valid_mode(mode: &str) -> Result<()> {
    match mode {
        "normal" | "restart" | "continue" | "append" => Ok(()),
        _ => Err(format!("无效的任务模式：{mode}")),
    }
}

fn count_distinct_customers(jobs: &[Value]) -> usize {
    let mut names = HashSet::new();
    for job in jobs {
        let raw = job
            .get("customerName")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        names.insert(if raw.is_empty() { "未填写客户" } else { raw });
    }
    names.len()
}

/// Resolves the root folder for `imposition-tasks/` without requiring any
/// changes to existing `config.toml` files. Existing `storage_root` points at
/// `.../dev/SVGhistory` or `.../production/SVGhistory`; we place
/// `imposition-tasks` as a sibling of `SVGhistory`.
pub fn shared_tasks_base_dir(storage_root: &Path) -> PathBuf {
    let is_svg_history = storage_root
        .file_name()
        .and_then(|n| n.to_str())
        .map(|n| n.eq_ignore_ascii_case("SVGhistory"))
        .unwrap_or(false);
    if is_svg_history {
        storage_root.parent().unwrap_or(storage_root).to_path_buf()
    } else {
        storage_root.to_path_buf()
    }
}

fn resolve_relative_safe(base: &Path, relative: &str) -> Result<PathBuf> {
    let rel = Path::new(relative);
    if rel.is_absolute()
        || rel
            .components()
            .any(|component| !matches!(component, Component::Normal(_)))
    {
        return Err("拼版任务详情路径无效".into());
    }
    Ok(base.join(rel))
}

fn io_with_retry<T>(mut op: impl FnMut() -> std::io::Result<T>) -> Result<T> {
    for attempt in 0..3 {
        match op() {
            Ok(value) => return Ok(value),
            Err(err) => {
                let transient = matches!(
                    err.kind(),
                    std::io::ErrorKind::Interrupted
                        | std::io::ErrorKind::WouldBlock
                        | std::io::ErrorKind::TimedOut
                        | std::io::ErrorKind::ConnectionReset
                        | std::io::ErrorKind::ConnectionAborted
                        | std::io::ErrorKind::NotConnected
                ) || matches!(err.raw_os_error(), Some(32 | 33 | 53 | 64 | 121 | 1231));
                if transient && attempt < 2 {
                    std::thread::sleep(Duration::from_millis(120 * (attempt + 1) as u64));
                    continue;
                }
                return Err(format!("文件服务器读写失败：{err}"));
            }
        }
    }
    unreachable!()
}

fn write_gzip_snapshot(
    base_dir: &Path,
    task_id: u64,
    version: u64,
    snapshot: &Value,
) -> Result<(String, String)> {
    let raw_json =
        serde_json::to_vec(snapshot).map_err(|e| format!("序列化拼版详情失败：{e}"))?;
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    encoder
        .write_all(&raw_json)
        .map_err(|e| format!("压缩拼版详情失败：{e}"))?;
    let compressed = encoder
        .finish()
        .map_err(|e| format!("完成拼版详情压缩失败：{e}"))?;
    let digest = sha256_hex(&compressed);

    let month = chrono::Local::now().format("%Y-%m").to_string();
    let relative = format!(
        "{TASKS_SUBDIR}/{month}/task_{task_id}/snapshot.v{version}.json.gz"
    );
    let destination = resolve_relative_safe(base_dir, &relative)?;
    let parent = destination
        .parent()
        .ok_or_else(|| "无法确定拼版详情目录".to_string())?;
    io_with_retry(|| fs::create_dir_all(parent))?;

    let tmp_name = format!(
        ".snapshot.v{version}.{}.tmp",
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
    );
    let tmp_path = parent.join(tmp_name);
    let write_res = io_with_retry(|| {
        let mut file = fs::File::create(&tmp_path)?;
        file.write_all(&compressed)?;
        file.sync_all()?;
        Ok(())
    });
    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }

    // Verify written size before atomic publish.
    let written_len = fs::metadata(&tmp_path)
        .map(|m| m.len() as usize)
        .unwrap_or(0);
    if written_len != compressed.len() {
        let _ = fs::remove_file(&tmp_path);
        return Err("拼版详情临时文件校验失败，请重试保存".into());
    }

    let publish_res = io_with_retry(|| {
        if destination.exists() {
            let _ = fs::remove_file(&destination);
        }
        fs::rename(&tmp_path, &destination)
    });
    if let Err(err) = publish_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }

    Ok((relative, digest))
}

fn read_gzip_snapshot(
    base_dir: &Path,
    relative: &str,
    expected_sha256: Option<&str>,
) -> Result<Value> {
    let path = resolve_relative_safe(base_dir, relative)?;
    let compressed = io_with_retry(|| fs::read(&path))?;
    if let Some(expected) = expected_sha256.filter(|s| !s.is_empty()) {
        let actual = sha256_hex(&compressed);
        if actual != expected {
            return Err("拼版详情文件校验不一致，文件可能已损坏或被外部修改".into());
        }
    }
    let mut decoder = GzDecoder::new(&compressed[..]);
    let mut raw = Vec::new();
    decoder
        .read_to_end(&mut raw)
        .map_err(|e| format!("解压拼版详情文件失败：{e}"))?;
    serde_json::from_slice(&raw).map_err(|e| format!("解析拼版详情内容失败：{e}"))
}

fn remove_snapshot_best_effort(base_dir: &Path, relative: Option<&str>) {
    if let Some(rel) = relative.filter(|s| !s.is_empty()) {
        if let Ok(path) = resolve_relative_safe(base_dir, rel) {
            let _ = fs::remove_file(path);
        }
    }
}

// ---------------------------------------------------------------------------
// SQLite implementation (local mode + unit tests)
// ---------------------------------------------------------------------------

fn ensure_sqlite_tables(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS pf_imposition_tasks (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            mode TEXT NOT NULL,
            stage TEXT NOT NULL,
            source_task_id INTEGER NULL,
            appended_by_task_id INTEGER NULL,
            owner_user TEXT NOT NULL DEFAULT '',
            worker_id TEXT NOT NULL DEFAULT '',
            customer_count INTEGER NOT NULL DEFAULT 0,
            job_count INTEGER NOT NULL DEFAULT 0,
            base_image_count INTEGER NOT NULL DEFAULT 0,
            total_quantity INTEGER NULL,
            sheets_used INTEGER NULL,
            cutting_lines INTEGER NULL,
            active_objective TEXT NOT NULL DEFAULT 'combined',
            choices_json TEXT NULL,
            jobs_json TEXT NOT NULL DEFAULT '[]',
            detail_relative_path TEXT NULL,
            detail_sha256 TEXT NULL,
            version INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL,
            started_at TEXT NULL,
            finished_at TEXT NULL,
            duration_ms INTEGER NULL,
            error_message TEXT NULL,
            notice TEXT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_pf_imp_tasks_stage_id ON pf_imposition_tasks(stage, id DESC);
        CREATE INDEX IF NOT EXISTS idx_pf_imp_tasks_worker_stage ON pf_imposition_tasks(worker_id, stage);
        CREATE INDEX IF NOT EXISTS idx_pf_imp_tasks_source_task ON pf_imposition_tasks(source_task_id);
        CREATE TABLE IF NOT EXISTS pf_imposition_task_jobs (
            task_id INTEGER NOT NULL,
            job_id TEXT NOT NULL,
            is_new_in_append INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (task_id, job_id)
        );
        CREATE INDEX IF NOT EXISTS idx_pf_imp_task_jobs_job_task ON pf_imposition_task_jobs(job_id, task_id);",
    )
    .map_err(|e| format!("初始化本地拼版任务表失败：{e}"))
}

// Each task stores the exact selection in jobs_json. Historical tasks without a
// selection own the whole order. Union image IDs because append snapshots also
// contain their parent's images.
#[derive(Default)]
struct JobClaims {
    whole_order: bool,
    completed_order: bool,
    image_ids: HashSet<String>,
    completed_ids: HashSet<String>,
    total: usize,
}

impl JobClaims {
    fn include(&mut self, id: &str, stage: &str, raw: &str) -> Result<()> {
        let jobs: Vec<Value> = serde_json::from_str(raw).map_err(|e| e.to_string())?;
        let job = jobs.iter().find(|job| job["id"].as_str() == Some(id));
        if let Some(ids) = job.and_then(|job| job["poolImageIds"].as_array()) {
            let total = job.and_then(|job| job["sourceImageCount"].as_u64())
                .ok_or("池任务缺少原始图片数")? as usize;
            self.total = self.total.max(total);
            for image in ids {
                let image = image.as_str().ok_or("池任务图片编号无效")?;
                self.image_ids.insert(image.to_owned());
                if stage == "completed" {
                    self.completed_ids.insert(image.to_owned());
                }
            }
        } else {
            self.whole_order = true;
            self.completed_order |= stage == "completed";
        }
        Ok(())
    }

    fn status(&self) -> &'static str {
        if self.completed_order || (self.total > 0 && self.completed_ids.len() >= self.total) {
            "completed"
        } else if self.whole_order || (self.total > 0 && self.image_ids.len() >= self.total) {
            "imposing"
        } else {
            "pending"
        }
    }

    fn overlaps(&self, job: Option<&Value>) -> bool {
        if self.whole_order {
            return true;
        }
        match job.and_then(|value| value["poolImageIds"].as_array()) {
            Some(ids) => ids.is_empty() || ids.iter().any(|id| {
                id.as_str().map_or(true, |id| self.image_ids.contains(id))
            }),
            None => !self.image_ids.is_empty(),
        }
    }
}

const JOB_CLAIMS_SQL: &str =
    "SELECT t.stage, t.jobs_json FROM pf_imposition_task_jobs j
     INNER JOIN pf_imposition_tasks t ON t.id = j.task_id
     WHERE j.job_id = ? AND t.stage IN ('queued', 'running', 'completed')";

fn sqlite_job_claims(conn: &Connection, id: &str) -> Result<JobClaims> {
    let mut stmt = conn.prepare(JOB_CLAIMS_SQL).map_err(|e| e.to_string())?;
    let mut rows = stmt.query([id]).map_err(|e| e.to_string())?;
    let mut claims = JobClaims::default();
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let stage: String = row.get(0).map_err(|e| e.to_string())?;
        let raw: String = row.get(1).map_err(|e| e.to_string())?;
        claims.include(id, &stage, &raw)?;
    }
    Ok(claims)
}

fn mysql_job_claims(conn: &mut impl Queryable, id: &str) -> Result<JobClaims> {
    let rows: Vec<(String, String)> = conn.exec(JOB_CLAIMS_SQL, (id,))
        .map_err(crate::cloud::store::error)?;
    let mut claims = JobClaims::default();
    for (stage, raw) in rows {
        claims.include(id, &stage, &raw)?;
    }
    Ok(claims)
}

fn sqlite_recompute_job_statuses(conn: &Connection, job_ids: &[String]) -> Result<()> {
    if job_ids.is_empty() {
        return Ok(());
    }
    let has_jobs_table: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'production_imposition_jobs')",
            [],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    if !has_jobs_table {
        return Ok(());
    }
    let unique: HashSet<&str> = job_ids.iter().map(String::as_str).collect();
    for job_id in unique {
        let next_status = sqlite_job_claims(conn, job_id)?.status();
        conn.execute(
            "UPDATE production_imposition_jobs SET status = ?1 WHERE id = ?2 AND status != 'returned'",
            params![next_status, job_id],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn sqlite_load_job_links(conn: &Connection, task_id: u64) -> Result<(Vec<String>, Vec<String>)> {
    let mut stmt = conn
        .prepare("SELECT job_id, is_new_in_append FROM pf_imposition_task_jobs WHERE task_id = ?1 ORDER BY rowid ASC")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([task_id as i64], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)? != 0))
        })
        .map_err(|e| e.to_string())?;
    let mut all = Vec::new();
    let mut new_only = Vec::new();
    for item in rows {
        let (job_id, is_new) = item.map_err(|e| e.to_string())?;
        all.push(job_id.clone());
        if is_new {
            new_only.push(job_id);
        }
    }
    Ok((all, new_only))
}

fn sqlite_read_task(conn: &Connection, task_id: u64) -> Result<Option<ImpositionTaskSummary>> {
    let row = conn
        .query_row(
            "SELECT id, mode, stage, source_task_id, appended_by_task_id, owner_user, worker_id,
                    customer_count, job_count, base_image_count, total_quantity, sheets_used,
                    cutting_lines, active_objective, choices_json, jobs_json, detail_relative_path,
                    detail_sha256, version, created_at, started_at, finished_at, duration_ms,
                    error_message, notice
             FROM pf_imposition_tasks WHERE id = ?1",
            [task_id as i64],
            |r| {
                let id = r.get::<_, i64>(0)? as u64;
                let choices_raw: Option<String> = r.get(14)?;
                let jobs_raw: String = r.get(15)?;
                Ok(ImpositionTaskSummary {
                    id,
                    queue_number: id,
                    mode: r.get(1)?,
                    stage: r.get(2)?,
                    source_task_id: r.get::<_, Option<i64>>(3)?.map(|v| v as u64),
                    appended_by_task_id: r.get::<_, Option<i64>>(4)?.map(|v| v as u64),
                    owner_user: r.get(5)?,
                    worker_id: r.get(6)?,
                    customer_count: r.get::<_, i64>(7)? as usize,
                    job_count: r.get::<_, i64>(8)? as usize,
                    base_image_count: r.get::<_, i64>(9)? as usize,
                    total_quantity: r.get::<_, Option<i64>>(10)?.map(|v| v as usize),
                    sheets_used: r.get::<_, Option<i64>>(11)?.map(|v| v as usize),
                    cutting_lines: r.get::<_, Option<i64>>(12)?.map(|v| v as usize),
                    active_objective: r.get(13)?,
                    choices: choices_raw.and_then(|s| serde_json::from_str(&s).ok()),
                    jobs: serde_json::from_str(&jobs_raw).unwrap_or_default(),
                    job_ids: Vec::new(),
                    new_job_ids: Vec::new(),
                    detail_relative_path: r.get(16)?,
                    detail_sha256: r.get(17)?,
                    version: r.get::<_, i64>(18)? as u64,
                    created_at: r.get(19)?,
                    started_at: r.get(20)?,
                    finished_at: r.get(21)?,
                    duration_ms: r.get(22)?,
                    error_message: r.get(23)?,
                    notice: r.get(24)?,
                })
            },
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let Some(mut task) = row else {
        return Ok(None);
    };
    let (all_ids, new_ids) = sqlite_load_job_links(conn, task.id)?;
    task.job_ids = all_ids;
    task.new_job_ids = new_ids;
    Ok(Some(task))
}

fn sqlite_list_tasks(conn: &Connection, query: &ListTasksQuery) -> Result<ListTasksResult> {
    ensure_sqlite_tables(conn)?;
    let page_size = query.page_size.unwrap_or(20).clamp(1, 100);
    let total: usize = conn
        .query_row("SELECT COUNT(*) FROM pf_imposition_tasks", [], |r| {
            r.get::<_, i64>(0)
        })
        .map_err(|e| e.to_string())? as usize;
    let max_page = total.saturating_sub(1) / page_size + 1;
    let page = query.page.unwrap_or(1).clamp(1, max_page);
    let offset = (page - 1) * page_size;

    let mut id_stmt = conn
        .prepare("SELECT id FROM pf_imposition_tasks ORDER BY id DESC LIMIT ?1 OFFSET ?2")
        .map_err(|e| e.to_string())?;
    let ids: Vec<u64> = id_stmt
        .query_map(params![page_size as i64, offset as i64], |r| {
            Ok(r.get::<_, i64>(0)? as u64)
        })
        .map_err(|e| e.to_string())?
        .collect::<std::result::Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;

    let mut records = Vec::with_capacity(ids.len());
    for id in ids {
        if let Some(task) = sqlite_read_task(conn, id)? {
            records.push(task);
        }
    }

    let mut claimed_stmt = conn
        .prepare(
            "SELECT DISTINCT j.job_id FROM pf_imposition_task_jobs j
             INNER JOIN pf_imposition_tasks t ON t.id = j.task_id
             WHERE t.stage IN ('queued', 'running', 'completed')",
        )
        .map_err(|e| e.to_string())?;
    let claimed_job_ids: Vec<String> = claimed_stmt
        .query_map([], |r| r.get::<_, String>(0))
        .map_err(|e| e.to_string())?
        .collect::<std::result::Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;

    crate::production_imposition::ensure_store(conn)?;
    let mut partial_claims = HashMap::new();
    let mut pending = conn.prepare(
        "SELECT DISTINCT j.job_id FROM pf_imposition_task_jobs j
         JOIN production_imposition_jobs p ON p.id = j.job_id AND p.status = 'pending'
         JOIN pf_imposition_tasks t ON t.id = j.task_id
         WHERE t.stage IN ('queued', 'running', 'completed')",
    ).map_err(|e| e.to_string())?;
    let ids = pending.query_map([], |row| row.get::<_, String>(0)).map_err(|e| e.to_string())?;
    for id in ids {
        let id = id.map_err(|e| e.to_string())?;
        let claims = sqlite_job_claims(conn, &id)?;
        if !claims.whole_order {
            partial_claims.insert(id, claims.image_ids.into_iter().collect());
        }
    }

    let count_stage = |stage: &str| -> Result<usize> {
        Ok(conn
            .query_row(
                "SELECT COUNT(*) FROM pf_imposition_tasks WHERE stage = ?1",
                [stage],
                |r| r.get::<_, i64>(0),
            )
            .map_err(|e| e.to_string())? as usize)
    };

    Ok(ListTasksResult {
        records,
        total,
        page,
        page_size,
        claimed_job_ids,
        partial_claims,
        running_count: count_stage("running")?,
        queued_count: count_stage("queued")?,
        completed_count: count_stage("completed")?,
    })
}

fn sqlite_create_task(conn: &mut Connection, input: CreateTaskInput) -> Result<CreateTaskResult> {
    ensure_sqlite_tables(conn)?;
    valid_mode(&input.mode)?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let now = now_iso();

    let mut cancelled_task_ids = Vec::new();
    let mut affected_job_ids: Vec<String> = Vec::new();
    for cancel_id in &input.cancel_task_ids {
        let changed = tx
            .execute(
                "UPDATE pf_imposition_tasks
                 SET stage = 'cancelled', finished_at = ?2, notice = COALESCE(?3, notice), version = version + 1
                 WHERE id = ?1 AND stage IN ('queued', 'running')",
                params![*cancel_id as i64, now, input.cancel_notice],
            )
            .map_err(|e| e.to_string())?;
        if changed > 0 {
            cancelled_task_ids.push(*cancel_id);
            let (old_ids, _) = sqlite_load_job_links(&tx, *cancel_id)?;
            affected_job_ids.extend(old_ids);
        }
    }

    let mut accepted_ids = Vec::new();
    let mut seen = HashSet::new();
    for job_id in &input.job_ids {
        let job = input.jobs.iter().find(|job| job["id"].as_str() == Some(job_id.as_str()));
        if seen.insert(job_id) && !sqlite_job_claims(&tx, job_id)?.overlaps(job) {
            accepted_ids.push(job_id.clone());
        }
    }
    if accepted_ids.is_empty() {
        sqlite_recompute_job_statuses(&tx, &affected_job_ids)?;
        tx.commit().map_err(|e| e.to_string())?;
        return Ok(CreateTaskResult {
            created: false,
            task: None,
            cancelled_task_ids,
        });
    }

    let accepted_set: HashSet<&str> = accepted_ids.iter().map(String::as_str).collect();
    let filtered_jobs: Vec<Value> = input
        .jobs
        .into_iter()
        .filter(|job| {
            job.get("id")
                .and_then(|v| v.as_str())
                .map(|id| accepted_set.contains(id))
                .unwrap_or(false)
        })
        .collect();
    let customer_count = count_distinct_customers(&filtered_jobs);
    let jobs_json = serde_json::to_string(&filtered_jobs).map_err(|e| e.to_string())?;

    tx.execute(
        "INSERT INTO pf_imposition_tasks(
            mode, stage, source_task_id, owner_user, worker_id, customer_count, job_count,
            base_image_count, active_objective, jobs_json, version, created_at
         ) VALUES(?1, 'queued', ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 1, ?10)",
        params![
            input.mode,
            input.source_task_id.map(|v| v as i64),
            input.owner_user,
            input.worker_id,
            customer_count as i64,
            accepted_ids.len() as i64,
            input.base_image_count as i64,
            input.active_objective,
            jobs_json,
            now,
        ],
    )
    .map_err(|e| e.to_string())?;
    let task_id = tx.last_insert_rowid() as u64;

    let new_set: HashSet<&str> = input.new_job_ids.iter().map(String::as_str).collect();
    for job_id in &accepted_ids {
        let is_new = if new_set.is_empty() {
            input.mode == "append"
        } else {
            new_set.contains(job_id.as_str())
        };
        tx.execute(
            "INSERT OR IGNORE INTO pf_imposition_task_jobs(task_id, job_id, is_new_in_append) VALUES(?1, ?2, ?3)",
            params![task_id as i64, job_id, if is_new { 1 } else { 0 }],
        )
        .map_err(|e| e.to_string())?;
    }

    affected_job_ids.extend(accepted_ids.iter().cloned());
    sqlite_recompute_job_statuses(&tx, &affected_job_ids)?;
    tx.commit().map_err(|e| e.to_string())?;
    let task = sqlite_read_task(conn, task_id)?;
    Ok(CreateTaskResult {
        created: true,
        task,
        cancelled_task_ids,
    })
}

fn sqlite_merge_append(conn: &mut Connection, input: MergeAppendInput) -> Result<ImpositionTaskSummary> {
    ensure_sqlite_tables(conn)?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let existing = sqlite_read_task(&tx, input.task_id)?.ok_or("追加任务不存在")?;
    if existing.stage != "queued" || existing.mode != "append" {
        return Err("追加任务已开始或已取消，请刷新".into());
    }
    for job in &input.jobs {
        let id = job["id"].as_str().ok_or("追加订单编号无效")?;
        if !existing.job_ids.iter().any(|old| old == id)
            && sqlite_job_claims(&tx, id)?.overlaps(Some(job))
        {
            return Err("追加图片已经被其他任务认领，请刷新".into());
        }
    }
    let customer_count = count_distinct_customers(&input.jobs);
    let jobs_json = serde_json::to_string(&input.jobs).map_err(|e| e.to_string())?;
    tx.execute(
        "UPDATE pf_imposition_tasks
         SET customer_count = ?2, job_count = ?3, base_image_count = ?4, jobs_json = ?5, version = version + 1
         WHERE id = ?1 AND stage = 'queued' AND mode = 'append'",
        params![
            input.task_id as i64,
            customer_count as i64,
            input.jobs.len() as i64,
            input.base_image_count as i64,
            jobs_json,
        ],
    )
    .map_err(|e| e.to_string())?;
    for job_id in &input.new_job_ids {
        tx.execute(
            "INSERT OR IGNORE INTO pf_imposition_task_jobs(task_id, job_id, is_new_in_append) VALUES(?1, ?2, 1)",
            params![input.task_id as i64, job_id],
        )
        .map_err(|e| e.to_string())?;
    }
    sqlite_recompute_job_statuses(&tx, &input.new_job_ids)?;
    tx.commit().map_err(|e| e.to_string())?;
    sqlite_read_task(conn, input.task_id)?.ok_or_else(|| "追加任务不存在".into())
}

fn sqlite_update_status(
    conn: &mut Connection,
    input: UpdateTaskStatusInput,
) -> Result<ImpositionTaskSummary> {
    ensure_sqlite_tables(conn)?;
    valid_stage(&input.stage)?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;

    let mut existing = sqlite_read_task(&tx, input.task_id)?.ok_or_else(|| "拼版任务不存在".to_string())?;
    if input.stage == "queued" && existing.stage == "failed" {
        for job in &existing.jobs {
            let id = job["id"].as_str().ok_or("任务订单编号无效")?;
            if sqlite_job_claims(&tx, id)?.overlaps(Some(job)) {
                return Err("图片已经被其他任务认领，请刷新".into());
            }
        }
    }
    let next_jobs = input.jobs.unwrap_or(existing.jobs);
    let customer_count = count_distinct_customers(&next_jobs);
    let jobs_json = serde_json::to_string(&next_jobs).map_err(|e| e.to_string())?;
    let started_at = if input.clear_timing {
        None
    } else {
        input.started_at.or(existing.started_at)
    };
    let finished_at = if input.clear_timing {
        None
    } else {
        input.finished_at.or(existing.finished_at)
    };
    let duration_ms = if input.clear_timing {
        None
    } else {
        input.duration_ms.or(existing.duration_ms)
    };
    let error_message = if input.clear_error {
        None
    } else {
        input.error_message.or(existing.error_message)
    };
    let notice = input.notice.or(existing.notice);
    let worker_id = input.worker_id.unwrap_or(existing.worker_id);
    let base_image_count = input.base_image_count.unwrap_or(existing.base_image_count);
    let total_quantity = input.total_quantity.or(existing.total_quantity);

    tx.execute(
        "UPDATE pf_imposition_tasks
         SET stage = ?2, worker_id = ?3, started_at = ?4, finished_at = ?5, duration_ms = ?6,
             customer_count = ?7, job_count = ?8, base_image_count = ?9, total_quantity = ?10,
             jobs_json = ?11, error_message = ?12, notice = ?13, version = version + 1
         WHERE id = ?1",
        params![
            input.task_id as i64,
            input.stage,
            worker_id,
            started_at,
            finished_at,
            duration_ms,
            customer_count as i64,
            next_jobs.len() as i64,
            base_image_count as i64,
            total_quantity.map(|v| v as i64),
            jobs_json,
            error_message,
            notice,
        ],
    )
    .map_err(|e| e.to_string())?;

    let mut affected_jobs = existing.job_ids.clone();
    if let Some(job_ids) = input.job_ids {
        affected_jobs.extend(job_ids.iter().cloned());
        let new_set: HashSet<String> = existing.new_job_ids.drain(..).collect();
        tx.execute(
            "DELETE FROM pf_imposition_task_jobs WHERE task_id = ?1",
            [input.task_id as i64],
        )
        .map_err(|e| e.to_string())?;
        for job_id in job_ids {
            let is_new = new_set.contains(&job_id);
            tx.execute(
                "INSERT OR IGNORE INTO pf_imposition_task_jobs(task_id, job_id, is_new_in_append) VALUES(?1, ?2, ?3)",
                params![input.task_id as i64, job_id, if is_new { 1 } else { 0 }],
            )
            .map_err(|e| e.to_string())?;
        }
    }

    sqlite_recompute_job_statuses(&tx, &affected_jobs)?;
    tx.commit().map_err(|e| e.to_string())?;
    sqlite_read_task(conn, input.task_id)?.ok_or_else(|| "拼版任务不存在".into())
}

fn sqlite_complete_task(
    conn: &mut Connection,
    base_dir: &Path,
    input: CompleteTaskInput,
) -> Result<ImpositionTaskSummary> {
    ensure_sqlite_tables(conn)?;
    let existing = sqlite_read_task(conn, input.task_id)?.ok_or_else(|| "拼版任务不存在".to_string())?;
    let next_version = existing.version + 1;
    let (relative_path, sha256) =
        write_gzip_snapshot(base_dir, input.task_id, next_version, &input.snapshot)?;

    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| {
            remove_snapshot_best_effort(base_dir, Some(&relative_path));
            e.to_string()
        })?;

    let customer_count = count_distinct_customers(&input.jobs);
    let jobs_json = serde_json::to_string(&input.jobs).map_err(|e| e.to_string())?;
    let choices_json = serde_json::to_string(&input.choices).map_err(|e| e.to_string())?;

    let changed = tx.execute(
        "UPDATE pf_imposition_tasks
         SET stage = 'completed', finished_at = ?2, duration_ms = ?3,
             customer_count = ?4, job_count = ?5, base_image_count = ?6, total_quantity = ?7,
             sheets_used = ?8, cutting_lines = ?9, active_objective = ?10, choices_json = ?11,
             jobs_json = ?12, detail_relative_path = ?13, detail_sha256 = ?14,
             error_message = NULL, notice = COALESCE(?15, notice), version = ?16
         WHERE id = ?1 AND version = ?17 AND stage IN ('queued', 'running')",
        params![
            input.task_id as i64,
            input.finished_at,
            input.duration_ms,
            customer_count as i64,
            input.jobs.len() as i64,
            input.base_image_count as i64,
            input.total_quantity as i64,
            input.sheets_used as i64,
            input.cutting_lines as i64,
            input.active_objective,
            choices_json,
            jobs_json,
            relative_path,
            sha256,
            input.notice,
            next_version as i64,
            existing.version as i64,
        ],
    )
    .map_err(|e| {
        remove_snapshot_best_effort(base_dir, Some(&relative_path));
        e.to_string()
    })?;

    if changed != 1 {
        remove_snapshot_best_effort(base_dir, Some(&relative_path));
        return Err("任务已被修改或取消，请刷新拼版任务".into());
    }
    let old_new_set: HashSet<String> = existing.new_job_ids.into_iter().collect();
    tx.execute(
        "DELETE FROM pf_imposition_task_jobs WHERE task_id = ?1",
        [input.task_id as i64],
    )
    .map_err(|e| e.to_string())?;
    for job_id in &input.job_ids {
        tx.execute(
            "INSERT OR IGNORE INTO pf_imposition_task_jobs(task_id, job_id, is_new_in_append) VALUES(?1, ?2, ?3)",
            params![input.task_id as i64, job_id, if old_new_set.contains(job_id) { 1 } else { 0 }],
        )
        .map_err(|e| e.to_string())?;
    }

    if let Some(source_id) = input.source_task_id {
        tx.execute(
            "UPDATE pf_imposition_tasks SET appended_by_task_id = ?2, version = version + 1 WHERE id = ?1",
            params![source_id as i64, input.task_id as i64],
        )
        .map_err(|e| e.to_string())?;
    }

    let mut affected = existing.job_ids;
    affected.extend(input.job_ids.iter().cloned());
    sqlite_recompute_job_statuses(&tx, &affected)?;
    tx.commit().map_err(|e| e.to_string())?;
    sqlite_read_task(conn, input.task_id)?.ok_or_else(|| "拼版任务不存在".into())
}

fn sqlite_save_detail(
    conn: &mut Connection,
    base_dir: &Path,
    input: SaveTaskDetailInput,
) -> Result<ImpositionTaskSummary> {
    ensure_sqlite_tables(conn)?;
    let existing = sqlite_read_task(conn, input.task_id)?.ok_or_else(|| "拼版任务不存在".to_string())?;
    if existing.version != input.expected_version {
        return Err("该拼版任务已被其他窗口或用户修改，请刷新后重试".into());
    }
    let next_version = existing.version + 1;
    let (relative_path, sha256) =
        write_gzip_snapshot(base_dir, input.task_id, next_version, &input.snapshot)?;

    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| {
            remove_snapshot_best_effort(base_dir, Some(&relative_path));
            e.to_string()
        })?;
    let choices_json = serde_json::to_string(&input.choices).map_err(|e| e.to_string())?;
    let updated = tx
        .execute(
            "UPDATE pf_imposition_tasks
             SET sheets_used = ?3, cutting_lines = ?4, active_objective = ?5, choices_json = ?6,
                 detail_relative_path = ?7, detail_sha256 = ?8, version = ?9
             WHERE id = ?1 AND version = ?2",
            params![
                input.task_id as i64,
                input.expected_version as i64,
                input.sheets_used as i64,
                input.cutting_lines as i64,
                input.active_objective,
                choices_json,
                relative_path,
                sha256,
                next_version as i64,
            ],
        )
        .map_err(|e| {
            remove_snapshot_best_effort(base_dir, Some(&relative_path));
            e.to_string()
        })?;
    if updated == 0 {
        remove_snapshot_best_effort(base_dir, Some(&relative_path));
        return Err("该拼版任务已被其他窗口或用户修改，请刷新后重试".into());
    }
    tx.commit().map_err(|e| e.to_string())?;
    remove_snapshot_best_effort(base_dir, existing.detail_relative_path.as_deref());
    sqlite_read_task(conn, input.task_id)?.ok_or_else(|| "拼版任务不存在".into())
}

fn sqlite_load_detail(
    conn: &Connection,
    base_dir: &Path,
    task_id: u64,
) -> Result<LoadedTaskDetail> {
    ensure_sqlite_tables(conn)?;
    let task = sqlite_read_task(conn, task_id)?.ok_or_else(|| "拼版任务不存在".to_string())?;
    let relative = task
        .detail_relative_path
        .as_deref()
        .ok_or_else(|| "该任务尚未生成可回显的拼版详情文件".to_string())?;
    let snapshot = read_gzip_snapshot(base_dir, relative, task.detail_sha256.as_deref())?;
    Ok(LoadedTaskDetail { task, snapshot })
}

fn sqlite_recover_stale(conn: &mut Connection, worker_id: &str) -> Result<usize> {
    ensure_sqlite_tables(conn)?;
    if worker_id.trim().is_empty() {
        return Ok(0);
    }
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let affected_jobs: Vec<String> = {
        let mut stmt = tx
            .prepare(
                "SELECT DISTINCT j.job_id FROM pf_imposition_task_jobs j
                 INNER JOIN pf_imposition_tasks t ON t.id = j.task_id
                 WHERE t.stage = 'running' AND t.worker_id = ?1",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([worker_id], |r| r.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        rows.collect::<std::result::Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?
    };
    let now = now_iso();
    let changed = tx
        .execute(
            "UPDATE pf_imposition_tasks
             SET stage = 'failed', finished_at = ?2,
                 error_message = '软件异常退出或重启导致任务中断，请点击重试', version = version + 1
             WHERE stage = 'running' AND worker_id = ?1",
            params![worker_id, now],
        )
        .map_err(|e| e.to_string())?;
    if changed > 0 {
        sqlite_recompute_job_statuses(&tx, &affected_jobs)?;
    }
    // Also reconcile any historical tasks created before status sync was enabled.
    let all_linked_jobs: Vec<String> = {
        let mut stmt = tx
            .prepare("SELECT DISTINCT job_id FROM pf_imposition_task_jobs")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        rows.collect::<std::result::Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?
    };
    sqlite_recompute_job_statuses(&tx, &all_linked_jobs)?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(changed)
}

// ---------------------------------------------------------------------------
// MySQL implementation (shared cloud mode: dev & production)
// ---------------------------------------------------------------------------

fn ensure_mysql_tables(conn: &mut PooledConn) -> Result<()> {
    conn.query_drop(
        "CREATE TABLE IF NOT EXISTS pf_imposition_tasks (
            id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY COMMENT '主键ID，同时作为全局递增的拼版队列序号(#1, #2...)',
            mode VARCHAR(24) NOT NULL COMMENT '任务模式：normal(常规自动) / restart(重新开始) / continue(继续排队) / append(尾板追加)',
            stage VARCHAR(24) NOT NULL COMMENT '任务阶段：queued(排队中) / running(进行中) / completed(已完成) / cancelled(已取消) / failed(已失败)',
            source_task_id BIGINT UNSIGNED NULL COMMENT '追加来源任务ID（仅mode=append时有值，指向被追加的父任务id）',
            appended_by_task_id BIGINT UNSIGNED NULL COMMENT '被追加后的目标任务ID（父任务被后续append任务合并后回写）',
            owner_user VARCHAR(120) NOT NULL DEFAULT '' COMMENT '发起/执行该任务的用户名',
            worker_id VARCHAR(64) NOT NULL DEFAULT '' COMMENT '执行该任务的工作站唯一标识（用于崩溃恢复时仅恢复本机残留任务）',
            customer_count INT NOT NULL DEFAULT 0 COMMENT '去重后的客户数量',
            job_count INT NOT NULL DEFAULT 0 COMMENT '包含的待拼版订单数量',
            base_image_count INT NOT NULL DEFAULT 0 COMMENT '包含的基础图片种类数（未展开QT）',
            total_quantity INT NULL COMMENT '展开QT后的总生产件数',
            sheets_used INT NULL COMMENT '当前选中方案的板材总块数',
            cutting_lines INT NULL COMMENT '当前选中方案的切割线套数',
            active_objective VARCHAR(32) NOT NULL DEFAULT 'combined' COMMENT '当前选中的拼版策略：least-cutting / least-material / combined',
            choices_json TEXT NULL COMMENT '3种拼版方案摘要JSON（板材数、切割线数、状态）',
            jobs_json MEDIUMTEXT NOT NULL COMMENT '任务包含的订单摘要数组JSON（用于列表客户信息与客户弹窗展示）',
            detail_relative_path VARCHAR(512) NULL COMMENT '文件服务器详情快照相对路径（如 imposition-tasks/2026-12/task_1/snapshot.v2.json.gz）',
            detail_sha256 CHAR(64) NULL COMMENT '详情快照gzip文件的SHA-256校验值（防止文件损坏或被篡改）',
            version BIGINT UNSIGNED NOT NULL DEFAULT 1 COMMENT '乐观锁版本号，每次状态或详情修改递增，防多端并发覆盖',
            created_at VARCHAR(40) NOT NULL COMMENT '任务创建时间（ISO-8601 UTC时间字符串）',
            started_at VARCHAR(40) NULL COMMENT '开始拼版时间（ISO-8601 UTC时间字符串）',
            finished_at VARCHAR(40) NULL COMMENT '结束/取消/失败时间（ISO-8601 UTC时间字符串）',
            duration_ms BIGINT NULL COMMENT '拼版总耗时（毫秒）',
            error_message TEXT NULL COMMENT '失败原因详情（stage=failed时记录）',
            notice TEXT NULL COMMENT '任务提示说明（如拆板保留数量、中断原因或降级说明）',
            KEY idx_pf_imp_tasks_stage_id (stage, id),
            KEY idx_pf_imp_tasks_worker_stage (worker_id, stage),
            KEY idx_pf_imp_tasks_source_task (source_task_id),
            KEY idx_pf_imp_tasks_owner_created (owner_user, created_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin COMMENT='自动智能拼版任务队列主表'",
    )
    .map_err(crate::cloud::store::error)?;
    conn.query_drop(
        "CREATE TABLE IF NOT EXISTS pf_imposition_task_jobs (
            task_id BIGINT UNSIGNED NOT NULL COMMENT '关联pf_imposition_tasks.id',
            job_id VARCHAR(190) NOT NULL COMMENT '关联生产待拼版订单ID（用于防重认领与按订单反查任务）',
            is_new_in_append TINYINT(1) NOT NULL DEFAULT 0 COMMENT '是否为追加任务中新增的订单：1=新增订单，0=常规或继承自父任务订单',
            PRIMARY KEY (task_id, job_id),
            KEY idx_pf_imp_task_jobs_job_task (job_id, task_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin COMMENT='拼版任务与待拼版订单关联表（用于订单认领防重）'",
    )
    .map_err(crate::cloud::store::error)?;
    Ok(())
}

fn mysql_row_to_summary(mut row: Row) -> Result<ImpositionTaskSummary> {
    let take_req = |r: &mut Row, idx: usize| -> Result<MysqlValue> {
        r.take(idx).ok_or_else(|| format!("拼版任务字段缺失（列 {idx}）"))
    };
    let id: u64 = mysql::from_value_opt(take_req(&mut row, 0)?).map_err(|e| e.to_string())?;
    let mode: String = mysql::from_value_opt(take_req(&mut row, 1)?).map_err(|e| e.to_string())?;
    let stage: String = mysql::from_value_opt(take_req(&mut row, 2)?).map_err(|e| e.to_string())?;
    let source_task_id: Option<u64> = mysql::from_value_opt(take_req(&mut row, 3)?).map_err(|e| e.to_string())?;
    let appended_by_task_id: Option<u64> = mysql::from_value_opt(take_req(&mut row, 4)?).map_err(|e| e.to_string())?;
    let owner_user: String = mysql::from_value_opt(take_req(&mut row, 5)?).map_err(|e| e.to_string())?;
    let worker_id: String = mysql::from_value_opt(take_req(&mut row, 6)?).map_err(|e| e.to_string())?;
    let customer_count: usize = mysql::from_value_opt(take_req(&mut row, 7)?).map_err(|e| e.to_string())?;
    let job_count: usize = mysql::from_value_opt(take_req(&mut row, 8)?).map_err(|e| e.to_string())?;
    let base_image_count: usize = mysql::from_value_opt(take_req(&mut row, 9)?).map_err(|e| e.to_string())?;
    let total_quantity: Option<usize> = mysql::from_value_opt(take_req(&mut row, 10)?).map_err(|e| e.to_string())?;
    let sheets_used: Option<usize> = mysql::from_value_opt(take_req(&mut row, 11)?).map_err(|e| e.to_string())?;
    let cutting_lines: Option<usize> = mysql::from_value_opt(take_req(&mut row, 12)?).map_err(|e| e.to_string())?;
    let active_objective: String = mysql::from_value_opt(take_req(&mut row, 13)?).map_err(|e| e.to_string())?;
    let choices_raw: Option<String> = mysql::from_value_opt(take_req(&mut row, 14)?).map_err(|e| e.to_string())?;
    let jobs_raw: String = mysql::from_value_opt(take_req(&mut row, 15)?).map_err(|e| e.to_string())?;
    let detail_relative_path: Option<String> = mysql::from_value_opt(take_req(&mut row, 16)?).map_err(|e| e.to_string())?;
    let detail_sha256: Option<String> = mysql::from_value_opt(take_req(&mut row, 17)?).map_err(|e| e.to_string())?;
    let version: u64 = mysql::from_value_opt(take_req(&mut row, 18)?).map_err(|e| e.to_string())?;
    let created_at: String = mysql::from_value_opt(take_req(&mut row, 19)?).map_err(|e| e.to_string())?;
    let started_at: Option<String> = mysql::from_value_opt(take_req(&mut row, 20)?).map_err(|e| e.to_string())?;
    let finished_at: Option<String> = mysql::from_value_opt(take_req(&mut row, 21)?).map_err(|e| e.to_string())?;
    let duration_ms: Option<i64> = mysql::from_value_opt(take_req(&mut row, 22)?).map_err(|e| e.to_string())?;
    let error_message: Option<String> = mysql::from_value_opt(take_req(&mut row, 23)?).map_err(|e| e.to_string())?;
    let notice: Option<String> = mysql::from_value_opt(take_req(&mut row, 24)?).map_err(|e| e.to_string())?;

    Ok(ImpositionTaskSummary {
        id,
        queue_number: id,
        mode,
        stage,
        source_task_id,
        appended_by_task_id,
        owner_user,
        worker_id,
        customer_count,
        job_count,
        base_image_count,
        total_quantity,
        sheets_used,
        cutting_lines,
        active_objective,
        choices: choices_raw.and_then(|s| serde_json::from_str(&s).ok()),
        jobs: serde_json::from_str(&jobs_raw).unwrap_or_default(),
        job_ids: Vec::new(),
        new_job_ids: Vec::new(),
        detail_relative_path,
        detail_sha256,
        version,
        created_at,
        started_at,
        finished_at,
        duration_ms,
        error_message,
        notice,
    })
}

fn mysql_recompute_job_statuses(conn: &mut impl Queryable, job_ids: &[String]) -> Result<()> {
    if job_ids.is_empty() {
        return Ok(());
    }
    let unique: HashSet<&str> = job_ids.iter().map(String::as_str).collect();
    for job_id in unique {
        let next_status = mysql_job_claims(conn, job_id)?.status();
        conn.exec_drop(
            "UPDATE pf_records
             SET status = ?,
                 summary = JSON_SET(summary, '$.status', ?),
                 payload = JSON_SET(payload, '$.status', ?),
                 version = version + 1
             WHERE kind = 'job' AND record_key = ? AND status != 'returned' AND status != ?",
            (next_status, next_status, next_status, job_id, next_status),
        )
        .map_err(crate::cloud::store::error)?;
        conn.exec_drop(
            "UPDATE pf_records r
             INNER JOIN pf_records j ON j.kind = 'job' AND j.source_review_id = r.id
             SET r.summary = JSON_SET(r.summary, '$.impositionStatus', ?)
             WHERE r.kind = 'review' AND j.record_key = ? AND j.status != 'returned'
               AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(r.summary, '$.impositionStatus')), '') != ?",
            (next_status, job_id, next_status),
        )
        .map_err(crate::cloud::store::error)?;
    }
    Ok(())
}

fn mysql_load_job_links(conn: &mut impl Queryable, task_id: u64) -> Result<(Vec<String>, Vec<String>)> {
    let rows: Vec<(String, u8)> = conn
        .exec(
            "SELECT job_id, is_new_in_append FROM pf_imposition_task_jobs WHERE task_id = ? ORDER BY job_id ASC",
            (task_id,),
        )
        .map_err(crate::cloud::store::error)?;
    let mut all = Vec::with_capacity(rows.len());
    let mut new_only = Vec::new();
    for (job_id, is_new) in rows {
        all.push(job_id.clone());
        if is_new != 0 {
            new_only.push(job_id);
        }
    }
    Ok((all, new_only))
}

fn mysql_read_task(conn: &mut impl Queryable, task_id: u64) -> Result<Option<ImpositionTaskSummary>> {
    let row: Option<Row> = conn
        .exec_first(
            "SELECT id, mode, stage, source_task_id, appended_by_task_id, owner_user, worker_id,
                    customer_count, job_count, base_image_count, total_quantity, sheets_used,
                    cutting_lines, active_objective, choices_json, jobs_json, detail_relative_path,
                    detail_sha256, version, created_at, started_at, finished_at, duration_ms,
                    error_message, notice
             FROM pf_imposition_tasks WHERE id = ?",
            (task_id,),
        )
        .map_err(crate::cloud::store::error)?;
    let Some(row) = row else {
        return Ok(None);
    };
    let mut task = mysql_row_to_summary(row)?;
    let (all_ids, new_ids) = mysql_load_job_links(conn, task.id)?;
    task.job_ids = all_ids;
    task.new_job_ids = new_ids;
    Ok(Some(task))
}

fn mysql_list_tasks(conn: &mut PooledConn, query: &ListTasksQuery) -> Result<ListTasksResult> {
    ensure_mysql_tables(conn)?;
    let page_size = query.page_size.unwrap_or(20).clamp(1, 100);
    let total: usize = conn
        .query_first("SELECT COUNT(*) FROM pf_imposition_tasks")
        .map_err(crate::cloud::store::error)?
        .unwrap_or(0);
    let max_page = total.saturating_sub(1) / page_size + 1;
    let page = query.page.unwrap_or(1).clamp(1, max_page);
    let offset = (page - 1) * page_size;

    let rows: Vec<Row> = conn
        .exec(
            "SELECT id, mode, stage, source_task_id, appended_by_task_id, owner_user, worker_id,
                    customer_count, job_count, base_image_count, total_quantity, sheets_used,
                    cutting_lines, active_objective, choices_json, jobs_json, detail_relative_path,
                    detail_sha256, version, created_at, started_at, finished_at, duration_ms,
                    error_message, notice
             FROM pf_imposition_tasks ORDER BY id DESC LIMIT ? OFFSET ?",
            (page_size, offset),
        )
        .map_err(crate::cloud::store::error)?;

    let mut records = Vec::with_capacity(rows.len());
    for row in rows {
        let mut task = mysql_row_to_summary(row)?;
        let (all_ids, new_ids) = mysql_load_job_links(conn, task.id)?;
        task.job_ids = all_ids;
        task.new_job_ids = new_ids;
        records.push(task);
    }

    let claimed_job_ids: Vec<String> = conn
        .query(
            "SELECT DISTINCT j.job_id FROM pf_imposition_task_jobs j
             INNER JOIN pf_imposition_tasks t ON t.id = j.task_id
             WHERE t.stage IN ('queued', 'running', 'completed')",
        )
        .map_err(crate::cloud::store::error)?;

    let mut partial_claims = HashMap::new();
    let pending: Vec<String> = conn.query(
        "SELECT DISTINCT j.job_id FROM pf_imposition_task_jobs j
         JOIN pf_records p ON p.kind = 'job' AND p.record_key = j.job_id AND p.status = 'pending'
         JOIN pf_imposition_tasks t ON t.id = j.task_id
         WHERE t.stage IN ('queued', 'running', 'completed')",
    ).map_err(crate::cloud::store::error)?;
    for id in pending {
        let claims = mysql_job_claims(conn, &id)?;
        if !claims.whole_order {
            partial_claims.insert(id, claims.image_ids.into_iter().collect());
        }
    }

    let count_stage = |c: &mut PooledConn, stage: &str| -> Result<usize> {
        Ok(c.exec_first("SELECT COUNT(*) FROM pf_imposition_tasks WHERE stage = ?", (stage,))
            .map_err(crate::cloud::store::error)?
            .unwrap_or(0))
    };
    let running_count = count_stage(conn, "running")?;
    let queued_count = count_stage(conn, "queued")?;
    let completed_count = count_stage(conn, "completed")?;

    Ok(ListTasksResult {
        records,
        total,
        page,
        page_size,
        claimed_job_ids,
        partial_claims,
        running_count,
        queued_count,
        completed_count,
    })
}

fn mysql_create_task(conn: &mut PooledConn, input: CreateTaskInput) -> Result<CreateTaskResult> {
    ensure_mysql_tables(conn)?;
    valid_mode(&input.mode)?;

    mysql_with_claim_lock(conn, |conn| {
        let mut tx = conn
            .start_transaction(TxOpts::default())
            .map_err(crate::cloud::store::error)?;
        let now = now_iso();

        let mut cancelled_task_ids = Vec::new();
        let mut affected_job_ids: Vec<String> = Vec::new();
        for cancel_id in &input.cancel_task_ids {
            tx.exec_drop(
                "UPDATE pf_imposition_tasks
                 SET stage = 'cancelled', finished_at = ?, notice = COALESCE(?, notice), version = version + 1
                 WHERE id = ? AND stage IN ('queued', 'running')",
                (&now, &input.cancel_notice, *cancel_id),
            )
            .map_err(crate::cloud::store::error)?;
            if tx.affected_rows() > 0 {
                cancelled_task_ids.push(*cancel_id);
                let (old_ids, _) = mysql_load_job_links(&mut tx, *cancel_id)?;
                affected_job_ids.extend(old_ids);
            }
        }

        let mut accepted_ids = Vec::new();
        let mut seen = HashSet::new();
        for job_id in &input.job_ids {
            let job = input.jobs.iter().find(|job| job["id"].as_str() == Some(job_id.as_str()));
            if seen.insert(job_id) && !mysql_job_claims(&mut tx, job_id)?.overlaps(job) {
                accepted_ids.push(job_id.clone());
            }
        }
        if accepted_ids.is_empty() {
            mysql_recompute_job_statuses(&mut tx, &affected_job_ids)?;
            tx.commit().map_err(crate::cloud::store::error)?;
            return Ok(CreateTaskResult {
                created: false,
                task: None,
                cancelled_task_ids,
            });
        }

        let accepted_set: HashSet<&str> = accepted_ids.iter().map(String::as_str).collect();
        let filtered_jobs: Vec<Value> = input
            .jobs
            .into_iter()
            .filter(|job| {
                job.get("id")
                    .and_then(|v| v.as_str())
                    .map(|id| accepted_set.contains(id))
                    .unwrap_or(false)
            })
            .collect();
        let customer_count = count_distinct_customers(&filtered_jobs);
        let jobs_json = serde_json::to_string(&filtered_jobs).map_err(|e| e.to_string())?;

        tx.exec_drop(
            "INSERT INTO pf_imposition_tasks(
                mode, stage, source_task_id, owner_user, worker_id, customer_count, job_count,
                base_image_count, active_objective, jobs_json, version, created_at
             ) VALUES(?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)",
            (
                &input.mode,
                input.source_task_id,
                &input.owner_user,
                &input.worker_id,
                customer_count,
                accepted_ids.len(),
                input.base_image_count,
                &input.active_objective,
                &jobs_json,
                &now,
            ),
        )
        .map_err(crate::cloud::store::error)?;
        let task_id = tx.last_insert_id().ok_or("无法获取新拼版任务编号")?;

        let new_set: HashSet<&str> = input.new_job_ids.iter().map(String::as_str).collect();
        for job_id in &accepted_ids {
            let is_new = if new_set.is_empty() {
                input.mode == "append"
            } else {
                new_set.contains(job_id.as_str())
            };
            tx.exec_drop(
                "INSERT IGNORE INTO pf_imposition_task_jobs(task_id, job_id, is_new_in_append) VALUES(?, ?, ?)",
                (task_id, job_id, if is_new { 1u8 } else { 0u8 }),
            )
            .map_err(crate::cloud::store::error)?;
        }

        affected_job_ids.extend(accepted_ids.iter().cloned());
        mysql_recompute_job_statuses(&mut tx, &affected_job_ids)?;
        let task = mysql_read_task(&mut tx, task_id)?;
        tx.commit().map_err(crate::cloud::store::error)?;
        Ok(CreateTaskResult {
            created: true,
            task,
            cancelled_task_ids,
        })
    })
}

// Serialize changes to image claims and the resulting order status across PCs.
// Different pools can finish different parts of the same order concurrently.
fn mysql_with_claim_lock<T>(
    conn: &mut PooledConn,
    action: impl FnOnce(&mut PooledConn) -> Result<T>,
) -> Result<T> {
    let acquired: Option<i64> = conn
        .exec_first("SELECT GET_LOCK('pf_imposition_task_claim', 10)", ())
        .map_err(crate::cloud::store::error)?;
    if acquired != Some(1) {
        return Err("其他工作站正在创建拼版任务，请稍后重试".into());
    }

    let result = action(conn);
    let _ = conn.exec_drop("SELECT RELEASE_LOCK('pf_imposition_task_claim')", ());
    result
}

fn mysql_merge_append(conn: &mut PooledConn, input: MergeAppendInput) -> Result<ImpositionTaskSummary> {
    ensure_mysql_tables(conn)?;
    let mut tx = conn
        .start_transaction(TxOpts::default())
        .map_err(crate::cloud::store::error)?;
    let existing = mysql_read_task(&mut tx, input.task_id)?.ok_or("追加任务不存在")?;
    if existing.stage != "queued" || existing.mode != "append" {
        return Err("追加任务已开始或已取消，请刷新".into());
    }
    for job in &input.jobs {
        let id = job["id"].as_str().ok_or("追加订单编号无效")?;
        if !existing.job_ids.iter().any(|old| old == id)
            && mysql_job_claims(&mut tx, id)?.overlaps(Some(job))
        {
            return Err("追加图片已经被其他任务认领，请刷新".into());
        }
    }
    let customer_count = count_distinct_customers(&input.jobs);
    let jobs_json = serde_json::to_string(&input.jobs).map_err(|e| e.to_string())?;
    tx.exec_drop(
        "UPDATE pf_imposition_tasks
         SET customer_count = ?, job_count = ?, base_image_count = ?, jobs_json = ?, version = version + 1
         WHERE id = ? AND stage = 'queued' AND mode = 'append'",
        (
            customer_count,
            input.jobs.len(),
            input.base_image_count,
            &jobs_json,
            input.task_id,
        ),
    )
    .map_err(crate::cloud::store::error)?;
    for job_id in &input.new_job_ids {
        tx.exec_drop(
            "INSERT IGNORE INTO pf_imposition_task_jobs(task_id, job_id, is_new_in_append) VALUES(?, ?, 1)",
            (input.task_id, job_id),
        )
        .map_err(crate::cloud::store::error)?;
    }
    mysql_recompute_job_statuses(&mut tx, &input.new_job_ids)?;
    let task = mysql_read_task(&mut tx, input.task_id)?.ok_or_else(|| "追加任务不存在".to_string())?;
    tx.commit().map_err(crate::cloud::store::error)?;
    Ok(task)
}

fn mysql_update_status(
    conn: &mut PooledConn,
    input: UpdateTaskStatusInput,
) -> Result<ImpositionTaskSummary> {
    ensure_mysql_tables(conn)?;
    valid_stage(&input.stage)?;
    let mut tx = conn
        .start_transaction(TxOpts::default())
        .map_err(crate::cloud::store::error)?;
    let mut existing = mysql_read_task(&mut tx, input.task_id)?.ok_or_else(|| "拼版任务不存在".to_string())?;
    if input.stage == "queued" && existing.stage == "failed" {
        for job in &existing.jobs {
            let id = job["id"].as_str().ok_or("任务订单编号无效")?;
            if mysql_job_claims(&mut tx, id)?.overlaps(Some(job)) {
                return Err("图片已经被其他任务认领，请刷新".into());
            }
        }
    }
    let next_jobs = input.jobs.unwrap_or(existing.jobs);
    let customer_count = count_distinct_customers(&next_jobs);
    let jobs_json = serde_json::to_string(&next_jobs).map_err(|e| e.to_string())?;
    let started_at = if input.clear_timing {
        None
    } else {
        input.started_at.or(existing.started_at)
    };
    let finished_at = if input.clear_timing {
        None
    } else {
        input.finished_at.or(existing.finished_at)
    };
    let duration_ms = if input.clear_timing {
        None
    } else {
        input.duration_ms.or(existing.duration_ms)
    };
    let error_message = if input.clear_error {
        None
    } else {
        input.error_message.or(existing.error_message)
    };
    let notice = input.notice.or(existing.notice);
    let worker_id = input.worker_id.unwrap_or(existing.worker_id);
    let base_image_count = input.base_image_count.unwrap_or(existing.base_image_count);
    let total_quantity = input.total_quantity.or(existing.total_quantity);

    tx.exec_drop(
        "UPDATE pf_imposition_tasks
         SET stage = ?, worker_id = ?, started_at = ?, finished_at = ?, duration_ms = ?,
             customer_count = ?, job_count = ?, base_image_count = ?, total_quantity = ?,
             jobs_json = ?, error_message = ?, notice = ?, version = version + 1
         WHERE id = ?",
        Params::Positional(vec![
            MysqlValue::from(input.stage),
            MysqlValue::from(worker_id),
            MysqlValue::from(started_at),
            MysqlValue::from(finished_at),
            MysqlValue::from(duration_ms),
            MysqlValue::from(customer_count),
            MysqlValue::from(next_jobs.len()),
            MysqlValue::from(base_image_count),
            MysqlValue::from(total_quantity),
            MysqlValue::from(jobs_json),
            MysqlValue::from(error_message),
            MysqlValue::from(notice),
            MysqlValue::from(input.task_id),
        ]),
    )
    .map_err(crate::cloud::store::error)?;

    let mut affected_jobs = existing.job_ids.clone();
    if let Some(job_ids) = input.job_ids {
        affected_jobs.extend(job_ids.iter().cloned());
        let new_set: HashSet<String> = existing.new_job_ids.drain(..).collect();
        tx.exec_drop(
            "DELETE FROM pf_imposition_task_jobs WHERE task_id = ?",
            (input.task_id,),
        )
        .map_err(crate::cloud::store::error)?;
        for job_id in job_ids {
            let is_new = new_set.contains(&job_id);
            tx.exec_drop(
                "INSERT IGNORE INTO pf_imposition_task_jobs(task_id, job_id, is_new_in_append) VALUES(?, ?, ?)",
                (input.task_id, job_id, if is_new { 1u8 } else { 0u8 }),
            )
            .map_err(crate::cloud::store::error)?;
        }
    }

    mysql_recompute_job_statuses(&mut tx, &affected_jobs)?;
    let task = mysql_read_task(&mut tx, input.task_id)?.ok_or_else(|| "拼版任务不存在".to_string())?;
    tx.commit().map_err(crate::cloud::store::error)?;
    Ok(task)
}

fn mysql_complete_task(
    conn: &mut PooledConn,
    base_dir: &Path,
    input: CompleteTaskInput,
) -> Result<ImpositionTaskSummary> {
    ensure_mysql_tables(conn)?;
    let existing = mysql_read_task(conn, input.task_id)?.ok_or_else(|| "拼版任务不存在".to_string())?;
    let next_version = existing.version + 1;
    let (relative_path, sha256) =
        write_gzip_snapshot(base_dir, input.task_id, next_version, &input.snapshot)?;

    // Keep SMB writes outside the database claim lock.
    let result = mysql_with_claim_lock(conn, |conn| {
        mysql_commit_pool_result(conn, existing, input, &relative_path, &sha256)
    });
    if result.is_err() {
        remove_snapshot_best_effort(base_dir, Some(&relative_path));
    }
    result
}

fn mysql_commit_pool_result(
    conn: &mut PooledConn,
    existing: ImpositionTaskSummary,
    input: CompleteTaskInput,
    relative_path: &str,
    sha256: &str,
) -> Result<ImpositionTaskSummary> {
    let next_version = existing.version + 1;
    let mut tx = conn.start_transaction(TxOpts::default()).map_err(crate::cloud::store::error)?;
    let customer_count = count_distinct_customers(&input.jobs);
    let jobs_json = serde_json::to_string(&input.jobs).map_err(|e| e.to_string())?;
    let choices_json = serde_json::to_string(&input.choices).map_err(|e| e.to_string())?;

    tx.exec_drop(
        "UPDATE pf_imposition_tasks
         SET stage = 'completed', finished_at = ?, duration_ms = ?,
             customer_count = ?, job_count = ?, base_image_count = ?, total_quantity = ?,
             sheets_used = ?, cutting_lines = ?, active_objective = ?, choices_json = ?,
             jobs_json = ?, detail_relative_path = ?, detail_sha256 = ?,
             error_message = NULL, notice = COALESCE(?, notice), version = ?
         WHERE id = ? AND version = ? AND stage IN ('queued', 'running')",
        Params::Positional(vec![
            MysqlValue::from(&input.finished_at),
            MysqlValue::from(input.duration_ms),
            MysqlValue::from(customer_count),
            MysqlValue::from(input.jobs.len()),
            MysqlValue::from(input.base_image_count),
            MysqlValue::from(input.total_quantity),
            MysqlValue::from(input.sheets_used),
            MysqlValue::from(input.cutting_lines),
            MysqlValue::from(&input.active_objective),
            MysqlValue::from(&choices_json),
            MysqlValue::from(&jobs_json),
            MysqlValue::from(relative_path),
            MysqlValue::from(sha256),
            MysqlValue::from(&input.notice),
            MysqlValue::from(next_version),
            MysqlValue::from(input.task_id),
            MysqlValue::from(existing.version),
        ]),
    )
    .map_err(crate::cloud::store::error)?;
    if tx.affected_rows() != 1 {
        return Err("任务已被修改或取消，请刷新拼版任务".into());
    }

    let old_new_set: HashSet<String> = existing.new_job_ids.into_iter().collect();
    tx.exec_drop(
        "DELETE FROM pf_imposition_task_jobs WHERE task_id = ?",
        (input.task_id,),
    )
    .map_err(crate::cloud::store::error)?;
    for job_id in &input.job_ids {
        tx.exec_drop(
            "INSERT IGNORE INTO pf_imposition_task_jobs(task_id, job_id, is_new_in_append) VALUES(?, ?, ?)",
            (input.task_id, job_id, if old_new_set.contains(job_id) { 1u8 } else { 0u8 }),
        )
        .map_err(crate::cloud::store::error)?;
    }

    if let Some(source_id) = input.source_task_id {
        tx.exec_drop(
            "UPDATE pf_imposition_tasks SET appended_by_task_id = ?, version = version + 1 WHERE id = ?",
            (input.task_id, source_id),
        )
        .map_err(crate::cloud::store::error)?;
    }

    let mut affected = existing.job_ids;
    affected.extend(input.job_ids.iter().cloned());
    mysql_recompute_job_statuses(&mut tx, &affected)?;
    let task = mysql_read_task(&mut tx, input.task_id)?.ok_or_else(|| "拼版任务不存在".to_string())?;
    tx.commit().map_err(crate::cloud::store::error)?;
    Ok(task)
}

fn mysql_save_detail(
    conn: &mut PooledConn,
    base_dir: &Path,
    input: SaveTaskDetailInput,
) -> Result<ImpositionTaskSummary> {
    ensure_mysql_tables(conn)?;
    let existing = mysql_read_task(conn, input.task_id)?.ok_or_else(|| "拼版任务不存在".to_string())?;
    if existing.version != input.expected_version {
        return Err("该拼版任务已被其他窗口或用户修改，请刷新后重试".into());
    }
    let next_version = existing.version + 1;
    let (relative_path, sha256) =
        write_gzip_snapshot(base_dir, input.task_id, next_version, &input.snapshot)?;

    let mut tx = conn.start_transaction(TxOpts::default()).map_err(|e| {
        remove_snapshot_best_effort(base_dir, Some(&relative_path));
        crate::cloud::store::error(e)
    })?;
    let choices_json = serde_json::to_string(&input.choices).map_err(|e| e.to_string())?;
    tx.exec_drop(
        "UPDATE pf_imposition_tasks
         SET sheets_used = ?, cutting_lines = ?, active_objective = ?, choices_json = ?,
             detail_relative_path = ?, detail_sha256 = ?, version = ?
         WHERE id = ? AND version = ?",
        (
            input.sheets_used,
            input.cutting_lines,
            &input.active_objective,
            &choices_json,
            &relative_path,
            &sha256,
            next_version,
            input.task_id,
            input.expected_version,
        ),
    )
    .map_err(|e| {
        remove_snapshot_best_effort(base_dir, Some(&relative_path));
        crate::cloud::store::error(e)
    })?;
    if tx.affected_rows() == 0 {
        remove_snapshot_best_effort(base_dir, Some(&relative_path));
        return Err("该拼版任务已被其他窗口或用户修改，请刷新后重试".into());
    }
    let task = mysql_read_task(&mut tx, input.task_id)?.ok_or_else(|| "拼版任务不存在".to_string())?;
    tx.commit().map_err(crate::cloud::store::error)?;
    remove_snapshot_best_effort(base_dir, existing.detail_relative_path.as_deref());
    Ok(task)
}

fn mysql_load_detail(
    conn: &mut PooledConn,
    base_dir: &Path,
    task_id: u64,
) -> Result<LoadedTaskDetail> {
    ensure_mysql_tables(conn)?;
    let task = mysql_read_task(conn, task_id)?.ok_or_else(|| "拼版任务不存在".to_string())?;
    let relative = task
        .detail_relative_path
        .as_deref()
        .ok_or_else(|| "该任务尚未生成可回显的拼版详情文件".to_string())?;
    let snapshot = read_gzip_snapshot(base_dir, relative, task.detail_sha256.as_deref())?;
    Ok(LoadedTaskDetail { task, snapshot })
}

fn mysql_recover_stale(conn: &mut PooledConn, worker_id: &str) -> Result<usize> {
    ensure_mysql_tables(conn)?;
    if worker_id.trim().is_empty() {
        return Ok(0);
    }
    let mut tx = conn
        .start_transaction(TxOpts::default())
        .map_err(crate::cloud::store::error)?;
    let affected_jobs: Vec<String> = tx
        .exec(
            "SELECT DISTINCT j.job_id FROM pf_imposition_task_jobs j
             INNER JOIN pf_imposition_tasks t ON t.id = j.task_id
             WHERE t.stage = 'running' AND t.worker_id = ?",
            (worker_id,),
        )
        .map_err(crate::cloud::store::error)?;
    let now = now_iso();
    tx.exec_drop(
        "UPDATE pf_imposition_tasks
         SET stage = 'failed', finished_at = ?,
             error_message = '软件异常退出或重启导致任务中断，请点击重试', version = version + 1
         WHERE stage = 'running' AND worker_id = ?",
        (&now, worker_id),
    )
    .map_err(crate::cloud::store::error)?;
    let changed = tx.affected_rows() as usize;
    if changed > 0 {
        mysql_recompute_job_statuses(&mut tx, &affected_jobs)?;
    }
    // Also reconcile any historical tasks created before status sync was enabled.
    let all_linked_jobs: Vec<String> = tx
        .query("SELECT DISTINCT job_id FROM pf_imposition_task_jobs")
        .map_err(crate::cloud::store::error)?;
    mysql_recompute_job_statuses(&mut tx, &all_linked_jobs)?;
    tx.commit().map_err(crate::cloud::store::error)?;
    Ok(changed)
}

// ---------------------------------------------------------------------------
// Tauri commands (auto-dispatches between shared MySQL+SMB and local SQLite)
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn list_imposition_tasks(
    app: tauri::AppHandle,
    query: Option<ListTasksQuery>,
) -> Result<ListTasksResult> {
    let query = query.unwrap_or_default();
    tauri::async_runtime::spawn_blocking(move || match crate::cloud::config::load()? {
        Some(env) => mysql_list_tasks(&mut crate::cloud::store::connect(&env)?, &query),
        None => sqlite_list_tasks(&crate::database(&app)?, &query),
    })
    .await
    .map_err(|e| format!("读取拼版任务列表失败：{e}"))?
}

#[tauri::command]
pub async fn create_imposition_task(
    app: tauri::AppHandle,
    input: CreateTaskInput,
) -> Result<CreateTaskResult> {
    tauri::async_runtime::spawn_blocking(move || match crate::cloud::config::load()? {
        Some(env) => mysql_create_task(&mut crate::cloud::store::connect(&env)?, input),
        None => sqlite_create_task(&mut crate::database(&app)?, input),
    })
    .await
    .map_err(|e| format!("创建拼版任务失败：{e}"))?
}

#[tauri::command]
pub async fn merge_append_imposition_task(
    app: tauri::AppHandle,
    input: MergeAppendInput,
) -> Result<ImpositionTaskSummary> {
    tauri::async_runtime::spawn_blocking(move || match crate::cloud::config::load()? {
        Some(env) => mysql_with_claim_lock(&mut crate::cloud::store::connect(&env)?, |conn| {
            mysql_merge_append(conn, input)
        }),
        None => sqlite_merge_append(&mut crate::database(&app)?, input),
    })
    .await
    .map_err(|e| format!("合并追加拼版任务失败：{e}"))?
}

#[tauri::command]
pub async fn update_imposition_task_status(
    app: tauri::AppHandle,
    input: UpdateTaskStatusInput,
) -> Result<ImpositionTaskSummary> {
    tauri::async_runtime::spawn_blocking(move || match crate::cloud::config::load()? {
        Some(env) => {
            mysql_with_claim_lock(&mut crate::cloud::store::connect(&env)?, |conn| {
                mysql_update_status(conn, input)
            })
        }
        None => sqlite_update_status(&mut crate::database(&app)?, input),
    })
    .await
    .map_err(|e| format!("更新拼版任务状态失败：{e}"))?
}

#[tauri::command]
pub async fn complete_imposition_task(
    app: tauri::AppHandle,
    input: CompleteTaskInput,
) -> Result<ImpositionTaskSummary> {
    tauri::async_runtime::spawn_blocking(move || match crate::cloud::config::load()? {
        Some(env) => {
            let base_dir = shared_tasks_base_dir(&env.storage_root);
            mysql_complete_task(&mut crate::cloud::store::connect(&env)?, &base_dir, input)
        }
        None => {
            let base_dir = crate::project_data_dir();
            sqlite_complete_task(&mut crate::database(&app)?, &base_dir, input)
        }
    })
    .await
    .map_err(|e| format!("保存拼版任务结果失败：{e}"))?
}

#[tauri::command]
pub async fn load_imposition_task_detail(
    app: tauri::AppHandle,
    task_id: u64,
) -> Result<LoadedTaskDetail> {
    tauri::async_runtime::spawn_blocking(move || match crate::cloud::config::load()? {
        Some(env) => {
            let base_dir = shared_tasks_base_dir(&env.storage_root);
            mysql_load_detail(&mut crate::cloud::store::connect(&env)?, &base_dir, task_id)
        }
        None => {
            let base_dir = crate::project_data_dir();
            sqlite_load_detail(&crate::database(&app)?, &base_dir, task_id)
        }
    })
    .await
    .map_err(|e| format!("读取拼版任务详情失败：{e}"))?
}

#[tauri::command]
pub async fn save_imposition_task_detail(
    app: tauri::AppHandle,
    input: SaveTaskDetailInput,
) -> Result<ImpositionTaskSummary> {
    tauri::async_runtime::spawn_blocking(move || match crate::cloud::config::load()? {
        Some(env) => {
            let base_dir = shared_tasks_base_dir(&env.storage_root);
            mysql_save_detail(&mut crate::cloud::store::connect(&env)?, &base_dir, input)
        }
        None => {
            let base_dir = crate::project_data_dir();
            sqlite_save_detail(&mut crate::database(&app)?, &base_dir, input)
        }
    })
    .await
    .map_err(|e| format!("保存拼版任务修改失败：{e}"))?
}

#[tauri::command]
pub async fn recover_stale_imposition_tasks(
    app: tauri::AppHandle,
    worker_id: String,
) -> Result<usize> {
    tauri::async_runtime::spawn_blocking(move || match crate::cloud::config::load()? {
        Some(env) => mysql_recover_stale(&mut crate::cloud::store::connect(&env)?, &worker_id),
        None => sqlite_recover_stale(&mut crate::database(&app)?, &worker_id),
    })
    .await
    .map_err(|e| format!("恢复异常中断的拼版任务失败：{e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn shared_root_maps_svg_history_to_sibling_env_root() {
        let dev = shared_tasks_base_dir(Path::new(
            r"\\192.168.0.66\电商文件\printFlow\dev\SVGhistory",
        ));
        assert_eq!(dev, PathBuf::from(r"\\192.168.0.66\电商文件\printFlow\dev"));

        let prod = shared_tasks_base_dir(Path::new(
            r"\\192.168.0.66\电商文件\printFlow\production\SVGhistory",
        ));
        assert_eq!(
            prod,
            PathBuf::from(r"\\192.168.0.66\电商文件\printFlow\production")
        );
    }

    #[test]
    fn sqlite_splits_pool_claims_and_completes_only_after_all_images() {
        let mut conn = Connection::open_in_memory().unwrap();
        crate::production_imposition::ensure_store(&conn).unwrap();
        conn.execute(
            "INSERT INTO production_imposition_jobs VALUES
             ('shared-job', 'review', 'customer', '', 'now', 'paid', 'pending', 2, '[]')",
            [],
        ).unwrap();
        let create = |conn: &mut Connection, pool: &str, image: &str| {
            let input = serde_json::from_value(json!({
                "mode": "normal", "jobIds": ["shared-job"], "baseImageCount": 1,
                "jobs": [{
                    "id": "shared-job", "poolId": pool,
                    "poolImageIds": [image], "sourceImageCount": 2
                }]
            })).unwrap();
            sqlite_create_task(conn, input).unwrap()
        };
        let first = create(&mut conn, "clear", "a").task.unwrap();
        assert!(!create(&mut conn, "other", "a").created);
        let list = sqlite_list_tasks(&conn, ListTasksQuery { page: None, page_size: None }).unwrap();
        assert_eq!(list.partial_claims["shared-job"], vec!["a"]);
        let second = create(&mut conn, "glue", "b").task.unwrap();
        let set_stage = |conn: &mut Connection, id: u64, stage: &str| {
            let input = serde_json::from_value(json!({ "taskId": id, "stage": stage })).unwrap();
            sqlite_update_status(conn, input).unwrap();
            conn.query_row("SELECT status FROM production_imposition_jobs", [], |row| {
                row.get::<_, String>(0)
            }).unwrap()
        };
        assert_eq!(set_stage(&mut conn, first.id, "completed"), "imposing");
        assert_eq!(set_stage(&mut conn, second.id, "failed"), "pending");
        assert_eq!(set_stage(&mut conn, second.id, "queued"), "imposing");
        assert_eq!(set_stage(&mut conn, second.id, "completed"), "completed");
    }

    #[test]
    fn sqlite_lifecycle_gzip_snapshot_optimistic_lock_and_claim_dedupe() {
        let mut conn = Connection::open_in_memory().unwrap();
        let temp = tempfile::tempdir().unwrap();
        let base_dir = temp.path();

        let job1 = json!({
            "id": "job-1",
            "customerName": "客户A",
            "output": "C:/a.pdf",
            "submittedAt": "2026-12-03T10:00:00Z",
            "paymentStatus": "paid",
            "status": "pending",
            "imageCount": 2
        });

        let created = sqlite_create_task(
            &mut conn,
            CreateTaskInput {
                mode: "normal".into(),
                source_task_id: None,
                owner_user: "xd".into(),
                worker_id: "pc-1".into(),
                jobs: vec![job1.clone()],
                job_ids: vec!["job-1".into()],
                new_job_ids: vec![],
                base_image_count: 2,
                active_objective: "combined".into(),
                cancel_task_ids: vec![],
                cancel_notice: None,
            },
        )
        .unwrap();
        assert!(created.created);
        let task = created.task.unwrap();
        assert_eq!(task.id, 1);
        assert_eq!(task.stage, "queued");
        assert_eq!(task.customer_count, 1);

        // Concurrent PC trying to claim the exact same job-1 gets created = false.
        let duplicate = sqlite_create_task(
            &mut conn,
            CreateTaskInput {
                mode: "normal".into(),
                source_task_id: None,
                owner_user: "other".into(),
                worker_id: "pc-2".into(),
                jobs: vec![job1.clone()],
                job_ids: vec!["job-1".into()],
                new_job_ids: vec![],
                base_image_count: 2,
                active_objective: "combined".into(),
                cancel_task_ids: vec![],
                cancel_notice: None,
            },
        )
        .unwrap();
        assert!(!duplicate.created);

        // Complete task -> writes .json.gz and stores relative path + sha256.
        let snapshot_v1 = json!({
            "schemaVersion": 1,
            "activeObjective": "combined",
            "plansByObjective": {
                "combined": { "placements": [{ "id": "job-1::img", "sheetIndex": 0, "xMm": 10, "yMm": 12, "widthMm": 50, "heightMm": 50, "rotationDeg": 0 }] }
            }
        });
        let completed = sqlite_complete_task(
            &mut conn,
            base_dir,
            CompleteTaskInput {
                task_id: task.id,
                finished_at: "2026-12-03T10:01:00Z".into(),
                duration_ms: 15_000,
                base_image_count: 2,
                total_quantity: 20,
                sheets_used: 2,
                cutting_lines: 1,
                active_objective: "combined".into(),
                choices: json!([{ "objective": "combined", "status": "ready", "sheetsUsed": 2, "cuttingLines": 1 }]),
                jobs: vec![job1],
                job_ids: vec!["job-1".into()],
                source_task_id: None,
                notice: None,
                snapshot: snapshot_v1.clone(),
            },
        )
        .unwrap();
        assert_eq!(completed.stage, "completed");
        assert_eq!(completed.version, 2);
        assert!(completed
            .detail_relative_path
            .as_deref()
            .unwrap()
            .ends_with(".json.gz"));

        let loaded = sqlite_load_detail(&conn, base_dir, task.id).unwrap();
        assert_eq!(loaded.snapshot, snapshot_v1);

        // Optimistic lock rejects stale version 1.
        let conflict = sqlite_save_detail(
            &mut conn,
            base_dir,
            SaveTaskDetailInput {
                task_id: task.id,
                expected_version: 1,
                sheets_used: 2,
                cutting_lines: 1,
                active_objective: "combined".into(),
                choices: json!([]),
                snapshot: json!({ "schemaVersion": 1, "edited": true }),
            },
        );
        assert!(conflict.is_err());

        // Saving with current version 2 succeeds, increments to 3, and replaces snapshot.
        let saved = sqlite_save_detail(
            &mut conn,
            base_dir,
            SaveTaskDetailInput {
                task_id: task.id,
                expected_version: 2,
                sheets_used: 2,
                cutting_lines: 2,
                active_objective: "least-material".into(),
                choices: json!([]),
                snapshot: json!({ "schemaVersion": 1, "edited": true }),
            },
        )
        .unwrap();
        assert_eq!(saved.version, 3);
        let reloaded = sqlite_load_detail(&conn, base_dir, task.id).unwrap();
        assert_eq!(reloaded.snapshot["edited"], json!(true));
    }

    #[test]
    fn recovers_only_own_worker_stale_running_tasks() {
        let mut conn = Connection::open_in_memory().unwrap();
        let job = json!({ "id": "job-r1", "customerName": "客户R" });
        let t1 = sqlite_create_task(
            &mut conn,
            CreateTaskInput {
                mode: "normal".into(),
                source_task_id: None,
                owner_user: "xd".into(),
                worker_id: "pc-A".into(),
                jobs: vec![job.clone()],
                job_ids: vec!["job-r1".into()],
                new_job_ids: vec![],
                base_image_count: 1,
                active_objective: "combined".into(),
                cancel_task_ids: vec![],
                cancel_notice: None,
            },
        )
        .unwrap()
        .task
        .unwrap();
        sqlite_update_status(
            &mut conn,
            UpdateTaskStatusInput {
                task_id: t1.id,
                stage: "running".into(),
                worker_id: Some("pc-A".into()),
                started_at: Some("2026-12-03T10:00:00Z".into()),
                finished_at: None,
                duration_ms: None,
                base_image_count: None,
                total_quantity: None,
                jobs: None,
                job_ids: None,
                error_message: None,
                notice: None,
                clear_error: false,
                clear_timing: false,
            },
        )
        .unwrap();

        // Different worker must not touch pc-A's running task.
        assert_eq!(sqlite_recover_stale(&mut conn, "pc-B").unwrap(), 0);
        assert_eq!(sqlite_read_task(&conn, t1.id).unwrap().unwrap().stage, "running");

        // Same worker restarting recovers its own orphaned running task.
        assert_eq!(sqlite_recover_stale(&mut conn, "pc-A").unwrap(), 1);
        assert_eq!(sqlite_read_task(&conn, t1.id).unwrap().unwrap().stage, "failed");
    }

    #[test]
    fn syncs_production_job_status_pending_imposing_completed_and_cancel_revert() {
        let mut conn = Connection::open_in_memory().unwrap();
        let temp = tempfile::tempdir().unwrap();
        crate::production_imposition::ensure_store(&conn).unwrap();
        conn.execute(
            "INSERT INTO production_imposition_jobs(id, source_review_id, customer_name, output, submitted_at, payment_status, status, image_count, images)
             VALUES('job-s1', 'rev-s1', '客户S', 'C:/s.pdf', '2026-12-04T01:00:00Z', 'paid', 'pending', 1, '[]')",
            [],
        )
        .unwrap();

        let status_of = |c: &Connection| -> String {
            c.query_row(
                "SELECT status FROM production_imposition_jobs WHERE id = 'job-s1'",
                [],
                |r| r.get(0),
            )
            .unwrap()
        };
        assert_eq!(status_of(&conn), "pending");

        let job = json!({ "id": "job-s1", "customerName": "客户S" });
        let t1 = sqlite_create_task(
            &mut conn,
            CreateTaskInput {
                mode: "normal".into(),
                source_task_id: None,
                owner_user: "xd".into(),
                worker_id: "pc-1".into(),
                jobs: vec![job.clone()],
                job_ids: vec!["job-s1".into()],
                new_job_ids: vec![],
                base_image_count: 1,
                active_objective: "combined".into(),
                cancel_task_ids: vec![],
                cancel_notice: None,
            },
        )
        .unwrap()
        .task
        .unwrap();
        assert_eq!(status_of(&conn), "imposing");

        // Manual cancel reverts job back to pending
        sqlite_update_status(
            &mut conn,
            UpdateTaskStatusInput {
                task_id: t1.id,
                stage: "cancelled".into(),
                worker_id: None,
                started_at: None,
                finished_at: Some("2026-12-04T01:01:00Z".into()),
                duration_ms: Some(1000),
                base_image_count: None,
                total_quantity: None,
                jobs: None,
                job_ids: None,
                error_message: None,
                notice: Some("用户手动取消".into()),
                clear_error: false,
                clear_timing: false,
            },
        )
        .unwrap();
        assert_eq!(status_of(&conn), "pending");

        // Re-create -> imposing -> complete -> completed
        let t2 = sqlite_create_task(
            &mut conn,
            CreateTaskInput {
                mode: "normal".into(),
                source_task_id: None,
                owner_user: "xd".into(),
                worker_id: "pc-1".into(),
                jobs: vec![job.clone()],
                job_ids: vec!["job-s1".into()],
                new_job_ids: vec![],
                base_image_count: 1,
                active_objective: "combined".into(),
                cancel_task_ids: vec![],
                cancel_notice: None,
            },
        )
        .unwrap()
        .task
        .unwrap();
        assert_eq!(status_of(&conn), "imposing");

        sqlite_complete_task(
            &mut conn,
            temp.path(),
            CompleteTaskInput {
                task_id: t2.id,
                finished_at: "2026-12-04T01:02:00Z".into(),
                duration_ms: 5000,
                base_image_count: 1,
                total_quantity: 5,
                sheets_used: 1,
                cutting_lines: 1,
                active_objective: "combined".into(),
                choices: json!([]),
                jobs: vec![job],
                job_ids: vec!["job-s1".into()],
                source_task_id: None,
                notice: None,
                snapshot: json!({ "schemaVersion": 1 }),
            },
        )
        .unwrap();
        assert_eq!(status_of(&conn), "completed");
    }
}
