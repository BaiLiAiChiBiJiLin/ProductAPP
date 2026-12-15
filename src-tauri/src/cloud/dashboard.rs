use super::store::{error, json_value, Result, SessionUser};
use chrono::{DateTime, Duration, Local, NaiveDate};
use mysql::{prelude::Queryable, PooledConn};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

#[derive(Clone, Copy, PartialEq, Eq)]
enum StageId {
    Editing,
    Review,
    Classify,
    Queued,
    Imposing,
    CutQueue,
    CutProgram,
}

impl StageId {
    fn as_str(self) -> &'static str {
        match self {
            Self::Editing => "editing",
            Self::Review => "review",
            Self::Classify => "classify",
            Self::Queued => "queued",
            Self::Imposing => "imposing",
            Self::CutQueue => "cut-queue",
            Self::CutProgram => "cut-program",
        }
    }

    fn role(self) -> &'static str {
        match self {
            Self::Editing => "image-edit",
            Self::Review => "schematic",
            Self::Classify | Self::Queued | Self::Imposing => "imposition",
            Self::CutQueue | Self::CutProgram => "cutting",
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Editing => "订单图片编辑",
            Self::Review => "示意图审核",
            Self::Classify => "拼版池 · 待归池",
            Self::Queued => "拼版池 · 待拼版",
            Self::Imposing => "拼版中",
            Self::CutQueue => "切割 · 待导入 DXF",
            Self::CutProgram => "切割编程 · 待导出 NC",
        }
    }
}

struct StageStat {
    id: StageId,
    count: usize,
    oldest: Option<DateTime<Local>>,
}

impl StageStat {
    fn new(id: StageId) -> Self {
        Self {
            id,
            count: 0,
            oldest: None,
        }
    }

    fn push(&mut self, ts: Option<DateTime<Local>>) {
        self.count += 1;
        if let Some(ts) = ts {
            self.oldest = Some(match self.oldest {
                Some(prev) if prev <= ts => prev,
                _ => ts,
            });
        }
    }

    fn to_json(&self, now: DateTime<Local>) -> Value {
        json!({
            "id": self.id.as_str(),
            "role": self.id.role(),
            "label": self.id.label(),
            "count": self.count,
            "wait": if self.count == 0 {
                "—".to_string()
            } else {
                format_wait(self.oldest, now)
            },
        })
    }
}

struct AttentionItem {
    stage: StageId,
    label: &'static str,
    subject: String,
    detail: String,
    urgency: &'static str,
}

impl AttentionItem {
    fn to_json(&self) -> Value {
        json!({
            "stage": self.stage.as_str(),
            "label": self.label,
            "subject": self.subject,
            "detail": self.detail,
            "urgency": self.urgency,
        })
    }
}

fn parse_local_ts(raw: &str) -> Option<DateTime<Local>> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    DateTime::parse_from_rfc3339(trimmed)
        .ok()
        .map(|dt| dt.with_timezone(&Local))
}

fn format_wait(oldest: Option<DateTime<Local>>, now: DateTime<Local>) -> String {
    let Some(ts) = oldest else {
        return "—".to_string();
    };
    let mins = now.signed_duration_since(ts).num_minutes().max(0);
    if mins < 1 {
        return "1 分钟内".to_string();
    }
    if mins < 60 {
        return format!("{mins} 分钟");
    }
    let hours = mins / 60;
    let rem_mins = mins % 60;
    if hours < 24 {
        return if rem_mins == 0 {
            format!("{hours} 小时")
        } else {
            format!("{hours} 小时 {rem_mins} 分钟")
        };
    }
    let days = hours / 24;
    let rem_hours = hours % 24;
    if rem_hours == 0 {
        format!("{days} 天")
    } else {
        format!("{days} 天 {rem_hours} 小时")
    }
}

fn short_output(summary: &Value) -> String {
    let raw = summary["output"].as_str().unwrap_or("").trim();
    if raw.is_empty() {
        return String::new();
    }
    raw.rsplit(['/', '\\']).next().unwrap_or(raw).to_string()
}

fn format_subject(customer: &str, output: &str, fallback: &str) -> String {
    let name = if customer.trim().is_empty() {
        "未填写客户"
    } else {
        customer.trim()
    };
    if output.is_empty() {
        if fallback.is_empty() {
            name.to_string()
        } else {
            format!("{name} · {fallback}")
        }
    } else {
        format!("{name} · {output}")
    }
}

fn payment_label(summary: &Value) -> &'static str {
    if summary["paymentStatus"].as_str() == Some("paid") {
        "已付款"
    } else {
        "未付款"
    }
}

fn table_exists(conn: &mut PooledConn, table_name: &str) -> Result<bool> {
    let count: u64 = conn
        .exec_first(
            "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name=?",
            (table_name,),
        )
        .map_err(error)?
        .unwrap_or(0);
    Ok(count > 0)
}

pub fn load(conn: &mut PooledConn, user: &SessionUser) -> Result<Value> {
    let scope = if user.is_admin {
        "overall".to_string()
    } else {
        let role: Option<String> = conn
            .exec_first::<Option<String>, _, _>(
                "SELECT dashboard_role FROM `user` WHERE id=?",
                (&user.id,),
            )
            .map_err(error)?
            .flatten();
        match role.as_deref() {
            Some(r @ ("image-edit" | "schematic" | "imposition" | "cutting")) => r.to_string(),
            _ => return Ok(Value::Null),
        }
    };

    let now = Local::now();
    let today_date = now.date_naive();
    let dates: Vec<NaiveDate> = (0..7)
        .rev()
        .map(|offset| today_date - Duration::days(offset))
        .collect();

    if matches!(scope.as_str(), "image-edit" | "cutting") {
        let stages: Vec<Value> = if scope == "image-edit" {
            vec![StageStat::new(StageId::Editing).to_json(now)]
        } else {
            vec![
                StageStat::new(StageId::CutQueue).to_json(now),
                StageStat::new(StageId::CutProgram).to_json(now),
            ]
        };
        let trend: Vec<Value> = dates
            .iter()
            .map(|d| {
                json!({
                    "date": d.format("%m/%d").to_string(),
                    "added": 0,
                    "finished": 0,
                    "pending": 0,
                })
            })
            .collect();
        let today = trend.last().cloned().unwrap_or_else(|| json!({}));
        let (start, finish) = if scope == "image-edit" {
            ("本地图片编辑工作区", "导出至示意图")
        } else {
            ("本地 DXF 切割编程", "导出 NC 加工文件")
        };
        return Ok(json!({
            "scope": scope,
            "localOnly": true,
            "stages": stages,
            "attention": [],
            "trend": trend,
            "today": today,
            "mostBacklogged": stages.first().cloned(),
            "start": start,
            "finish": finish,
            "refreshedAt": now.to_rfc3339(),
        }));
    }

    // 1. Reviews (schematic review queue)
    let review_rows: Vec<(String, String, String, String, Option<String>)> = conn
        .query(
            "SELECT r.record_key, r.name, r.saved_at, CAST(r.summary AS CHAR), j.status \
             FROM pf_records r \
             LEFT JOIN pf_records j ON j.kind='job' AND j.source_review_id=r.id \
             WHERE r.kind='review' \
             ORDER BY r.saved_at ASC, r.id ASC",
        )
        .map_err(error)?;

    let mut review_stat = StageStat::new(StageId::Review);
    let mut returned_attention: Vec<AttentionItem> = Vec::new();
    let mut pending_review_attention: Vec<AttentionItem> = Vec::new();
    let mut review_added_by_day: HashMap<NaiveDate, usize> = HashMap::new();

    for (key, name, saved_at, summary_raw, job_status) in &review_rows {
        let ts = parse_local_ts(saved_at);
        if let Some(d) = ts.map(|dt| dt.date_naive()) {
            *review_added_by_day.entry(d).or_insert(0) += 1;
        }
        let is_returned = job_status.as_deref() == Some("returned");
        let is_unsubmitted = job_status.is_none();
        if is_returned || is_unsubmitted {
            review_stat.push(ts);
            let summary = json_value(summary_raw.clone()).unwrap_or_else(|_| json!({}));
            let output = short_output(&summary);
            let subject = format_subject(name, &output, key);
            if is_returned || summary["returned"].as_bool() == Some(true) {
                if returned_attention.len() < 6 {
                    returned_attention.push(AttentionItem {
                        stage: StageId::Review,
                        label: "被退回",
                        subject,
                        detail: "已从拼版退回，需修改后重新提交".to_string(),
                        urgency: "high",
                    });
                }
            } else if pending_review_attention.len() < 5 {
                let imgs = summary["imageCount"].as_u64().unwrap_or(0);
                let wait = format_wait(ts, now);
                pending_review_attention.push(AttentionItem {
                    stage: StageId::Review,
                    label: "示意图待审核",
                    subject,
                    detail: format!("{} · {} 图 · 已等待 {}", payment_label(&summary), imgs, wait),
                    urgency: "watch",
                });
            }
        }
    }

    // 2. Jobs (imposition orders)
    let job_rows: Vec<(String, String, String, String, String)> = conn
        .query(
            "SELECT record_key, name, saved_at, status, CAST(summary AS CHAR) \
             FROM pf_records \
             WHERE kind='job' AND status IN ('pending','imposing','completed') \
             ORDER BY saved_at ASC, id ASC",
        )
        .map_err(error)?;

    // 3. Pools (to tell 待归池 vs 待拼版)
    let pools_raw: Option<String> = conn
        .query_first("SELECT CAST(payload AS CHAR) FROM pf_records WHERE kind='pools' AND record_key='pools:shared'")
        .map_err(error)?;
    let mut pooled_job_ids: HashSet<String> = HashSet::new();
    if let Some(raw) = pools_raw {
        if let Ok(Value::Array(pools)) = json_value(raw) {
            for pool in pools {
                if let Some(keys) = pool["imageKeys"].as_array() {
                    for key in keys {
                        if let Some(s) = key.as_str() {
                            if let Some((job_id, _)) = s.split_once("::") {
                                pooled_job_ids.insert(job_id.to_string());
                            }
                        }
                    }
                }
            }
        }
    }

    // 4. Imposition tasks (queued / running / completed / failed)
    let mut job_task_stage: HashMap<String, String> = HashMap::new();
    let mut job_completed_date: HashMap<String, NaiveDate> = HashMap::new();
    let mut failed_task_attention: Vec<AttentionItem> = Vec::new();

    if table_exists(conn, "pf_imposition_tasks")? && table_exists(conn, "pf_imposition_task_jobs")? {
        let task_links: Vec<(String, String, Option<String>, String)> = conn
            .query(
                "SELECT tj.job_id, t.stage, t.finished_at, t.created_at \
                 FROM pf_imposition_task_jobs tj \
                 JOIN pf_imposition_tasks t ON t.id = tj.task_id \
                 WHERE t.stage IN ('queued','running','completed')",
            )
            .map_err(error)?;

        let priority = |s: &str| match s {
            "completed" => 3,
            "running" => 2,
            "queued" => 1,
            _ => 0,
        };

        for (job_id, stage, finished_at, created_at) in task_links {
            let replace = job_task_stage
                .get(&job_id)
                .is_none_or(|prev| priority(&stage) >= priority(prev));
            if replace {
                job_task_stage.insert(job_id.clone(), stage.clone());
            }
            if stage == "completed" {
                let ts = finished_at
                    .as_deref()
                    .and_then(parse_local_ts)
                    .or_else(|| parse_local_ts(&created_at));
                if let Some(d) = ts.map(|dt| dt.date_naive()) {
                    job_completed_date.entry(job_id).or_insert(d);
                }
            }
        }

        let failed_tasks: Vec<(u64, String, Option<String>)> = conn
            .query(
                "SELECT id, jobs_json, error_message \
                 FROM pf_imposition_tasks \
                 WHERE stage='failed' \
                 ORDER BY id DESC LIMIT 5",
            )
            .map_err(error)?;
        for (task_id, jobs_json, err_msg) in failed_tasks {
            let mut customers: Vec<String> = Vec::new();
            if let Ok(Value::Array(items)) = json_value(jobs_json) {
                for item in items {
                    if let Some(name) = item["customerName"].as_str() {
                        let trimmed = name.trim();
                        if !trimmed.is_empty() && !customers.iter().any(|c| c == trimmed) {
                            customers.push(trimmed.to_string());
                        }
                    }
                }
            }
            let subject = if customers.is_empty() {
                format!("自动拼版任务 #{task_id}")
            } else {
                format!("{} · 任务 #{task_id}", customers.join("、"))
            };
            let detail = err_msg
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("拼版执行失败，请检查图稿后重试")
                .chars()
                .take(80)
                .collect::<String>();
            failed_task_attention.push(AttentionItem {
                stage: StageId::Queued,
                label: "拼版失败",
                subject,
                detail,
                urgency: "high",
            });
        }
    }

    let mut classify_stat = StageStat::new(StageId::Classify);
    let mut queued_stat = StageStat::new(StageId::Queued);
    let mut imposing_stat = StageStat::new(StageId::Imposing);
    let mut classify_attention: Vec<AttentionItem> = Vec::new();
    let mut job_added_by_day: HashMap<NaiveDate, usize> = HashMap::new();
    let mut job_finished_by_day: HashMap<NaiveDate, usize> = HashMap::new();

    for (key, name, saved_at, status, summary_raw) in &job_rows {
        let ts = parse_local_ts(saved_at);
        if let Some(d) = ts.map(|dt| dt.date_naive()) {
            *job_added_by_day.entry(d).or_insert(0) += 1;
        }
        let task_stage = job_task_stage.get(key).map(String::as_str);
        if status == "completed" || task_stage == Some("completed") {
            let done_date = job_completed_date
                .get(key)
                .copied()
                .or_else(|| ts.map(|dt| dt.date_naive()));
            if let Some(d) = done_date {
                *job_finished_by_day.entry(d).or_insert(0) += 1;
            }
            continue;
        }
        if status == "imposing" || task_stage == Some("running") {
            imposing_stat.push(ts);
            continue;
        }
        if task_stage == Some("queued") || pooled_job_ids.contains(key) {
            queued_stat.push(ts);
            continue;
        }
        classify_stat.push(ts);
        if classify_attention.len() < 5 {
            let summary = json_value(summary_raw.clone()).unwrap_or_else(|_| json!({}));
            let output = short_output(&summary);
            let imgs = summary["imageCount"].as_u64().unwrap_or(0);
            let wait = format_wait(ts, now);
            classify_attention.push(AttentionItem {
                stage: StageId::Classify,
                label: "待归池",
                subject: format_subject(name, &output, key),
                detail: format!("{} · {} 图 · 已等待 {}", payment_label(&summary), imgs, wait),
                urgency: "watch",
            });
        }
    }

    let (scoped_stats, attention_items, added_map, finished_map, start, finish) =
        match scope.as_str() {
            "schematic" => {
                let mut items = returned_attention;
                items.extend(pending_review_attention);
                (
                    vec![review_stat],
                    items,
                    review_added_by_day,
                    job_added_by_day,
                    "保存示意图审核",
                    "已提交拼版",
                )
            }
            "imposition" => {
                let mut items = failed_task_attention;
                items.extend(classify_attention);
                (
                    vec![classify_stat, queued_stat, imposing_stat],
                    items,
                    job_added_by_day,
                    job_finished_by_day,
                    "收到待拼版批次",
                    "拼版已完成",
                )
            }
            _ => {
                let mut items = failed_task_attention;
                items.extend(returned_attention);
                items.extend(classify_attention);
                items.extend(pending_review_attention);
                (
                    vec![review_stat, classify_stat, queued_stat, imposing_stat],
                    items,
                    review_added_by_day,
                    job_finished_by_day,
                    "进入示意图审核",
                    "拼版已完成",
                )
            }
        };

    let current_pending: usize = scoped_stats.iter().map(|s| s.count).sum();
    let day_pairs: Vec<(NaiveDate, usize, usize)> = dates
        .iter()
        .map(|d| {
            (
                *d,
                *added_map.get(d).unwrap_or(&0),
                *finished_map.get(d).unwrap_or(&0),
            )
        })
        .collect();

    let trend: Vec<Value> = day_pairs
        .iter()
        .enumerate()
        .map(|(index, (d, added, finished))| {
            let pending = day_pairs[index + 1..]
                .iter()
                .fold(current_pending as isize, |acc, (_, later_a, later_f)| {
                    acc - (*later_a as isize) + (*later_f as isize)
                })
                .max(0) as usize;
            json!({
                "date": d.format("%m/%d").to_string(),
                "added": added,
                "finished": finished,
                "pending": pending,
            })
        })
        .collect();

    let today = trend.last().cloned().unwrap_or_else(|| json!({}));
    let most_backlogged = scoped_stats
        .iter()
        .max_by_key(|s| s.count)
        .map(|s| s.to_json(now));
    let stages_json: Vec<Value> = scoped_stats.iter().map(|s| s.to_json(now)).collect();
    let attention_json: Vec<Value> = attention_items.iter().map(AttentionItem::to_json).collect();

    Ok(json!({
        "scope": scope,
        "localOnly": false,
        "stages": stages_json,
        "attention": attention_json,
        "trend": trend,
        "today": today,
        "mostBacklogged": most_backlogged,
        "start": start,
        "finish": finish,
        "refreshedAt": now.to_rfc3339(),
    }))
}
