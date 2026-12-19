//! Shared business storage. SQLite remains local-only; cloud snapshots use
//! MySQL transactions and immutable SMB resources, never a shared SQLite file.
mod admin_auth;
mod batches;
pub mod config;
mod dashboard;
mod local_cleanup;
mod migration;
mod request;
mod resources;
mod reviews;
mod review_snapshot;
mod schema_upgrade;
pub mod store;
use mysql::{prelude::Queryable, AccessMode, IsolationLevel, TxOpts};
use serde_json::{json, Value};
use std::{fs, path::PathBuf};
use store::{error, required, text, Result};
use tauri::Manager;

fn traced<T>(command: &str, stage: &str, action: impl FnOnce() -> Result<T>) -> Result<T> {
    let started = std::time::Instant::now();
    let result = action();
    // Command names are caller-provided too. Log only the fixed write allowlist;
    // errors/payloads can contain local paths, business data and credentials.
    let command = if mutating(command) {
        command
    } else {
        "read_or_setup"
    };
    let elapsed = started.elapsed().as_millis();
    if result.is_err() {
        log::warn!(target: "printflow::cloud", "command={command} stage={stage} elapsed_ms={elapsed} outcome=failed");
    } else if elapsed >= 1_000 {
        log::info!(target: "printflow::cloud", "command={command} stage={stage} elapsed_ms={elapsed} outcome=ok");
    }
    result
}

#[tauri::command]
pub fn storage_mode() -> Result<config::Mode> {
    config::mode()
}

/// Keep transient original-artwork caching separate when the active cloud
/// identity/environment changes, without querying MySQL for every thumbnail.
pub(crate) fn artwork_cache_scope(app: &tauri::AppHandle) -> Result<String> {
    let Some(env) = config::load()? else { return Ok("local".into()); };
    let path = identity_path(app, &env)?;
    let identity = fs::read(&path).map_err(|_| "请先设置用户名并连接云数据库")?;
    Ok(resources::hash(&[path.to_string_lossy().as_bytes(), &identity].concat()))
}

pub(crate) fn source_artwork(app: &tauri::AppHandle, batch_id: &str, asset_id: &str) -> Result<String> {
    let env = config::load()?.ok_or("未启用共享存储")?;
    let mut conn = store::connect(&env)?;
    let user = current_user(app, &env, &mut conn)?;
    let batch = batches::get(&mut conn, batch_id, &user, false)?;
    let reference = batch.value["assets"].as_array().into_iter().flatten().find(|asset| asset["id"] == asset_id)
        .and_then(|asset| asset["storagePath"].as_str()).ok_or("批次图片不存在")?;
    String::from_utf8(resources::read(&mut conn, &env, reference)?).map_err(|_| "原图编码错误".into())
}

pub(crate) fn source_artwork_path(app: &tauri::AppHandle, batch_id: &str, asset_id: &str) -> Result<(PathBuf,String)> {
    let env = config::load()?.ok_or("未启用共享存储")?;
    let mut conn = store::connect(&env)?;
    let user = current_user(app, &env, &mut conn)?;
    let batch = batches::get(&mut conn, batch_id, &user, false)?;
    let reference = batch.value["assets"].as_array().into_iter().flatten().find(|asset|asset["id"]==asset_id)
        .and_then(|asset|asset["storagePath"].as_str()).ok_or("批次图片不存在")?;
    let path = resources::path(&mut conn,&env,reference)?;
    let hash = reference.strip_prefix(resources::FILE).ok_or("不是共享资源引用")?;
    Ok((path,hash.to_owned()))
}

pub(crate) fn snapshot_artwork(app: &tauri::AppHandle, reference: &crate::artwork_source::Snapshot) -> Result<Vec<u8>> {
    let env = config::load()?.ok_or("未启用共享存储")?;
    let mut conn = store::connect(&env)?;
    current_user(app, &env, &mut conn)?;
    let record = reviews::get(&mut conn, &reference.id, false)?;
    let mut refs = std::collections::BTreeSet::new();
    resources::references(&record.value, &mut refs);
    if !refs.contains(&reference.resource_id) { return Err("资源不属于当前审核快照".into()); }
    resources::read(&mut conn, &env, &format!("{}{}",resources::TEXT,reference.resource_id))
}

pub(crate) fn snapshot_artwork_path(app: &tauri::AppHandle, reference: &crate::artwork_source::Snapshot) -> Result<(PathBuf,String)> {
    let env = config::load()?.ok_or("未启用共享存储")?;
    let mut conn = store::connect(&env)?;
    current_user(app, &env, &mut conn)?;
    let record = reviews::get(&mut conn, &reference.id, false)?;
    let mut refs = std::collections::BTreeSet::new();
    resources::references(&record.value, &mut refs);
    if !refs.contains(&reference.resource_id) { return Err("资源不属于当前审核快照".into()); }
    let path = resources::path(&mut conn,&env,&format!("{}{}",resources::TEXT,reference.resource_id))?;
    Ok((path,reference.resource_id.clone()))
}

#[tauri::command]
pub async fn cloud_resource(
    app: tauri::AppHandle,
    command: String,
    args: Value,
) -> Result<tauri::ipc::Response> {
    tauri::async_runtime::spawn_blocking(move || {
        let env = config::load()?.ok_or("未启用共享存储")?;
        let mut conn = store::connect(&env)?;
        let user = current_user(&app, &env, &mut conn)?;
        let reference = if command == "load_batch_asset_svg" {
            let batch = batches::get(&mut conn, required(&args, "batchId")?, &user, false)?;
            batch.value["assets"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|a| a["id"] == args["assetId"])
                .and_then(|a| a["storagePath"].as_str())
                .ok_or("批次图片不存在")?
                .to_owned()
        } else if command == "load_schematic_review_resource" {
            let review = reviews::get(&mut conn, required(&args, "id")?, false)?;
            let resource = required(&args, "resourceId")?;
            let mut refs = std::collections::BTreeSet::new();
            resources::references(&review.value, &mut refs);
            if !refs.contains(resource) {
                return Err("资源不属于当前审核快照".into());
            }
            format!("{}{resource}", resources::TEXT)
        } else {
            return Err("不支持的资源请求".into());
        };
        Ok(tauri::ipc::Response::new(resources::read(
            &mut conn, &env, &reference,
        )?))
    })
    .await
    .map_err(|_| "资源读取任务异常结束")?
}

pub(crate) fn is_current_user_admin(
    app: &tauri::AppHandle,
    env: &config::Environment,
    conn: &mut impl Queryable,
) -> bool {
    current_user(app, env, conn).is_ok_and(|user| user.is_admin)
}

fn identity_path(app: &tauri::AppHandle, env: &config::Environment) -> Result<PathBuf> {
    let root = app
        .path()
        .app_data_dir()
        .map_err(|_| "无法读取用户配置目录")?;
    fs::create_dir_all(&root).map_err(|_| "无法创建用户配置目录")?;
    Ok(root.join(format!(
        "cloud-user-v2-{}.json",
        &resources::hash(format!("{}:{}", env.database.host, env.database.name).as_bytes())[..16]
    )))
}
fn current_user(
    app: &tauri::AppHandle,
    env: &config::Environment,
    conn: &mut impl Queryable,
) -> Result<store::SessionUser> {
    let value: Value = serde_json::from_slice(
        &fs::read(identity_path(app, env)?).map_err(|_| "请先设置用户名并连接云数据库")?,
    )
    .map_err(|_| "用户配置无效，请重新设置用户名")?;
    let id = required(&value, "id")?;
    let admin_token = value["adminToken"].as_str();
    let row: Option<(String, String, bool, Option<String>)> = conn
        .exec_first(
            "SELECT CAST(id AS CHAR),name,is_admin,admin_passphrase_hash FROM `user` WHERE id=? AND active=TRUE",
            (id,),
        )
        .map_err(error)?;
    let (id, name, is_admin, hash) =
        row.ok_or_else(|| "当前用户不存在或已停用，请重新设置用户名".to_owned())?;
    if is_admin {
        let valid = match (admin_token, hash.as_deref()) {
            (Some(token), Some(stored)) => admin_auth::verify_session_token(token, stored),
            _ => false,
        };
        if !valid {
            return Err(format!(
                "{}管理员身份已失效或口令已更新，请重新输入管理员口令",
                admin_auth::PASSPHRASE_REQUIRED_PREFIX
            ));
        }
    }
    Ok(store::SessionUser { id, name, is_admin })
}
fn logout(app: &tauri::AppHandle, env: &config::Environment) -> Result<Value> {
    let path = identity_path(app, env)?;
    if path.exists() {
        fs::remove_file(&path).map_err(|_| "无法清除本机用户绑定")?;
    }
    Ok(json!({"loggedOut": true}))
}
fn register(
    app: &tauri::AppHandle,
    env: &config::Environment,
    conn: &mut impl Queryable,
    name: &str,
    admin_passphrase: Option<&str>,
) -> Result<Value> {
    let name = name.trim();
    if name.is_empty() || name.chars().count() > 30 || name.chars().any(char::is_control) {
        return Err("请填写 1 至 30 个字符的用户名".into());
    }
    let path = identity_path(app, env)?;
    let saved_identity = fs::read(&path)
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok());
    let previous = saved_identity
        .as_ref()
        .and_then(|v| v["id"].as_str().map(str::to_owned));
    let previous_token = saved_identity
        .as_ref()
        .and_then(|v| v["adminToken"].as_str().map(str::to_owned));
    let existing: Option<(String, bool, Option<String>)> = conn
        .exec_first(
            "SELECT CAST(id AS CHAR),is_admin,admin_passphrase_hash FROM `user` WHERE name=? AND active=TRUE",
            (name,),
        )
        .map_err(error)?;

    // Target is a super-admin account: require passphrase or a valid cached token.
    if let Some((existing_id, true, stored_hash)) = existing {
        let Some(stored_hash) = stored_hash.filter(|h| admin_auth::is_valid_hash_format(h)) else {
            return Err("管理员账号尚未配置口令，请先在数据库设置口令哈希".into());
        };
        let token = if let Some(passphrase) = admin_passphrase.filter(|p| !p.is_empty()) {
            admin_auth::verify_passphrase(passphrase, &stored_hash)?
        } else if previous.as_deref() == Some(existing_id.as_str())
            && previous_token
                .as_deref()
                .is_some_and(|token| admin_auth::verify_session_token(token, &stored_hash))
        {
            previous_token.unwrap()
        } else {
            return Err(format!(
                "{}该账号为超级管理员，请输入管理员口令",
                admin_auth::PASSPHRASE_REQUIRED_PREFIX
            ));
        };
        let value = json!({"id":existing_id,"name":name,"adminToken":token});
        fs::write(path, value.to_string()).map_err(|_| "无法保存本机用户绑定")?;
        return Ok(json!(env.storage_root.to_string_lossy()));
    }

    // Never allow renaming a bound super-admin account into a regular user name.
    if let Some(prev_id) = previous.as_deref() {
        let prev_is_admin: Option<bool> = conn
            .exec_first(
                "SELECT is_admin FROM `user` WHERE id=? AND active=TRUE",
                (prev_id,),
            )
            .map_err(error)?;
        if prev_is_admin == Some(true) {
            return Err("当前已登录超级管理员账号，如需切换为普通用户请先点击「退出管理员」".into());
        }
    }

    let existing_id = existing.map(|(id, _, _)| id);
    let id = match (previous, existing_id) {
        (Some(id), Some(existing)) if id != existing => {
            return Err("该用户名已被其他用户使用，请换一个名称".into())
        }
        (Some(id), _) => {
            let present: Option<String> = conn
                .exec_first(
                    "SELECT CAST(id AS CHAR) FROM `user` WHERE id=? AND active=TRUE",
                    (&id,),
                )
                .map_err(error)?;
            if present.is_none() {
                return Err("已绑定的云端用户不可用，请联系管理员".into());
            }
            conn.exec_drop("UPDATE `user` SET name=? WHERE id=?", (name, &id))
                .map_err(error)?;
            id
        }
        (None, Some(id)) => id,
        (None, None) => {
            conn.exec_drop("INSERT INTO `user`(name) VALUES(?)", (name,))
                .map_err(error)?;
            conn.query_first::<u64, _>("SELECT LAST_INSERT_ID()")
                .map_err(error)?
                .ok_or("无法取得用户编号")?
                .to_string()
        }
    };
    let value = json!({"id":id,"name":name});
    fs::write(path, value.to_string()).map_err(|_| "无法保存本机用户绑定")?;
    Ok(json!(env.storage_root.to_string_lossy()))
}

fn dashboard_users(
    conn: &mut impl Queryable,
    user: &store::SessionUser,
    command: &str,
    args: &Value,
) -> Result<Value> {
    if !user.is_admin {
        return Err("只有超级管理员可以分配看板岗位".into());
    }
    if command == "list_dashboard_users" {
        let rows: Vec<(String, String, Option<String>)> = conn
            .query("SELECT CAST(id AS CHAR),name,dashboard_role FROM `user` WHERE active=TRUE AND is_admin=FALSE ORDER BY name,id")
            .map_err(error)?;
        return Ok(json!(rows
            .into_iter()
            .map(|(id, name, role)| json!({"id":id,"name":name,"dashboardRole":role}))
            .collect::<Vec<_>>()));
    }
    let id = required(args, "id")?
        .parse::<u64>()
        .map_err(|_| "无效的用户编号")?;
    let role = match args.get("dashboardRole") {
        Some(Value::Null) => None,
        Some(Value::String(role))
            if matches!(
                role.as_str(),
                "image-edit" | "schematic" | "imposition" | "cutting"
            ) =>
        {
            Some(role.as_str())
        }
        _ => return Err("无效的看板岗位".into()),
    };
    conn.exec_drop(
        "UPDATE `user` SET dashboard_role=? WHERE id=? AND active=TRUE AND is_admin=FALSE",
        (role, id),
    )
    .map_err(error)?;
    let active_employee: Option<u64> = conn
        .exec_first(
            "SELECT id FROM `user` WHERE id=? AND active=TRUE AND is_admin=FALSE",
            (id,),
        )
        .map_err(error)?;
    if active_employee.is_none() {
        return Err("该用户已停用或已是管理员，请刷新用户列表".into());
    }
    Ok(json!(null))
}

#[tauri::command]
pub async fn cloud_operation(
    app: tauri::AppHandle,
    command: String,
    args: Value,
    expected_version: Option<u64>,
    request_id: Option<String>,
) -> Result<Value> {
    tauri::async_runtime::spawn_blocking(move || {
        let env = traced(&command, "configuration", config::load)?.ok_or("当前未启用共享模式")?;
        if command == "logout_shared_user" {
            return logout(&app, &env);
        }
        let mut conn = traced(&command, "connection", || store::connect(&env))?;
        if command == "initialize_shared_user" {
            return register(
                &app,
                &env,
                &mut conn,
                required(&args, "userName")?,
                args["adminPassphrase"].as_str(),
            );
        }
        let user = traced(&command, "identity", || current_user(&app, &env, &mut conn))?;
        match command.as_str() {
            "get_cloud_user_profile" => {
                let role: Option<String> = conn
                    .exec_first::<Option<String>, _, _>(
                        "SELECT dashboard_role FROM `user` WHERE id=?",
                        (&user.id,),
                    )
                    .map_err(error)?
                    .flatten();
                return Ok(json!({"id":user.id,"name":user.name,"isAdmin":user.is_admin,"dashboardRole":role}));
            }
            "list_dashboard_users" | "save_dashboard_user_role" => {
                return dashboard_users(&mut conn, &user, &command, &args);
            }
            "get_work_dashboard" => {
                let options = TxOpts::default()
                    .set_access_mode(Some(AccessMode::ReadOnly))
                    .set_isolation_level(Some(IsolationLevel::RepeatableRead))
                    .set_with_consistent_snapshot(true);
                let mut snapshot = conn.start_transaction(options).map_err(error)?;
                let result = dashboard::load(&mut snapshot, &user)?;
                snapshot.commit().map_err(error)?;
                return Ok(result);
            }
            _ => {}
        }
        if command == "preview_cloud_migration" {
            return migration::preview(&crate::database(&app)?);
        }
        if command == "migrate_local_data" {
            return store::exclusive(&mut conn, |conn| {
                migration::migrate_and_cleanup(conn, &env, &user, &crate::database(&app)?, &args)
            });
        }
        if command == "delete_local_data" {
            return migration::delete_local(&env, &crate::database(&app)?, &args);
        }
        if command == "cleanup_cloud_resources" {
            return store::exclusive(&mut conn, |conn| resources::cleanup(conn, &env));
        }
        if let Some(kind) = match command.as_str() {
            "list_batches" => Some("batch"),
            "list_schematic_reviews" => Some("review"),
            "list_pending_impositions" => Some("job"),
            _ => None,
        } {
            let mut result = store::list(&mut conn, kind, &user, &args)?;
            resources::manifest_paths(&mut conn, &env, &mut result)?;
            return Ok(result);
        }
        if !mutating(&command) {
            return dispatch(
                &mut conn,
                &env,
                &user,
                &command,
                &args,
                expected_version.unwrap_or(0),
                "",
            );
        }
        traced(&command, "write", || {
            store::exclusive(&mut conn, |conn| {
                execute_request(
                    conn,
                    &env,
                    &user,
                    &command,
                    &args,
                    expected_version.unwrap_or(0),
                    request_id,
                    |args| {
                        traced(&command, "prepare", || {
                            let mut args = args.clone();
                            if command == "save_batch" {
                                let mut assets: Vec<crate::assets::Asset> =
                                    serde_json::from_value(args["assets"].clone())
                                        .map_err(|_| "图片资产格式错误")?;
                                crate::finish_matching::fill(
                                    &mut assets,
                                    &crate::finish_catalog(&app)?,
                                )?;
                                args["assets"] =
                                    serde_json::to_value(assets).map_err(|_| "图片资产格式错误")?;
                            }
                            Ok(args)
                        })
                    },
                )
            })
        })
    })
    .await
    .map_err(|_| "云端操作任务异常结束")?
}

pub fn mutating(command: &str) -> bool {
    matches!(
        command,
        "save_batch"
            | "delete_batch"
            | "delete_asset"
            | "send_shared_batch"
            | "save_schematic_review"
            | "delete_schematic_review"
            | "update_schematic_review_payment_status"
            | "submit_schematic_review_to_imposition"
            | "return_imposition_to_review"
            | "update_imposition_image_quantity"
            | "update_imposition_image_quantities"
            | "save_cloud_pools"
    )
}

pub fn dispatch(
    conn: &mut impl Queryable,
    env: &config::Environment,
    user: &store::SessionUser,
    command: &str,
    args: &Value,
    expected: u64,
    request: &str,
) -> Result<Value> {
    match command {
        "save_batch" => batches::save(conn, env, user, args, expected),
        "load_batch" => batches::load(conn, env, user, required(args, "id")?),
        "load_batch_asset_svg" => batches::artwork(conn, env, user, args),
        "load_batch_asset_preview" => {
            let batch = batches::get(conn, required(args, "batchId")?, user, false)?;
            let asset = batch.value["assets"].as_array().into_iter().flatten()
                .find(|asset| asset["id"] == args["assetId"]).ok_or("批次图片不存在")?;
            let reference = required(asset, "storagePath")?;
            let path = resources::path(conn, env, reference)?;
            let expected = reference.strip_prefix(resources::FILE).ok_or("不是共享资源引用")?;
            let edge = args["maxEdgePx"].as_u64().unwrap_or(256).clamp(128, 512) as u32;
            Ok(json!(crate::asset_previews::from_path(&path, edge, Some(expected))?))
        }
        "load_batch_thumbnails" => batches::thumbnails(conn, env, user, required(args, "id")?),
        "delete_batch" => batches::delete(conn, user, required(args, "id")?, expected),
        "delete_asset" => {
            let id = required(args, "batchId")?;
            let Some(batch) = store::read(conn, "batch", id, true)? else {
                if expected == 0 {
                    return Ok(json!({"version":0}));
                }
                return Err("历史批次已删除，请刷新列表".into());
            };
            store::owned_or_admin(&batch, user)?;
            store::check_version(Some(&batch), expected)?;
            let mut value = batch.value;
            value["assets"]
                .as_array_mut()
                .ok_or("批次内容错误")?
                .retain(|a| a["id"] != args["id"]);
            if value["assets"].as_array().unwrap().is_empty() {
                store::remove(conn, "batch", id)?;
                Ok(json!({"version":0}))
            } else {
                batches::save(conn, env, user, &value, expected)
            }
        }
        "list_shared_transfer_users" => {
            let names: Vec<String> = if user.is_admin {
                conn.query("SELECT name FROM `user` WHERE active=TRUE ORDER BY name")
                    .map_err(error)?
            } else {
                conn.exec(
                    "SELECT name FROM `user` WHERE active=TRUE AND id<>? ORDER BY name",
                    (&user.id,),
                )
                .map_err(error)?
            };
            Ok(json!(names))
        }
        "shared_transfer_directory" => Ok(json!(env.storage_root.to_string_lossy())),
        "preview_shared_batch_transfer" => {
            let batch = batches::get(conn, required(args, "batchId")?, user, false)?;
            Ok(
                json!({"assetCount":batch.summary["assetCount"],"reviewCount":0,"jobCount":0,"shared":true,"version":batch.version}),
            )
        }
        "send_shared_batch" => batches::transfer(conn, user, args, expected, request),
        "refresh_shared_transfers" => {
            Ok(json!({"imported":0,"finalized":0,"errors":[],"shared":true}))
        }
        "save_schematic_review" => reviews::save(conn, env, args, expected),
        "load_schematic_review" => reviews::load(conn, env, user, required(args, "id")?),
        "load_schematic_review_resource" => reviews::resource(
            conn,
            env,
            required(args, "id")?,
            required(args, "resourceId")?,
        ),
        "delete_schematic_review" => reviews::delete(conn, required(args, "id")?, expected),
        "update_schematic_review_payment_status" => reviews::payment(
            conn,
            required(args, "id")?,
            required(args, "paymentStatus")?,
        ),
        "submit_schematic_review_to_imposition" => reviews::submit(
            conn,
            env,
            required(args, "id")?,
            required(args, "paymentStatus")?,
            expected,
        ),
        "load_imposition_job" => {
            let record = store::read(conn, "job", required(args, "id")?, false)?
                .ok_or("生产拼版记录不存在")?;
            let mut value = record.value;
            resources::hydrate(conn, env, &mut value, true)?;
            value["version"] = json!(record.version);
            Ok(value)
        }
        "return_imposition_to_review"
        | "update_imposition_image_quantity"
        | "update_imposition_image_quantities" => {
            let value = reviews::change_job(
                conn,
                args,
                expected,
                command == "return_imposition_to_review",
            )?;
            Ok(value)
        }
        "load_cloud_pools" => {
            let record = store::read(conn, "pools", "shared", false)?;
            Ok(record
                .map(|r| json!({"pools":r.value,"version":r.version}))
                .unwrap_or(json!({"pools":[],"version":0})))
        }
        "save_cloud_pools" => {
            let old = store::read(conn, "pools", "shared", true)?;
            store::check_version(old.as_ref(), expected)?;
            validate_pools(&args["pools"])?;
            store::write(
                conn,
                "pools",
                "shared",
                None,
                expected + 1,
                &args["pools"],
                &json!({"savedAt":store::now()}),
            )?;
            Ok(json!({"version":expected+1}))
        }
        "load_storage_settings" => Ok(
            json!({"historyDirectory":env.storage_root,"defaultHistoryDirectory":env.storage_root,"shared":true,"configPath":config::path()?}),
        ),
        "check_shared_storage" => {
            fs::create_dir_all(&env.storage_root)
                .map_err(|_| "共享目录不可写，请检查网络和共享权限")?;
            let probe = env
                .storage_root
                .join(format!(".printflow-probe-{}", store::uuid(conn)?));
            let result = (|| -> Result<Value> {
                use std::io::Write;
                let mut file = fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(&probe)
                    .map_err(|_| "共享目录不可写")?;
                file.write_all(b"PrintFlow")
                    .and_then(|_| file.sync_all())
                    .map_err(|_| "共享目录写入失败")?;
                drop(file);
                if fs::read(&probe).map_err(|_| "共享目录读取失败")? != b"PrintFlow" {
                    return Err("共享目录内容校验失败".into());
                }
                Ok(json!({"ok":true}))
            })();
            let cleanup =
                fs::remove_file(&probe).map_err(|_| "共享目录测试文件无法删除，请检查删除权限");
            let result = result?;
            cleanup?;
            Ok(result)
        }
        "save_storage_settings" => {
            Err("共享模式的存储目录由 config.toml 统一配置，修改后请重启软件".into())
        }
        _ => Err(format!("共享模式不支持此操作：{command}")),
    }
}

fn validate_pools(value: &Value) -> Result<()> {
    let pools = value.as_array().ok_or("拼版池数据无效")?;
    let mut ids = std::collections::HashSet::new();
    let mut images = std::collections::HashSet::new();
    let mut parents = std::collections::HashMap::new();
    for pool in pools {
        let id = required(pool, "id")?;
        if !ids.insert(id) || text(pool, "name").trim().is_empty() {
            return Err("拼版池名称或 ID 无效".into());
        }
        if let Some(parent) = pool.get("parentId").filter(|v| !v.is_null()) {
            let parent_id = parent
                .as_str()
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .ok_or("拼版池父级标识无效")?;
            parents.insert(id, parent_id);
        }
        for image in pool["imageKeys"].as_array().ok_or("拼版池图片列表无效")? {
            if !images.insert(image.as_str().ok_or("拼版池图片标识无效")?) {
                return Err("同一图片不能同时属于多个拼版池".into());
            }
        }
        if let Some(excluded) = pool.get("manualExcludedKeys").filter(|v| !v.is_null()) {
            for item in excluded.as_array().ok_or("拼版池手工排除列表无效")? {
                item.as_str().ok_or("拼版池手工排除标识无效")?;
            }
        }
        if let Some(rule) = pool.get("rule").filter(|v| !v.is_null()) {
            let rule_obj = rule.as_object().ok_or("拼版池分类规则格式无效")?;
            if !rule_obj.get("enabled").is_some_and(Value::is_boolean) {
                return Err("拼版池分类规则启用状态无效".into());
            }
            if !matches!(
                rule_obj.get("logic").and_then(Value::as_str),
                Some("all" | "any")
            ) {
                return Err("拼版池分类规则组合逻辑无效".into());
            }
            let conditions = rule_obj
                .get("conditions")
                .and_then(Value::as_array)
                .ok_or("拼版池分类条件列表无效")?;
            for condition in conditions {
                let cond = condition.as_object().ok_or("拼版池分类条件格式无效")?;
                if !matches!(
                    cond.get("fieldType").and_then(Value::as_str),
                    Some(
                        "productCategory" | "productId" | "productName" | "attribute"
                        | "paymentStatus" | "customerName"
                    )
                ) {
                    return Err("拼版池分类条件字段无效".into());
                }
                if !matches!(
                    cond.get("operator").and_then(Value::as_str),
                    Some("eq" | "neq" | "contains" | "not_contains" | "in" | "not_in")
                ) {
                    return Err("拼版池分类条件操作符无效".into());
                }
                if let Some(attr) = cond.get("attributeKey").filter(|v| !v.is_null()) {
                    attr.as_str().ok_or("拼版池分类属性字段无效")?;
                }
                if let Some(val) = cond.get("value").filter(|v| !v.is_null()) {
                    val.as_str().ok_or("拼版池分类条件值无效")?;
                }
                if let Some(vals) = cond.get("values").filter(|v| !v.is_null()) {
                    for entry in vals.as_array().ok_or("拼版池分类条件列表值无效")? {
                        entry.as_str().ok_or("拼版池分类条件列表项无效")?;
                    }
                }
            }
        }
    }
    for (&id, &parent_id) in &parents {
        if id == parent_id || !ids.contains(parent_id) {
            return Err("拼版池父级关系无效".into());
        }
        let mut visited = std::collections::HashSet::from([id]);
        let mut cursor = Some(parent_id);
        while let Some(curr) = cursor {
            if !visited.insert(curr) {
                return Err("拼版池父级关系存在循环".into());
            }
            cursor = parents.get(curr).copied();
        }
    }
    Ok(())
}

fn execute_request(
    conn: &mut mysql::PooledConn,
    env: &config::Environment,
    user: &store::SessionUser,
    command: &str,
    args: &Value,
    expected: u64,
    request_id: Option<String>,
    prepare: impl FnOnce(&Value) -> Result<Value>,
) -> Result<Value> {
    let request = request_id.ok_or("保存请求缺少唯一标识")?;
    if request.len() != 36 || !request.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-') {
        return Err("保存请求标识无效".into());
    }
    let digest = request::digest(command, args, expected);
    let mut tx = conn.start_transaction(TxOpts::default()).map_err(error)?;
    // A duplicate request waits for the first transaction and replays its
    // committed result, including after a lost network response.
    tx.exec_drop(
        "INSERT IGNORE INTO pf_requests(request_key,user_id,digest,response) VALUES(?,?,?,'null')",
        (&request, &user.id, &digest),
    )
    .map_err(error)?;
    let (owner, known, response): (String, String, String) = tx
        .exec_first(
            "SELECT CAST(user_id AS CHAR),digest,CAST(response AS CHAR) FROM pf_requests WHERE request_key=? FOR UPDATE",
            (&request,),
        )
        .map_err(error)?
        .ok_or("保存请求不可用")?;
    if owner != user.id {
        return Err("保存请求内容不一致，请重新打开记录".into());
    }
    let prepared = request::payload(command, args, expected, &known, response != "null", prepare)?;
    let Some(args) = prepared else {
        let mut response = store::json_value(response)?;
        tx.commit().map_err(error)?;
        finish_request_cleanup(conn, env, &request, &mut response)?;
        resources::hydrate(conn, env, &mut response, true)?;
        return Ok(response);
    };
    // Persist the cleanup candidates with the deletion so a lost response or
    // unavailable share can be retried after the database transaction commits.
    let cleanup_ids: Vec<String> = if command == "delete_batch" {
        tx.exec(
            "SELECT r.hash FROM pf_resource_refs f JOIN pf_resources r ON r.id=f.resource_id JOIN pf_records b ON b.id=f.record_id WHERE b.kind='batch' AND b.record_key=?",
            (required(&args, "id")?,),
        )
        .map_err(error)?
    } else {
        Vec::new()
    };
    let result = dispatch(&mut tx, env, user, command, &args, expected, &request)?;
    // Wrap null results so a completed deletion is distinct from pending.
    let mut envelope = json!({"result":result});
    if !cleanup_ids.is_empty() {
        envelope["cleanupResources"] = json!(cleanup_ids);
    }
    tx.exec_drop(
        "UPDATE pf_requests SET response=? WHERE request_key=?",
        (envelope.to_string(), &request),
    )
    .map_err(error)?;
    tx.commit().map_err(error)?;
    finish_request_cleanup(conn, env, &request, &mut envelope)?;
    resources::hydrate(conn, env, &mut envelope, true)?;
    Ok(envelope)
}

fn finish_request_cleanup(
    conn: &mut impl Queryable,
    env: &config::Environment,
    request: &str,
    response: &mut Value,
) -> Result<()> {
    if let Some(ids) = response.get("cleanupResources") {
        let ids: Vec<String> =
            serde_json::from_value(ids.clone()).map_err(|_| "删除文件清理记录无效")?;
        resources::cleanup_deleted_batch(conn, env, &ids)
            .map_err(|e| format!("批次记录已删除，但文件清理尚未完成：{e}。恢复连接后重试删除，或在设置中清理未引用文件"))?;
        conn.exec_drop(
            "UPDATE pf_requests SET response=JSON_REMOVE(response,'$.cleanupResources') WHERE request_key=?",
            (request,),
        )
        .map_err(error)?;
    }
    response
        .as_object_mut()
        .map(|v| v.remove("cleanupResources"));
    Ok(())
}

#[cfg(test)]
mod tests;
